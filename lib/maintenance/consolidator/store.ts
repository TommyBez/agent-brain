import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { writeConsolidationPages } from "../../brain/consolidation";
import { BrainError, LINK_TYPES, MAX_PAGE_CHARACTERS } from "../../brain/types";
import { assertOwner } from "../../brain/utils";
import { canonicalJson, fingerprint } from "../../canonical-json";
import { getPool, transaction } from "../../db";
import { compactRecord } from "./compact-record";
import { type RecordKey, recordKeys } from "./keys";
import { hydrateSnapshot } from "./snapshot";
import type {
  AnalysisResult,
  ApplyResult,
  ChangeSet,
  DecisionRecord,
  Evaluation,
  Snapshot,
} from "./types";

type SnapshotKey = ReturnType<typeof recordKeys.snapshot>;
type ReadableRecordKey =
  | Exclude<RecordKey, SnapshotKey>
  | `task-keeper:${string}`
  | "run"
  | "summary";

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim().length > 0);
const versionRef = z.object({
  pageId: z.uuid(),
  version: z.number().int().positive(),
});
const edgeSchema = z.object({
  sourceId: z.uuid(),
  targetId: z.uuid(),
  type: z.enum(LINK_TYPES),
  label: z.string().max(300),
});

function serialized(record: unknown): string {
  const encoded = JSON.stringify(record);
  if (encoded === undefined)
    throw new BrainError(
      "INVALID_RECORD",
      "A consolidation record must be JSON serializable.",
    );
  return encoded;
}

function invalid(message: string): never {
  throw new BrainError("INVALID_CHANGE_SET", message);
}

function validateChangeSet(changeSet: ChangeSet) {
  const { changes, plan, draft } = changeSet;
  if (!changes.length || draft.noChange)
    invalid("Only an effective, materialized change set can be applied.");
  const readSet = z.array(versionRef).min(1).parse(plan.readSet);
  const versions = new Map(
    readSet.map(({ pageId, version }) => [pageId, version]),
  );
  if (versions.size !== readSet.length)
    invalid("The read set must contain each page exactly once.");
  const targets = new Set(plan.targetPageIds);
  if (targets.size !== plan.targetPageIds.length)
    invalid("Target pages must be unique.");
  const changed = new Set<string>();
  const addedEdges: unknown[] = [];
  for (const { before, after } of changes) {
    if (changed.has(before.id) || !targets.has(before.id))
      invalid("Every changed page must be a unique plan target.");
    changed.add(before.id);
    if (versions.get(before.id) !== before.version)
      invalid(
        "Every changed page must have its original version in the read set.",
      );
    const immutable = (page: typeof before) => {
      const {
        markdown: _markdown,
        summary: _summary,
        links: _links,
        backlinks: _backlinks,
        ...metadata
      } = page;
      return metadata;
    };
    if (!isDeepStrictEqual(immutable(before), immutable(after)))
      invalid("Consolidation cannot modify unrelated page metadata.");
    z.string().min(1).max(MAX_PAGE_CHARACTERS).parse(after.markdown);
    z.string().max(2000).parse(after.summary);
    if (after.links.length > 100)
      invalid("The resulting page exceeds the supported link limit.");
    const remaining = new Map(
      before.links.map((edge) => [
        `${edge.targetId}:${edge.type}`,
        edgeSchema.parse(edge),
      ]),
    );
    const seen = new Set<string>();
    for (const candidate of after.links) {
      const edge = edgeSchema.parse(candidate);
      const key = `${edge.targetId}:${edge.type}`;
      if (
        edge.sourceId !== before.id ||
        edge.targetId === before.id ||
        seen.has(key)
      )
        invalid("Invalid or duplicate resulting link.");
      seen.add(key);
      const existing = remaining.get(key);
      if (existing) {
        if (!isDeepStrictEqual(existing, edge))
          invalid(
            "An existing relationship cannot be changed by an additive link operation.",
          );
        remaining.delete(key);
      } else {
        if (!versions.has(edge.targetId))
          invalid("Every added-link target must be versioned in the read set.");
        addedEdges.push(edge);
      }
    }
    if (remaining.size)
      invalid("Consolidation cannot remove existing relationships.");
    if (
      before.markdown === after.markdown &&
      before.summary === after.summary &&
      before.links.length === after.links.length
    )
      invalid("Unchanged pages must not be submitted for writing.");
  }
  for (const target of targets)
    if (!versions.has(target))
      invalid("Every plan target must be present in the read set.");
  const sortedEdges = (edges: unknown[]) =>
    edges.map((edge) => canonicalJson(edge)).sort();
  if (
    !isDeepStrictEqual(
      sortedEdges(addedEdges),
      sortedEdges(draft.links.map((edge) => edgeSchema.parse(edge))),
    )
  )
    invalid("The resulting links must match the structured draft exactly.");
}

/** Immutable, content-bound audit records kept outside the knowledge corpus. */
export async function saveConsolidationRecord(
  ownerId: string,
  runId: string,
  key: string,
  record: unknown,
): Promise<void> {
  assertOwner(ownerId);
  identifier.parse(runId);
  identifier.parse(key);
  const compact =
    /^(analysis:|incomplete-analysis:|verification:|decision:)/.test(key);
  const value = serialized(compact ? compactRecord(record) : record);
  const result = await getPool().query(
    `INSERT INTO brain_consolidation_records (owner_id,run_id,kind,record_key,payload)
     VALUES ($1,$2,'record',$3,$4::jsonb)
     ON CONFLICT (owner_id,run_id,kind,record_key) DO UPDATE SET payload=brain_consolidation_records.payload
     WHERE brain_consolidation_records.payload=EXCLUDED.payload RETURNING record_key`,
    [ownerId, runId, key, value],
  );
  if (!result.rowCount && compact) {
    // A Workflow retry may meet a full judgment saved before this deployment.
    // Accept identical compact diagnostics without rewriting that legacy row.
    const previous = await readRecord(ownerId, runId, key);
    if (
      previous &&
      isDeepStrictEqual(
        JSON.parse(serialized(compactRecord(previous))),
        JSON.parse(value),
      )
    )
      return;
  }
  if (!result.rowCount)
    throw new BrainError(
      "RECORD_CONFLICT",
      "A consolidation record key cannot be reused with different content.",
      409,
    );
}

export function readConsolidationRecord<T = unknown>(
  ownerId: string,
  runId: string,
  key: ReadableRecordKey,
): Promise<T | null> {
  return readRecord<T>(ownerId, runId, key);
}

async function readRecord<T = unknown>(
  ownerId: string,
  runId: string,
  key: string,
): Promise<T | null> {
  assertOwner(ownerId);
  identifier.parse(runId);
  identifier.parse(key);
  const result = await getPool().query<{ payload: T }>(
    "SELECT payload FROM brain_consolidation_records WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3",
    [ownerId, runId, key],
  );
  return result.rows[0]?.payload ?? null;
}

/** Preserve the first immutable copy, including its original timestamp, on replay. */
export async function saveConsolidationSnapshot(
  ownerId: string,
  runId: string,
  snapshot: Snapshot,
): Promise<void> {
  assertOwner(ownerId);
  identifier.parse(runId);
  await getPool().query(
    `INSERT INTO brain_consolidation_records (owner_id,run_id,kind,record_key,payload)
     VALUES ($1,$2,'record',$3,$4::jsonb)
     ON CONFLICT (owner_id,run_id,kind,record_key) DO NOTHING`,
    [ownerId, runId, recordKeys.snapshot(snapshot.id), serialized(snapshot)],
  );
}

export async function readConsolidationSnapshotPages(
  ownerId: string,
  runId: string,
  snapshotId: string,
  pageIds: readonly string[],
  includeReferences = false,
): Promise<Snapshot | null> {
  assertOwner(ownerId);
  identifier.parse(runId);
  const key = recordKeys.snapshot(snapshotId);
  identifier.parse(key);
  // Match the JS reference parser's ASCII word characters and strip trailing
  // slashes. Only the requested pages contribute references, never their sources.
  const result = await getPool().query<{ payload: Omit<Snapshot, "units"> }>(
    `WITH record AS (
       SELECT payload FROM brain_consolidation_records
       WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3
     ), pages AS MATERIALIZED (
       SELECT page,position FROM record,
         jsonb_array_elements(payload->'pages') WITH ORDINALITY AS p(page,position)
     ), refs AS (
       SELECT link->>'targetId' AS ref
       FROM pages, jsonb_array_elements(page->'links') AS links(link)
       WHERE $5::boolean AND page->>'id'=ANY($4::text[])
         AND link->>'type' IN ('references','decided_in')
       UNION
       SELECT rtrim(match[1], '/') AS ref
       FROM pages, regexp_matches(page->>'markdown' COLLATE "C", '/pages/([a-zA-Z0-9_/-]+)', 'g') AS matches(match)
       WHERE $5::boolean AND page->>'id'=ANY($4::text[])
     )
     SELECT jsonb_build_object(
       'id',payload->'id','createdAt',payload->'createdAt',
       'pages',COALESCE((SELECT jsonb_agg(page ORDER BY position) FROM pages
         WHERE page->>'id'=ANY($4::text[]) OR page->>'id' IN (SELECT ref FROM refs)
           OR page->>'slug' IN (SELECT ref FROM refs)),'[]'::jsonb)
     ) AS payload FROM record`,
    [ownerId, runId, key, pageIds, includeReferences],
  );
  const snapshot = result.rows[0]?.payload;
  return snapshot ? hydrateSnapshot(snapshot) : null;
}

export async function beginConsolidationRun(
  ownerId: string,
  runId: string,
): Promise<void> {
  await saveConsolidationRecord(ownerId, runId, "run", { status: "started" });
}

// Keep omitted fields absent and explicit JSON nulls intact, including on legacy rows.
const pickPayload = `(SELECT COALESCE(jsonb_object_agg(field, payload->field), '{}'::jsonb)
    FROM unnest($3::text[]) AS fields(field) WHERE payload ? field)`;

const evaluationFields = [
  "answers",
  "model",
  "inputTokens",
  "outputTokens",
] as const satisfies readonly (keyof Evaluation)[];
const splitFields = [
  ...evaluationFields,
  "providerMetadata",
] as const satisfies readonly (keyof Evaluation)[];

export async function findConsolidationEvaluation(
  ownerId: string,
  key: ReturnType<typeof recordKeys.evaluation>,
  includeSplitMetadata: boolean,
  runId?: string,
): Promise<Pick<Evaluation, (typeof splitFields)[number]> | null> {
  assertOwner(ownerId);
  identifier.parse(key);
  if (runId !== undefined) identifier.parse(runId);
  const result = await getPool().query<{
    payload: Pick<Evaluation, (typeof splitFields)[number]>;
  }>(
    `SELECT ${pickPayload} AS payload FROM brain_consolidation_records
     WHERE owner_id=$1 AND kind='record' AND record_key=$2
       AND ($4::text IS NULL OR run_id=$4)
     ORDER BY created_at DESC,run_id DESC LIMIT 1`,
    [
      ownerId,
      key,
      includeSplitMetadata ? splitFields : evaluationFields,
      runId ?? null,
    ],
  );
  return result.rows[0]?.payload ?? null;
}

const analysisFields = [
  "taskId",
  "status",
  "findings",
  "dependencies",
  "capacity",
] as const satisfies readonly (keyof AnalysisResult)[];
const decisionFields = [
  "status",
  "reason",
  "capacityVersion",
  "repairVersion",
  "evidenceFingerprints",
] as const satisfies readonly (keyof DecisionRecord)[];

type CacheRecords = {
  analysis: Pick<AnalysisResult, (typeof analysisFields)[number]>;
  decision: Pick<DecisionRecord, (typeof decisionFields)[number]>;
};

/** Owner-wide cache reuse reads only the fields used by the scan and planner. */
export async function findConsolidationRecords<K extends keyof CacheRecords>(
  ownerId: string,
  kind: K,
  keys: readonly `${NoInfer<K>}:${string}`[],
): Promise<Map<string, CacheRecords[K]>> {
  assertOwner(ownerId);
  if (!keys.length) return new Map();
  for (const key of keys) identifier.parse(key);
  const fields = kind === "analysis" ? analysisFields : decisionFields;
  const result = await getPool().query<{
    record_key: string;
    payload: CacheRecords[K];
  }>(
    `SELECT record_key,${pickPayload} AS payload FROM (
       SELECT DISTINCT ON (record_key) record_key,payload
       FROM brain_consolidation_records WHERE owner_id=$1 AND kind='record' AND record_key=ANY($2::text[])
       ORDER BY record_key,created_at DESC,run_id DESC
     ) AS latest`,
    [ownerId, [...new Set(keys)], fields],
  );
  return new Map(result.rows.map((row) => [row.record_key, row.payload]));
}

export async function findExistingConsolidationRecords(
  ownerId: string,
  keys: string[],
): Promise<Set<string>> {
  assertOwner(ownerId);
  if (!keys.length) return new Set();
  for (const key of keys) identifier.parse(key);
  const { rows } = await getPool().query<{ record_key: string }>(
    `SELECT DISTINCT record_key FROM brain_consolidation_records
     WHERE owner_id=$1 AND kind='record' AND record_key=ANY($2::text[])`,
    [ownerId, keys],
  );
  return new Set(rows.map((row) => row.record_key));
}

export async function finishConsolidationRun(
  ownerId: string,
  runId: string,
  summary: unknown,
): Promise<void> {
  await saveConsolidationRecord(ownerId, runId, "summary", summary);
}

export async function applyConsolidationChangeSet(
  ownerId: string,
  changeSet: ChangeSet,
  operationKey: string,
): Promise<ApplyResult> {
  assertOwner(ownerId);
  identifier.parse(operationKey);
  validateChangeSet(changeSet);
  const contentHash = fingerprint(changeSet);
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
      ownerId,
      `consolidation:${operationKey}`,
    ]);
    const receipt = await db.query<{
      payload: {
        fingerprint: string;
        result: Extract<ApplyResult, { pages: unknown }>;
      };
    }>(
      "SELECT payload FROM brain_consolidation_records WHERE owner_id=$1 AND run_id='operations' AND kind='receipt' AND record_key=$2",
      [ownerId, operationKey],
    );
    if (receipt.rows[0]) {
      if (receipt.rows[0].payload.fingerprint !== contentHash)
        throw new BrainError(
          "OPERATION_KEY_CONFLICT",
          "This operation key already committed a different change set.",
          409,
        );
      return {
        status: "replayed",
        pages: receipt.rows[0].payload.result.pages,
      };
    }
    const result = await writeConsolidationPages(
      db,
      ownerId,
      changeSet.changes,
      changeSet.plan.readSet,
      operationKey,
    );
    if (result.status === "conflict") return result;
    await db.query(
      `INSERT INTO brain_consolidation_records (owner_id,run_id,kind,record_key,payload)
       VALUES ($1,'operations','receipt',$2,$3::jsonb)`,
      [ownerId, operationKey, serialized({ fingerprint: contentHash, result })],
    );
    return result;
  });
}

/** The nightly owner lock serializes queue updates; old task IDs are discarded on scan. */
export async function readConsolidationQueue(
  ownerId: string,
): Promise<string[]> {
  const result = await getPool().query<{ task_ids: string[] }>(
    "SELECT task_ids FROM brain_consolidation_queue WHERE owner_id=$1",
    [ownerId],
  );
  return result.rows[0]?.task_ids ?? [];
}

export async function saveConsolidationQueue(
  ownerId: string,
  taskIds: string[],
): Promise<void> {
  await getPool().query(
    `INSERT INTO brain_consolidation_queue(owner_id,task_ids) VALUES ($1,$2::jsonb)
    ON CONFLICT(owner_id) DO UPDATE SET task_ids=EXCLUDED.task_ids`,
    [ownerId, JSON.stringify(taskIds)],
  );
}
