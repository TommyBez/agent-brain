import assert from "node:assert/strict";
import test from "node:test";
import { getPool } from "../lib/db";
import {
  evaluatePersisted,
  evaluationCacheKey,
} from "../lib/maintenance/consolidator/evaluation-cache";
import { JEV_MODEL } from "../lib/maintenance/consolidator/jev";
import type { EvaluationRequest } from "../lib/maintenance/consolidator/types";
import {
  type GatewayCall,
  GatewayRequestError,
} from "../lib/maintenance/gateway";

test("a later split failure preserves successful evaluations for a subsequent run", async (t) => {
  const oldUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgres://unused:unused@localhost/unused";
  const pool = getPool();
  t.after(async () => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    await pool.end();
  });
  // No connection is opened: this test exercises the persisted evaluator with
  // an in-memory substitute only for the database transport.
  const saved = new Map<string, unknown>();
  t.mock.method(
    pool,
    "query",
    async (
      sql: string,
      values: [string, string, string | string[], string],
    ) => {
      const [owner, keyOrRun, key, payload] = values;
      if (sql.startsWith("INSERT INTO brain_consolidation_records")) {
        saved.set(`${owner}:${key}`, JSON.parse(payload));
        return { rows: [{ record_key: key }], rowCount: 1 };
      }
      assert.match(sql, /SELECT .*COALESCE\(jsonb_object_agg/);
      assert.ok(Array.isArray(key));
      const value = saved.get(`${owner}:${keyOrRun}`) as
        | Record<string, unknown>
        | undefined;
      const projected =
        value &&
        Object.fromEntries(
          key
            .filter((field) => Object.hasOwn(value, field))
            .map((field) => [field, value[field]]),
        );
      return {
        rows: projected ? [{ payload: projected }] : [],
        rowCount: projected ? 1 : 0,
      };
    },
  );
  t.mock.method(console, "error", () => {});
  const question = {
    type: "boolean" as const,
    instructions: "Is the fact documented?",
    criteria: { true: "Documented", false: "Absent" },
  };
  const request: EvaluationRequest = {
    state: { text: "Complete source evidence." },
    questions: {
      a: {
        type: "choice",
        instructions: "Which source documents the fact?",
        criteria: { primary: "Primary source", secondary: "Secondary source" },
      },
      b: question,
    },
  };
  let failSecond = true;
  const calls: string[] = [];
  const send: GatewayCall = async <T>(_path: string, body: unknown) => {
    const sent = body as EvaluationRequest;
    assert.deepEqual(sent.state, request.state);
    const ids = Object.keys(sent.questions);
    calls.push(ids.join(","));
    if (ids.length > 1 || (ids[0] === "b" && failSecond))
      throw new GatewayRequestError("Capacity limit", {
        retryable: false,
        reason: "max_tokens_exceeded",
      });
    const first = ids[0] === "a";
    return {
      model: JEV_MODEL,
      answers: first
        ? {
            a: {
              type: "choice",
              choice: "primary",
              probabilities: { primary: 0.9, secondary: 0.1 },
            },
          }
        : { b: { type: "boolean", probability: 0.9 } },
      usage: { inputTokens: 10, outputTokens: 1 },
      providerMetadata: first
        ? { trace: "a", typesafe: { confidence: { a: 0.8 } } }
        : { trace: "b" },
    } as T;
  };
  await assert.rejects(evaluatePersisted("owner", "run-1", request, send));
  assert.deepEqual(calls, ["a,b", "a", "b"]);
  assert.equal(saved.has(`owner:${evaluationCacheKey(request)}`), false);
  failSecond = false;
  calls.length = 0;
  const result = await evaluatePersisted("owner", "run-2", request, send);
  assert.deepEqual(calls, ["a,b", "b"]);
  assert.deepEqual(Object.keys(result.answers), ["a", "b"]);
  assert.deepEqual(result.answers.a, {
    type: "choice",
    choice: "primary",
    probabilities: { primary: 0.9, secondary: 0.1 },
    confidence: 0.8,
  });
  assert.equal(result.inputTokens, 20);
  calls.length = 0;
  const { providerMetadata, ...verdict } = result;
  assert.deepEqual(providerMetadata, {
    batches: [null, { trace: "b" }],
  });
  assert.deepEqual(saved.get(`owner:${evaluationCacheKey(request)}`), verdict);
  assert.deepEqual(
    await evaluatePersisted("owner", "run-3", request, send),
    verdict,
  );
  assert.deepEqual(calls, []);
});
