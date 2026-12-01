import { FatalError, RetryableError } from "workflow";
import { readConsolidationPages } from "../../brain/consolidation";
import { assertOwner } from "../../brain/utils";
import { fingerprint } from "../../canonical-json";
import { getPool, measureDbReads } from "../../db";
import { revalidateWorkspaceCache } from "../../workspace/cache";
import { GatewayRequestError } from "../gateway";
import { analyzeTask } from "./analysis";
import { BudgetExhaustedError, budgetedGateway } from "./budget";
import { CapacityError, capacityVerification } from "./capacity";
import {
  EditorResponseError,
  failureDiagnostic,
  failureMessage,
} from "./diagnostics";
import { draftChanges, materializeDraft } from "./editor";
import { evaluatePersisted } from "./evaluation-cache";
import { type RecordKey, recordKeys, recordKind } from "./keys";
import { InvalidDraftError } from "./plan-validation";
import { planningPageIds, planOperations } from "./planner";
import { canReuseAnalysis, unreusedPlans } from "./reuse";
import {
  buildSnapshot,
  createAnalysisTasks,
  hydrateSnapshot,
} from "./snapshot";
import {
  applyConsolidationChangeSet,
  beginConsolidationRun,
  findConsolidationRecords,
  finishConsolidationRun,
  readConsolidationQueue,
  readConsolidationRecord,
  readConsolidationSnapshotPages,
  saveConsolidationQueue,
  saveConsolidationRecord,
  saveConsolidationSnapshot,
} from "./store";
import {
  type AnalysisResult,
  type AnalysisTask,
  type ChangeSet,
  type Draft,
  type DraftOutcome,
  type EvaluationRequest,
  type OperationPlan,
  POLICY,
  type RunHalt,
  type Snapshot,
  type Verification,
} from "./types";
import { verifyChangeSet } from "./verifier";

function measureStep<T>(
  step: string,
  runId: string,
  work: () => Promise<T>,
): Promise<T> {
  return measureDbReads(
    (bytes) =>
      console.info("consolidation.db_read_bytes", { runId, step, bytes }),
    work,
  );
}

function haltFor(error: unknown): RunHalt | null {
  if (error instanceof BudgetExhaustedError) return { halt: "budget" };
  if (error instanceof GatewayRequestError && error.status === 402)
    return { halt: "provider" };
  return null;
}

function failProvider(error: unknown): never {
  if (error instanceof FatalError || error instanceof RetryableError)
    throw error;
  const diagnostic = failureDiagnostic(error);
  console.error("consolidation.step_error", {
    ...diagnostic,
    ...(error instanceof EditorResponseError
      ? { usage: error.usage, generationId: error.generationId }
      : {}),
    frames:
      error instanceof Error
        ? error.stack
            ?.split("\n")
            .filter((line) => /^\s+at /.test(line))
            .slice(0, 8)
        : undefined,
  });
  const message = failureMessage(diagnostic);
  if (diagnostic.retryable)
    throw new RetryableError(message, {
      retryAfter:
        error instanceof GatewayRequestError
          ? (error.retryAfterMs ?? 10_000)
          : 10_000,
    });
  throw new FatalError(message);
}

function integerSetting(name: string, fallback: number, ceiling: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
    throw new FatalError(`Invalid ${name}`);
  return value;
}

export async function initializeConsolidation(ownerId: string, runId: string) {
  "use step";
  return measureStep("initialize", runId, async () => {
    await beginConsolidationRun(ownerId, runId);
    return {
      taskBudget: integerSetting(
        "CONSOLIDATION_TASK_BUDGET",
        POLICY.tasksPerRun,
        1_000_000,
      ),
      repairs: POLICY.draftRepairs,
    };
  });
}

export async function snapshotConsolidation(ownerId: string, runId: string) {
  "use step";
  return measureStep("snapshot", runId, async () => {
    const snapshot = buildSnapshot(await readConsolidationPages(ownerId));
    await saveConsolidationSnapshot(ownerId, runId, snapshot);
    return { id: snapshot.id };
  });
}

function requireSnapshot<T extends Pick<Snapshot, "id">>(
  snapshot: T | null | undefined,
  id: string,
): T {
  if (!snapshot || snapshot.id !== id)
    throw new FatalError(
      "The immutable consolidation snapshot is unavailable.",
    );
  return snapshot;
}

async function loadSnapshot(
  ownerId: string,
  runId: string,
  snapshotId: string,
  pageIds: readonly string[],
  includeReferences = false,
): Promise<Snapshot> {
  return requireSnapshot(
    await readConsolidationSnapshotPages(
      ownerId,
      runId,
      snapshotId,
      pageIds,
      includeReferences,
    ),
    snapshotId,
  );
}

export async function prepareConsolidationScan(
  ownerId: string,
  runId: string,
  snapshotId: string,
  budget: number,
) {
  "use step";
  return measureStep("scan", runId, async () => {
    assertOwner(ownerId);
    const { rows } = await getPool().query<{
      payload: Omit<Snapshot, "units">;
    }>(
      `SELECT jsonb_build_object('id',payload->'id','createdAt',payload->'createdAt','pages',payload->'pages') AS payload
     FROM brain_consolidation_records
     WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3`,
      [ownerId, runId, recordKeys.snapshot(snapshotId)],
    );
    const snapshot = hydrateSnapshot(
      requireSnapshot(rows[0]?.payload, snapshotId),
    );
    const tasks = createAnalysisTasks(snapshot);
    const cached: AnalysisResult[] = [];
    const pending: AnalysisTask[] = [];
    const records = await findConsolidationRecords(
      ownerId,
      "analysis",
      tasks.map((task) => recordKeys.analysis(task.id)),
    );
    let reused = 0;
    let capacityLimited = 0;
    for (const task of tasks) {
      const result = records.get(recordKeys.analysis(task.id));
      if (result && canReuseAnalysis(snapshot, result)) {
        reused++;
        if (result.capacity) {
          capacityLimited++;
          continue;
        }
        if (!result.findings.some((finding) => finding.status === "supported"))
          continue;
        cached.push({ ...result, judgments: [] });
      }
      pending.push(task);
    }
    const cachedPlans = new Map(
      cached.map((result) => [
        result.taskId,
        planOperations(snapshot, [result]),
      ]),
    );
    const decisions = await findConsolidationRecords(
      ownerId,
      "decision",
      [...cachedPlans.values()].flatMap((plans) =>
        plans.map((plan) => recordKeys.decision(plan.id)),
      ),
    );
    const verdicts = new Map(
      [...cachedPlans].map(([id, plans]) => [
        id,
        unreusedPlans(snapshot, plans, decisions),
      ]),
    );
    const completed = new Set(
      [...verdicts]
        .filter(([, verdict]) => !verdict.selected.length && !verdict.deferred)
        .map(([id]) => id),
    );
    for (const id of completed)
      capacityLimited += verdicts.get(id)?.capacityLimited ?? 0;
    const outstanding = pending.filter((task) => !completed.has(task.id));
    const prior = await readConsolidationQueue(ownerId);
    const byId = new Map(outstanding.map((task) => [task.id, task]));
    const order = [
      ...new Set([...prior, ...outstanding.map((task) => task.id)]),
    ].filter((id) => byId.has(id));
    // Store outstanding work once; only the bounded scheduled subset crosses the step boundary.
    await saveConsolidationQueue(ownerId, order);
    const selected = order
      .slice(0, budget)
      .map((id) => byId.get(id))
      .filter((task): task is AnalysisTask => task !== undefined);
    const selectedIds = new Set(selected.map((task) => task.id));
    return {
      tasks: selected,
      plans: Object.fromEntries(
        [...verdicts].filter(([id]) => selectedIds.has(id)),
      ),
      cached: cached.filter((result) => selectedIds.has(result.taskId)),
      reused,
      capacityLimited,
      total: tasks.length,
      remaining: outstanding.length - selected.length,
    };
  });
}

/** Page analysis and verification are charged to the pages budget. */
function evaluatePages(ownerId: string, runId: string) {
  return (request: EvaluationRequest) =>
    evaluatePersisted(ownerId, runId, request, budgetedGateway(ownerId, runId));
}

export async function analyzeConsolidationTask(
  ownerId: string,
  runId: string,
  snapshotId: string,
  task: AnalysisTask,
) {
  "use step";
  return measureStep("analyze", runId, async () => {
    try {
      const snapshot = await loadSnapshot(
        ownerId,
        runId,
        snapshotId,
        task.pageIds,
        true,
      );
      const result = await analyzeTask(
        snapshot,
        task,
        evaluatePages(ownerId, runId),
      );
      if (result.status === "complete" || result.capacity)
        await saveConsolidationRecord(
          ownerId,
          runId,
          recordKeys.analysis(task.id),
          result,
        );
      else
        await saveConsolidationRecord(
          ownerId,
          runId,
          recordKeys.incompleteAnalysis(task.id, snapshot.id),
          result,
        );
      // Storage keeps compact diagnostics; Workflow only needs findings/status.
      return { ...result, judgments: [] };
    } catch (error) {
      return haltFor(error) ?? failProvider(error);
    }
  });
}

export async function planConsolidation(
  ownerId: string,
  runId: string,
  snapshotId: string,
  results: AnalysisResult[],
) {
  "use step";
  return measureStep("plan", runId, async () => {
    try {
      const snapshot = await loadSnapshot(
        ownerId,
        runId,
        snapshotId,
        planningPageIds(results),
      );
      const plans = planOperations(snapshot, results);
      const decisions = await findConsolidationRecords(
        ownerId,
        "decision",
        plans.map((plan) => recordKeys.decision(plan.id)),
      );
      return unreusedPlans(snapshot, plans, decisions);
    } catch (error) {
      failProvider(error);
    }
  });
}

export async function draftConsolidation(
  ownerId: string,
  runId: string,
  snapshotId: string,
  plan: OperationPlan,
  attempt: number,
  feedback?: string[],
): Promise<DraftOutcome> {
  "use step";
  return measureStep("draft", runId, async () => {
    const key = recordKeys.draft(
      fingerprint({ plan, attempt, feedback: feedback ?? [] }),
    );
    const previous = await readConsolidationRecord<Draft>(ownerId, runId, key);
    if (previous) return previous;
    try {
      const snapshot = await loadSnapshot(
        ownerId,
        runId,
        snapshotId,
        plan.readSet.map(({ pageId }) => pageId),
      );
      const draft = await draftChanges(
        snapshot,
        plan,
        feedback,
        budgetedGateway(ownerId, runId),
      );
      await saveConsolidationRecord(ownerId, runId, key, draft);
      return draft;
    } catch (error) {
      if (error instanceof CapacityError) return { capacity: error.capacity };
      return haltFor(error) ?? failProvider(error);
    }
  });
}

export async function reviewConsolidation(
  ownerId: string,
  runId: string,
  snapshotId: string,
  plan: OperationPlan,
  draft: Draft,
) {
  "use step";
  return measureStep("review", runId, async () => {
    const scope = await loadSnapshot(
      ownerId,
      runId,
      snapshotId,
      plan.readSet.map(({ pageId }) => pageId),
    );
    let changeSet: ChangeSet;
    try {
      changeSet = materializeDraft(scope, plan, draft);
    } catch (error) {
      if (error instanceof CapacityError)
        return {
          changeSet: null,
          verification: capacityVerification(error.capacity),
        };
      if (!(error instanceof InvalidDraftError)) return failProvider(error);
      return {
        changeSet: null,
        verification: {
          status: "rejected",
          defects: [error.message],
          judgments: [],
        } satisfies Verification,
      };
    }
    try {
      const verification = await verifyChangeSet(
        scope,
        changeSet,
        evaluatePages(ownerId, runId),
      );
      await saveConsolidationRecord(
        ownerId,
        runId,
        recordKeys.verification(
          fingerprint({ changeSet, policy: POLICY.version }),
        ),
        verification,
      );
      return { changeSet, verification: { ...verification, judgments: [] } };
    } catch (error) {
      return haltFor(error) ?? failProvider(error);
    }
  });
}

export async function applyConsolidation(
  ownerId: string,
  runId: string,
  changeSet: ChangeSet,
) {
  "use step";
  return measureStep("apply", runId, async () => {
    try {
      const result = await applyConsolidationChangeSet(
        ownerId,
        changeSet,
        `consolidation:${runId}:${changeSet.id}`,
      );
      if (result.status !== "conflict") revalidateWorkspaceCache(ownerId);
      return result;
    } catch (error) {
      failProvider(error);
    }
  });
}

export async function recordConsolidation(
  ownerId: string,
  runId: string,
  key: RecordKey,
  value: unknown,
) {
  "use step";
  return measureStep("record", runId, async () => {
    if (recordKind(key) === "task-error")
      console.error("consolidation.task_error", { runId, key, failure: value });
    await saveConsolidationRecord(ownerId, runId, key, value);
  });
}

export async function finishConsolidation(
  ownerId: string,
  runId: string,
  summary: unknown,
) {
  "use step";
  return measureStep("finish", runId, async () => {
    await finishConsolidationRun(ownerId, runId, summary);
  });
}

export async function queueConsolidation(
  ownerId: string,
  completedTaskIds: string[],
  runId = "",
) {
  "use step";
  return measureStep("queue", runId, async () => {
    const completed = new Set(completedTaskIds);
    const pending = await readConsolidationQueue(ownerId);
    await saveConsolidationQueue(
      ownerId,
      pending.filter((id) => !completed.has(id)),
    );
  });
}
