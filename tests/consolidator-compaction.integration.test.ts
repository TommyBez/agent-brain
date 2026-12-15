import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { Client } from "pg";
import { fingerprint } from "../lib/canonical-json";
import { getPool } from "../lib/db";
import { evaluationCacheKey } from "../lib/maintenance/consolidator/evaluation-cache";
import { JEV_MODEL } from "../lib/maintenance/consolidator/jev";
import {
  findConsolidationEvaluation,
  findConsolidationRecords,
  saveConsolidationRecord,
} from "../lib/maintenance/consolidator/store";
import type {
  AnalysisResult,
  Evaluation,
  EvaluationRequest,
} from "../lib/maintenance/consolidator/types";
import {
  assertExecutionWindow,
  compactConsolidationRecords,
} from "../scripts/compact-consolidation-records";
import { storeFixture } from "./helpers/consolidator-store";

test("execute window follows Rome time through winter and summer", () => {
  for (const [opening, closing] of [
    ["2026-12-15T11:00:00Z", "2026-12-15T16:00:00Z"],
    ["2026-06-15T10:00:00Z", "2026-06-15T15:00:00Z"],
  ]) {
    const start = new Date(opening);
    const end = new Date(closing);
    assert.throws(() => assertExecutionWindow(new Date(+start - 1)), /Rome/);
    assert.doesNotThrow(() => assertExecutionWindow(start));
    assert.doesNotThrow(() => assertExecutionWindow(new Date(+end - 1)));
    assert.throws(() => assertExecutionWindow(end), /Rome/);
  }
});

const testDatabase = process.env.BRAIN_TEST_DATABASE_URL;
test(
  "compaction matches the writer and preserves the mixed legacy and compact cache",
  { skip: !testDatabase },
  async (t) => {
    const { owner, otherOwner, cleanup } = storeFixture();
    const pool = getPool();
    const client = new Client({ connectionString: testDatabase });
    t.after(async () => {
      await client.end();
      await cleanup();
    });
    await client.connect();

    const request: EvaluationRequest = {
      state: {
        z: Array.from({ length: 32 }, (_, i) => fingerprint(`🧪${i}`)).join(
          " ",
        ),
        a: { "10": [2, 1], "2": null },
      },
      questions: {
        objective: { type: "boolean", instructions: "Is there evidence?" },
      },
    };
    const secondRequest = { ...request, state: { text: "Second judgment" } };
    const evaluation: Evaluation = {
      answers: { objective: { type: "boolean", probability: 0.9 } },
      model: JEV_MODEL,
      promptVersion: "fixture-prompt",
      inputTokens: 25,
      outputTokens: null,
    };
    const secondEvaluation = {
      ...evaluation,
      answers: { objective: { type: "boolean" as const, probability: 0.2 } },
    };
    const metadata = { gateway: { trace: "Synthetic trace. ".repeat(24) } };
    const fullEvaluation = { ...evaluation, providerMetadata: metadata };
    const evaluationKey = evaluationCacheKey(request);
    const secondKey = evaluationCacheKey(secondRequest);
    const analysisKey = "analysis:fixture";
    const compactAnalysisKey = "analysis:already-compact";
    const analysis: AnalysisResult = {
      taskId: "fixture-task",
      status: "complete",
      findings: [],
      dependencies: [{ pageId: "fixture-page", fingerprint: null }],
      judgments: [
        { ...request, ...fullEvaluation },
        { ...secondRequest, ...secondEvaluation, providerMetadata: null },
      ],
    };
    const storedJudgments = [
      { ...evaluation, evaluationKey },
      { ...secondEvaluation, evaluationKey: secondKey },
    ];

    await saveConsolidationRecord(owner, "compact", analysisKey, {
      ...analysis,
      taskId: "older-task",
    });
    await saveConsolidationRecord(
      owner,
      "compact",
      compactAnalysisKey,
      analysis,
    );
    await saveConsolidationRecord(
      owner,
      "compact",
      evaluationKey,
      secondEvaluation,
    );
    await saveConsolidationRecord(owner, "compact", secondKey, {
      ...secondEvaluation,
      providerMetadata: metadata,
    });
    const insert = (
      who: string,
      run: string,
      kind: string,
      key: string,
      payload: unknown,
    ) =>
      pool.query(
        `INSERT INTO brain_consolidation_records (owner_id,run_id,kind,record_key,payload,created_at)
         VALUES ($1,$2,$3,$4,$5,'2099-12-15T11:42:00.123456Z')`,
        [who, run, kind, key, payload],
      );
    await insert(owner, "legacy", "record", analysisKey, {
      ...analysis,
      judgments: [
        analysis.judgments[0],
        { ...analysis.judgments[1], evaluationKey: secondKey },
      ],
    });
    await insert(owner, "legacy", "record", evaluationKey, fullEvaluation);
    await insert(owner, "legacy", "record", "analysis:empty", {
      judgments: [],
    });
    await insert(owner, "legacy", "record", "analysis:malformed", {
      judgments: { state: "Synthetic malformed fixture" },
    });
    await insert(owner, "legacy", "record", "decision:untouched", analysis);
    await insert(owner, "legacy", "receipt", evaluationKey, fullEvaluation);
    await insert(otherOwner, "legacy", "record", evaluationKey, fullEvaluation);

    async function records() {
      const { rows } = await pool.query(
        `SELECT owner_id,run_id,kind,record_key,created_at::text,payload,ctid::text,xmin::text
         FROM brain_consolidation_records
         WHERE owner_id=ANY($1::text[]) ORDER BY owner_id,run_id,kind,record_key`,
        [[owner, otherOwner]],
      );
      return rows;
    }
    async function cached() {
      return {
        analysis: await findConsolidationRecords(owner, "analysis", [
          analysisKey,
          compactAnalysisKey,
        ]),
        evaluation: await findConsolidationEvaluation(owner, evaluationKey),
        olderEvaluation: await findConsolidationEvaluation(
          owner,
          evaluationKey,
          "compact",
        ),
        compactEvaluation: await findConsolidationEvaluation(owner, secondKey),
      };
    }

    // Test the actual stored JSON, including replays against legacy payloads.
    await saveConsolidationRecord(
      owner,
      "legacy",
      evaluationKey,
      fullEvaluation,
    );
    await saveConsolidationRecord(owner, "legacy", analysisKey, analysis);
    const before = await records();
    const same = before.find((row) => row.record_key === compactAnalysisKey);
    assert.deepEqual(same?.payload, {
      ...analysis,
      judgments: storedJudgments,
    });
    const storedEvaluation = before.find((row) => row.record_key === secondKey);
    assert.deepEqual(storedEvaluation?.payload, secondEvaluation);

    const cacheBefore = await cached();
    assert.equal(
      cacheBefore.analysis.get(analysisKey)?.taskId,
      analysis.taskId,
    );
    assert.deepEqual(cacheBefore.evaluation, evaluation);
    assert.deepEqual(cacheBefore.olderEvaluation, secondEvaluation);
    assert.deepEqual(cacheBefore.compactEvaluation, secondEvaluation);

    const output = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/compact-consolidation-records.ts",
        "--owner",
        owner,
        "--batch-size",
        "1",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, BRAIN_COMPACTION_DATABASE_URL: testDatabase },
      },
    );
    assert.match(output, /\(dry-run\)/);
    assert.match(output, /analysis: 1 rows, [1-9]\d* estimated bytes saved/);
    assert.match(output, /evaluation: 1 rows, [1-9]\d* estimated bytes saved/);
    assert.deepEqual(await records(), before);

    const options = { owner, execute: true, batchSize: 1 };
    const opening = () => new Date("2026-12-15T11:00:00Z");
    const closing = () => new Date("2026-12-15T16:00:00Z");
    let clockReads = 0;
    await assert.rejects(
      compactConsolidationRecords(client, options, () =>
        clockReads++ === 0 ? opening() : closing(),
      ),
      /--execute requires 12:00–17:00 Europe\/Rome/,
    );
    assert.deepEqual(await records(), before);

    const result = await compactConsolidationRecords(client, options, opening);
    assert.equal(result["analysis:"].rows, 1);
    assert.equal(result["evaluation:"].rows, 1);
    const after = await records();
    const identity = ({
      owner_id,
      run_id,
      kind,
      record_key,
      created_at,
    }: (typeof before)[number]) => ({
      owner_id,
      run_id,
      kind,
      record_key,
      created_at,
    });
    assert.deepEqual(after.map(identity), before.map(identity));
    for (const [index, row] of after.entries()) {
      if (
        row.owner_id === owner &&
        row.run_id === "legacy" &&
        row.kind === "record"
      ) {
        if (row.record_key === analysisKey) {
          assert.deepEqual(row.payload, same?.payload);
          continue;
        }
        if (row.record_key === evaluationKey) {
          assert.deepEqual(row.payload, evaluation);
          continue;
        }
      }
      assert.deepEqual(row, before[index]);
    }
    assert.deepEqual(await cached(), cacheBefore);
    assert.deepEqual(
      await compactConsolidationRecords(client, options, opening),
      {
        "analysis:": { rows: 0, estimatedBytesSaved: 0 },
        "evaluation:": { rows: 0, estimatedBytesSaved: 0 },
      },
    );
    assert.deepEqual(await records(), after);
  },
);
