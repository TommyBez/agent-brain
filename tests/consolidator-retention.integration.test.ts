import assert from "node:assert/strict";
import test from "node:test";
import { getPool } from "../lib/db";
import {
  evaluatePersisted,
  evaluationCacheKey,
} from "../lib/maintenance/consolidator/evaluation-cache";
import { JEV_MODEL } from "../lib/maintenance/consolidator/jev";
import {
  prepareConsolidationRetention,
  pruneConsolidationBatch,
} from "../lib/maintenance/consolidator/retention";
import {
  buildSnapshot,
  createAnalysisTasks,
} from "../lib/maintenance/consolidator/snapshot";
import { prepareConsolidationScan } from "../lib/maintenance/consolidator/steps";
import {
  readConsolidationRecord,
  saveConsolidationRecord,
} from "../lib/maintenance/consolidator/store";
import { operationsStatus } from "../lib/operations";
import { runPhase } from "../workflows/nightly";
import { storeFixture } from "./helpers/consolidator-store";

// Candidate query from main at 9b5cedec, with the original 500-row batch
// expression and a SELECT so the oracle leaves the fixture untouched.
const mainCandidates = `
  WITH latest AS MATERIALIZED (
    SELECT DISTINCT ON (record_key) run_id,record_key
    FROM brain_consolidation_records
    WHERE owner_id=$1 AND kind='record'
      AND record_key ~ '^(analysis:|evaluation:|decision:|task-keeper:)'
      AND created_at > now() - interval '60 days'
    ORDER BY record_key,created_at DESC,run_id DESC
  ), pre_candidates AS MATERIALIZED (
    SELECT r.run_id,r.record_key,r.created_at
    FROM brain_consolidation_records r
    WHERE r.owner_id=$1 AND r.kind='record'
      AND r.created_at <= now() - interval '14 days'
      AND NOT EXISTS (SELECT 1 FROM latest l WHERE l.record_key=r.record_key AND l.run_id=r.run_id)
  ), gate AS MATERIALIZED (
    -- CompactJudgment.evaluationKey always starts with 'evaluation:'.
    SELECT EXISTS (SELECT 1 FROM pre_candidates WHERE record_key LIKE 'evaluation:%') AS needed
  ), dependencies AS MATERIALIZED (
    -- Both consumers share this scan. EXISTS can stop it at the first legacy judgment.
    SELECT j->>'evaluationKey' AS key, j ? 'state' OR j ? 'questions' AS legacy
    FROM brain_consolidation_records r
    LEFT JOIN latest l ON l.run_id=r.run_id AND l.record_key=r.record_key
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(r.payload->'judgments','[]'::jsonb)) j
    WHERE r.owner_id=$1 AND r.kind='record' AND r.record_key LIKE 'analysis:%'
      AND (r.created_at > now() - interval '14 days' OR l.run_id IS NOT NULL)
  ), legacy AS MATERIALIZED (
    SELECT CASE WHEN (SELECT needed FROM gate) THEN EXISTS (
      SELECT 1 FROM dependencies WHERE legacy
    ) ELSE false END AS protect_evaluations
  ), dependency_keys AS MATERIALIZED (
    SELECT DISTINCT key FROM dependencies
    WHERE (SELECT needed FROM gate) AND NOT (SELECT protect_evaluations FROM legacy)
      AND key IS NOT NULL
  ), candidates AS (
    SELECT r.run_id,r.record_key,r.created_at,
      (row_number() OVER (ORDER BY r.created_at,r.run_id,r.record_key)-1)/500 AS batch
    FROM pre_candidates r
    CROSS JOIN legacy
    WHERE (NOT legacy.protect_evaluations OR r.record_key NOT LIKE 'evaluation:%')
      -- A dependency protects every version of its key across runs.
      AND NOT EXISTS (SELECT 1 FROM dependency_keys d WHERE d.key=r.record_key)
  )
  SELECT run_id,record_key,created_at::text,batch::int
  FROM candidates ORDER BY candidates.created_at,candidates.run_id,candidates.record_key`;

test(
  "retention: bounded owner-only pruning, compact diagnostics and stable-page reuse",
  {
    skip: !process.env.BRAIN_TEST_DATABASE_URL,
  },
  async (t) => {
    const { owner, otherOwner, create, cleanup } = storeFixture();
    const pool = getPool();
    let invocation = 0;
    const retainConsolidationRecords = async (who: string) => {
      const result = await runPhase(
        who,
        "retention",
        "2026-11-15",
        `retention-test-${invocation++}`,
      );
      assert.ok("deleted" in result);
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      return result;
    };
    try {
      await t.test(
        "retention: matches main across pages at a fixed clock",
        async (differential) => {
          type Candidate = {
            run_id: string;
            record_key: string;
            created_at: string;
            batch: number;
          };
          for (const [name, hasCandidates, hasLegacy, count] of [
            ["no evaluation candidates", false, false, 1502],
            [
              "no evaluation candidates with a legacy judgment",
              false,
              true,
              1502,
            ],
            ["legacy protects evaluation candidates", true, true, 1502],
            [
              "compact judgments protect only referenced evaluations",
              true,
              false,
              1502,
            ],
          ] as const) {
            await differential.test(name, async (scenario) => {
              const judgments = [
                { evaluationKey: "evaluation:referenced" },
                ...(hasLegacy ? [{ questions: {} }] : []),
              ];
              let expected: Candidate[] = [];
              let fixtureRows = 0;
              // Fixtures, oracle and real prepare share now() from the same BEGIN.
              scenario.mock.method(pool, "connect", async () => {
                scenario.mock.restoreAll();
                const client = await pool.connect();
                scenario.mock.method(
                  client,
                  "query",
                  async (statement: string) => {
                    scenario.mock.restoreAll();
                    assert.equal(statement, "BEGIN");
                    const result = await client.query(statement);
                    const inserted = await client.query(
                      `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload,created_at)
                   SELECT $1,'old-'||n,'record','run','{}'::jsonb,now()-interval '15 days'
                   FROM generate_series(1,1498) n
                   UNION ALL
                   SELECT $1,'m-retained-'||n,'record','analysis:recent-'||n,'{}',now()-interval '1 day'
                   FROM generate_series(1,1000) n
                   WHERE $3::boolean
                   UNION ALL
                   SELECT $1,run_id,'record',record_key,payload,now()-age
                   FROM (VALUES
                     ('at-14','run','{}',interval '14 days'),
                     ('inside-14','run','{}',interval '14 days' - interval '1 microsecond'),
                     ('at-60','analysis:expired','{"judgments":[{"questions":{}}]}',interval '60 days'),
                     ('inside-60','analysis:still-latest','{}',interval '60 days' - interval '1 microsecond'),
                     ('a-cross-page','analysis:across-page','{"judgments":{}}',interval '20 days'),
                     ('z-cross-page','analysis:across-page','{"judgments":[{"evaluationKey":"run:referenced"}]}',interval '20 days'),
                     ('analysis','analysis:kept',$2::jsonb,interval '20 days'),
                     ('ragged','run:referenced','{}',interval '15 days' + interval '1 microsecond'),
                     ('latest','evaluation:referenced','{}'::jsonb,interval '40 days'),
                     ('referenced-a','evaluation:referenced','{}'::jsonb,interval '70 days'),
                     ('referenced-b','evaluation:referenced','{}'::jsonb,interval '80 days'),
                     ('unreferenced','evaluation:unreferenced','{}'::jsonb,interval '70 days')
                   ) AS fixture(run_id,record_key,payload,age)
                   WHERE $3::boolean OR record_key NOT LIKE 'evaluation:%' OR age < interval '60 days'
                   UNION ALL
                   SELECT $4,run_id,'record',record_key,payload::jsonb,now()-age
                   FROM (VALUES
                     ('foreign-analysis','analysis:kept','{"judgments":[{"state":{},"evaluationKey":"evaluation:unreferenced"}]}',interval '1 day'),
                     ('foreign-evaluation','evaluation:foreign','{}',interval '70 days')
                   ) AS foreign_fixture(run_id,record_key,payload,age)`,
                      [
                        owner,
                        JSON.stringify({ judgments }),
                        hasCandidates,
                        otherOwner,
                      ],
                    );
                    fixtureRows = inserted.rowCount ?? 0;
                    expected = (
                      await client.query<Candidate>(mainCandidates, [owner])
                    ).rows;
                    return result;
                  },
                );
                return client;
              });
              try {
                const runId = "retention-differential";
                const plan = await prepareConsolidationRetention(owner, runId);
                const { rows } = await pool.query<Candidate>(
                  `SELECT r.run_id,r.record_key,r.created_at::text,split_part(b.record_key,':',3)::int AS batch
                 FROM brain_consolidation_records b
                 CROSS JOIN LATERAL jsonb_to_recordset(b.payload->'rows')
                   AS r(run_id text,record_key text,created_at timestamptz)
                 WHERE b.owner_id=$1 AND b.run_id=$2 AND b.kind='record' AND b.record_key LIKE 'retention:batch:%'
                 ORDER BY r.created_at,r.run_id,r.record_key`,
                  [owner, runId],
                );
                assert.equal(expected.length, count);
                assert.deepEqual(rows, expected);
                assert.deepEqual(
                  rows
                    .filter((row) => /^(at|inside)-/.test(row.run_id))
                    .map((row) => row.run_id),
                  ["at-60", "at-14"],
                );
                assert.deepEqual(plan, {
                  batches: Math.ceil(count / 500),
                  candidates: count,
                });
                const readPlan = async () =>
                  (
                    await pool.query(
                      `SELECT payload FROM brain_consolidation_records
                 WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key='retention:plan'`,
                      [owner, runId],
                    )
                  ).rows[0].payload;
                const stored = await readPlan();
                assert.ok(
                  Number.isInteger(stored.prepareMs) && stored.prepareMs >= 0,
                );
                assert.deepEqual(stored, {
                  ...plan,
                  prepareMs: stored.prepareMs,
                });
                assert.deepEqual(
                  await prepareConsolidationRetention(owner, runId),
                  plan,
                );
                assert.deepEqual(await readPlan(), stored);
                const writes = await pool.query<{ record_key: string }>(
                  `SELECT record_key FROM brain_consolidation_records WHERE owner_id=$1 AND run_id=$2
                   ORDER BY record_key`,
                  [owner, runId],
                );
                assert.deepEqual(
                  writes.rows.map(({ record_key }) => record_key),
                  [
                    ...Array.from(
                      { length: plan.batches },
                      (_, batch) => `retention:batch:${batch}`,
                    ),
                    "retention:plan",
                  ],
                );
                const all = await pool.query(
                  `SELECT 1 FROM brain_consolidation_records WHERE owner_id IN ($1,$2)`,
                  [owner, otherOwner],
                );
                assert.equal(all.rowCount, fixtureRows + plan.batches + 1);
                const readSource = async () =>
                  (
                    await pool.query<Omit<Candidate, "batch">>(
                      `SELECT run_id,record_key,created_at::text FROM brain_consolidation_records
                     WHERE owner_id=$1 AND kind='record' AND run_id<>$2
                     ORDER BY created_at,run_id,record_key`,
                      [owner, runId],
                    )
                  ).rows;
                const before = await readSource();
                for (let batch = 0; batch < plan.batches; batch++) {
                  const deleted = expected.filter((row) => row.batch === batch);
                  const remove = new Set(
                    deleted.map(({ run_id, record_key }) =>
                      JSON.stringify([run_id, record_key]),
                    ),
                  );
                  assert.equal(
                    await pruneConsolidationBatch(owner, runId, batch),
                    deleted.length,
                  );
                  assert.equal(
                    await pruneConsolidationBatch(owner, runId, batch),
                    deleted.length,
                  );
                  for (let i = before.length - 1; i >= 0; i--) {
                    const { run_id, record_key } = before[i];
                    if (remove.has(JSON.stringify([run_id, record_key])))
                      before.splice(i, 1);
                  }
                  assert.deepEqual(await readSource(), before);
                }
              } finally {
                await pool.query(
                  "DELETE FROM brain_consolidation_records WHERE owner_id IN ($1,$2)",
                  [owner, otherOwner],
                );
              }
            });
          }
        },
      );
      await t.test(
        "retention: rollback discards the plan and retry scans from the start",
        async (retry) => {
          const runId = "retention-retry";
          try {
            await pool.query(
              `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload,created_at)
             SELECT $1,'ordinary-'||n,'record','run','{}'::jsonb,now()-interval '15 days'
             FROM generate_series(1,1001) n
             UNION ALL
             SELECT $1,'0-unused-page','receipt',n::text,'{}'::jsonb,now()
             FROM generate_series(1,1000) n
             UNION ALL
             SELECT $1,'before-epoch','record','run','{}'::jsonb,'1969-12-31 23:59:59.999999+00'::timestamptz
             UNION ALL
             SELECT $1,'negative-infinity','record','run','{}'::jsonb,'-infinity'::timestamptz
             UNION ALL
             SELECT $1,'analysis','record','analysis:retry','{"judgments":[{"evaluationKey":"evaluation:keep"}]}',now()
             UNION ALL
             SELECT $1,'evaluation','record','evaluation:keep','{}',now()-interval '70 days'`,
              [owner],
            );
            const expected = await pool.query<{
              run_id: string;
              record_key: string;
              created_at: string;
              batch: number;
            }>(mainCandidates, [owner]);
            const output = async (db: Pick<typeof pool, "query">) =>
              (
                await db.query(
                  `SELECT r.run_id,r.record_key,r.created_at::text,split_part(b.record_key,':',3)::int AS batch
               FROM brain_consolidation_records b
               CROSS JOIN LATERAL jsonb_to_recordset(b.payload->'rows')
                 AS r(run_id text,record_key text,created_at timestamptz)
               WHERE b.owner_id=$1 AND b.run_id=$2 AND b.record_key LIKE 'retention:batch:%'
               ORDER BY batch,r.created_at,r.run_id,r.record_key`,
                  [owner, runId],
                )
              ).rows;
            const invoke = async (interrupt: boolean) => {
              const cursors: unknown[] = [];
              let statements = 0;
              let slowestStatementMs = 0;
              retry.mock.method(pool, "connect", async () => {
                retry.mock.restoreAll();
                const client = await pool.connect();
                const query = client.query.bind(client);
                retry.mock.method(
                  client,
                  "query",
                  async (statement: string, values?: unknown[]) => {
                    if (statement.includes("WITH page AS MATERIALIZED")) {
                      cursors.push(values?.[1]);
                    }
                    if (statement === "COMMIT") {
                      retry.mock.restoreAll();
                      if (interrupt) {
                        assert.deepEqual(await output(client), expected.rows);
                        throw new Error("synthetic pre-commit interruption");
                      }
                    }
                    const started = performance.now();
                    const result = await query(statement, values);
                    if (
                      statement.includes("WITH page AS MATERIALIZED") &&
                      values?.[1] === null
                    ) {
                      assert.deepEqual(result.rows, [
                        {
                          cursor: ["0-unused-page", "receipt", "999"],
                          candidates: [],
                          analyses: [],
                        },
                      ]);
                    }
                    statements++;
                    slowestStatementMs = Math.max(
                      slowestStatementMs,
                      performance.now() - started,
                    );
                    return result;
                  },
                );
                return client;
              });
              if (interrupt) {
                await assert.rejects(
                  prepareConsolidationRetention(owner, runId),
                  /pre-commit interruption/,
                );
              } else {
                assert.deepEqual(
                  await prepareConsolidationRetention(owner, runId),
                  { batches: 3, candidates: 1003 },
                );
                retry.diagnostic(
                  JSON.stringify({
                    statements,
                    slowestStatementMs,
                    testProcessPeakRssKiB: process.resourceUsage().maxRSS,
                  }),
                );
              }
              return cursors;
            };
            const initial = await invoke(true);
            assert.equal(initial.length, 3);
            assert.deepEqual(initial.slice(0, 2), [null, "0-unused-page"]);
            const retained = await pool.query(
              "SELECT count(*)::int AS n FROM brain_consolidation_records WHERE owner_id=$1",
              [owner],
            );
            assert.equal(retained.rows[0].n, 2005);
            assert.deepEqual(await output(pool), []);
            assert.deepEqual(await invoke(false), initial);
            assert.deepEqual(await output(pool), expected.rows);
          } finally {
            await pool.query(
              "DELETE FROM brain_consolidation_records WHERE owner_id=$1",
              [owner],
            );
          }
        },
      );
      await t.test(
        "retention: malformed judgments with each gate state",
        async (malformed) => {
          for (const [name, payload, oracleFails] of [
            ["JSON null", { judgments: null }, true],
            ["object", { judgments: {} }, true],
            ["missing field", {}, false],
          ] as const) {
            for (const gateOpen of [false, true]) {
              await malformed.test(
                `${name}, gate ${gateOpen ? "open" : "closed"}`,
                async () => {
                  const runId = "retention-malformed";
                  try {
                    await pool.query(
                      `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload,created_at)
                   SELECT $1,run_id,'record',record_key,payload,now()-age
                   FROM (VALUES
                     ('analysis','analysis:recent',$2::jsonb,interval '1 day'),
                     ('ordinary','run','{}',interval '15 days'),
                     ('evaluation','evaluation:old','{}',interval '70 days')
                   ) AS fixture(run_id,record_key,payload,age)
                   WHERE $3::boolean OR run_id <> 'evaluation'`,
                      [owner, JSON.stringify(payload), gateOpen],
                    );
                    const candidates = gateOpen ? 2 : 1;
                    const previous = pool.query(mainCandidates, [owner]);
                    if (oracleFails && gateOpen)
                      await assert.rejects(previous, { code: "22023" });
                    else assert.equal((await previous).rowCount, candidates);

                    const current = prepareConsolidationRetention(owner, runId);
                    if (oracleFails && gateOpen) {
                      await assert.rejects(current, { code: "22023" });
                      const untouched = await pool.query(
                        "SELECT 1 FROM brain_consolidation_records WHERE owner_id=$1",
                        [owner],
                      );
                      assert.equal(untouched.rowCount, 3);
                    } else {
                      assert.deepEqual(await current, {
                        batches: 1,
                        candidates,
                      });
                    }
                  } finally {
                    await pool.query(
                      "DELETE FROM brain_consolidation_records WHERE owner_id=$1",
                      [owner],
                    );
                  }
                },
              );
            }
          }
        },
      );
      await t.test(
        "retention: exact age boundaries, all dependency versions and receipt exclusion",
        async (boundary) => {
          // Seed after BEGIN so the rows and prepare use the same PostgreSQL now().
          boundary.mock.method(pool, "connect", async () => {
            boundary.mock.restoreAll();
            const client = await pool.connect();
            boundary.mock.method(client, "query", async (statement: string) => {
              boundary.mock.restoreAll();
              assert.equal(statement, "BEGIN");
              const result = await client.query(statement);
              await client.query(
                `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload,created_at)
                 SELECT $1,run_id,kind,record_key,payload::jsonb,now()-age
                 FROM (VALUES
                   ('at-14','record','run','{}',interval '14 days'),
                   ('inside-14','record','run','{}',interval '14 days' - interval '1 microsecond'),
                   ('legacy-at-14','record','analysis:replaced','{"judgments":[{"state":{}}]}',interval '14 days'),
                   ('replacement','record','analysis:replaced','{}',interval '3 days'),
                   ('legacy-at-60','record','analysis:expired','{"judgments":[{"questions":{}}]}',interval '60 days'),
                   ('legacy-at-60','receipt','analysis:expired','{"judgments":[{"questions":{}}]}',interval '61 days'),
                   ('inside-60','record','analysis:kept','{"judgments":[{"evaluationKey":"evaluation:referenced"}]}',interval '60 days' - interval '1 microsecond'),
                   ('evaluation-a','record','evaluation:referenced','{}',interval '70 days'),
                   ('evaluation-b','record','evaluation:referenced','{}',interval '80 days'),
                   ('evaluation-c','record','evaluation:referenced','{}',interval '90 days'),
                   ('unreferenced','record','evaluation:unreferenced','{}',interval '70 days')
                 ) AS fixture(run_id,kind,record_key,payload,age)`,
                [otherOwner],
              );
              return result;
            });
            return client;
          });

          const runId = "retention-boundaries";
          const plan = await prepareConsolidationRetention(otherOwner, runId);
          assert.deepEqual(plan, { batches: 1, candidates: 4 });
          assert.equal(await pruneConsolidationBatch(otherOwner, runId, 0), 4);
          const { rows } = await pool.query<{ identity: string }>(
            `SELECT run_id||'/'||kind AS identity FROM brain_consolidation_records
             WHERE owner_id=$1 AND run_id<>$2 ORDER BY run_id,kind`,
            [otherOwner, runId],
          );
          assert.deepEqual(
            rows.map(({ identity }) => identity),
            [
              "evaluation-a/record",
              "evaluation-b/record",
              "evaluation-c/record",
              "inside-14/record",
              "inside-60/record",
              "legacy-at-60/receipt",
              "replacement/record",
            ],
          );
        },
      );
      const page = await create();
      const snapshot = buildSnapshot([page]);
      const [task] = createAnalysisTasks(snapshot);
      const request = {
        state: { text: "Synthetic source evidence" },
        questions: {
          objective: {
            type: "boolean" as const,
            instructions: "Is it documented?",
          },
        },
      };
      const evaluation = {
        model: JEV_MODEL,
        answers: { objective: { type: "boolean" as const, probability: 0.2 } },
        promptVersion: "synthetic-v1",
        inputTokens: 30,
        outputTokens: 2,
      };
      const evaluationKey = evaluationCacheKey(request);
      const analysisKey = `analysis:${task.id}` as const;
      const analysis = {
        taskId: task.id,
        status: "complete",
        findings: [],
        judgments: [{ ...request, ...evaluation }],
      };
      for (const key of [analysisKey, "verification:compact"] as const) {
        await saveConsolidationRecord(owner, "kept", key, analysis);
        const stored = await readConsolidationRecord<{ judgments: unknown[] }>(
          owner,
          "kept",
          key,
        );
        assert.deepEqual(stored?.judgments, [{ evaluationKey, ...evaluation }]);
        assert.ok(
          !JSON.stringify(stored).includes("Synthetic source evidence"),
        );
      }
      await pool.query(
        `INSERT INTO brain_consolidation_records VALUES ($1,'legacy','record','analysis:legacy',$2::jsonb,now()-interval '61 days')`,
        [owner, JSON.stringify(analysis)],
      );
      await saveConsolidationRecord(
        owner,
        "legacy",
        "analysis:legacy",
        analysis,
      );
      assert.deepEqual(
        await readConsolidationRecord(owner, "legacy", "analysis:legacy"),
        analysis,
      );
      await saveConsolidationRecord(
        owner,
        "old-evaluation",
        evaluationKey,
        evaluation,
      );
      await saveConsolidationRecord(owner, "superseded", analysisKey, analysis);
      await saveConsolidationRecord(otherOwner, "untouched", "run", {});
      await pool.query(
        `UPDATE brain_consolidation_records SET created_at=now()-interval '59 days' WHERE owner_id=$1 AND run_id='kept'`,
        [owner],
      );
      await pool.query(
        `UPDATE brain_consolidation_records SET created_at=now()-interval '90 days' WHERE owner_id=$1 AND run_id IN ('old-evaluation','superseded')`,
        [owner],
      );
      // More than two batches of stale per-run records, plus all cache families.
      await pool.query(
        `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload,created_at)
      SELECT $1,'stale-'||n,'record','run','{}',now()-interval '15 days' FROM generate_series(1,1001) n`,
        [owner],
      );
      for (const prefix of [
        "analysis:",
        "evaluation:",
        "decision:",
        "task-keeper:",
      ] as const) {
        for (const days of [59, 61])
          await pool.query(
            `INSERT INTO brain_consolidation_records VALUES ($1,'age-test','record',$2,'{}',now()-$3::interval)`,
            [owner, `${prefix}${days}`, `${days} days`],
          );
      }
      for (const key of ["apply", "task-links:legacy"])
        await pool.query(
          `INSERT INTO brain_consolidation_records VALUES ($1,'operations','receipt',$2,'{}',now()-interval '200 days')`,
          [owner, key],
        );
      await pool.query(
        `INSERT INTO brain_page_chunks
      (owner_id,page_id,page_version,embedding_model,chunker_version,chunk_index,content_hash,content,start_offset,end_offset,token_count,embedding)
      VALUES ($1,$2,1,'synthetic','synthetic',0,$3,'Synthetic chunk',0,15,3,$4::vector)`,
        [
          owner,
          page.id,
          "a".repeat(64),
          `[${Array(1536).fill(0.1).join(",")}]`,
        ],
      );
      // Snapshot every non-operational table, including pages/revisions/chunks/tasks.
      const tables = await pool.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'brain_consolidation_records' ORDER BY tablename`,
      );
      const capture = async () =>
        Promise.all(
          tables.rows.map(async ({ tablename }) => {
            assert.match(tablename, /^[a-zA-Z_]+$/);
            return (
              await pool.query(
                `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM "${tablename}" t`,
              )
            ).rows[0].rows;
          }),
        );
      const before = await capture();
      const count = async () =>
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM brain_consolidation_records WHERE owner_id=$1 AND record_key NOT LIKE 'retention:%'`,
            [owner],
          )
        ).rows[0].n as number;
      const recordsBefore = await count();
      const result = await retainConsolidationRecords(owner);
      const recordsAfter = await count();
      assert.equal(recordsBefore - recordsAfter, result.deleted);
      assert.equal(result.deleted, 1008); // run rows, superseded analysis, expired verification, four caches
      assert.equal(result.batches, 3);
      assert.deepEqual(await capture(), before);
      assert.ok(await readConsolidationRecord(otherOwner, "untouched", "run"));
      assert.ok(
        await readConsolidationRecord(owner, "old-evaluation", evaluationKey),
      );
      for (const prefix of [
        "analysis:",
        "evaluation:",
        "decision:",
        "task-keeper:",
      ] as const) {
        assert.ok(
          await readConsolidationRecord(owner, "age-test", `${prefix}59`),
        );
        assert.equal(
          await readConsolidationRecord(owner, "age-test", `${prefix}61`),
          null,
        );
      }
      assert.equal(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM brain_consolidation_records WHERE owner_id=$1 AND kind='receipt'`,
            [owner],
          )
        ).rows[0].n,
        2,
      );
      assert.equal((await retainConsolidationRecords(owner)).deleted, 0);
      const provider = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("No paid JEV calls allowed");
      });
      await saveConsolidationRecord(
        owner,
        "tonight",
        `snapshot:${snapshot.id}`,
        snapshot,
      );
      const scan = await prepareConsolidationScan(
        owner,
        "tonight",
        snapshot.id,
        100,
      );
      assert.equal(scan.reused, 1);
      assert.equal(scan.tasks.length, 0);
      assert.deepEqual(
        await evaluatePersisted(owner, "tonight", request, async () => {
          throw new Error("No paid JEV calls allowed");
        }),
        evaluation,
      );
      assert.equal(provider.mock.callCount(), 0);
      // Once the analysis expires, its older evaluation may be pruned too.
      await pool.query(
        `UPDATE brain_consolidation_records SET created_at=now()-interval '61 days' WHERE owner_id=$1 AND run_id='kept'`,
        [owner],
      );
      assert.equal((await retainConsolidationRecords(owner)).deleted, 2);
      assert.equal(
        await readConsolidationRecord(owner, "old-evaluation", evaluationKey),
        null,
      );
      console.log(
        `Synthetic retention: before=${recordsBefore}, after=${recordsAfter}, deleted=${result.deleted}, batches=${result.batches}; receipts=2; stable-page provider calls=0; all other tables unchanged`,
      );
      // A retained legacy analysis protects even unrelated old evaluation keys.
      await pool.query(
        `INSERT INTO brain_consolidation_records VALUES
        ($1,'legacy-protection','record','analysis:legacy-kept',$2::jsonb,now()-interval '20 days'),
        ($1,'legacy-evaluation','record','evaluation:unrelated','{}',now()-interval '90 days')`,
        [owner, JSON.stringify(analysis)],
      );
      for (const prefix of ["snapshot:", "verification:", "run"])
        await pool.query(
          `INSERT INTO brain_consolidation_records VALUES ($1,'old-run','record',$2,'{}',now()-interval '15 days')`,
          [owner, prefix],
        );
      await pool.query(
        `INSERT INTO brain_consolidation_records VALUES
        ($1,'tie-a','record','analysis:tie','{}',now()-interval '20 days'),
        ($1,'tie-z','record','analysis:tie','{}',now()-interval '20 days')`,
        [owner],
      );
      const legacy = await retainConsolidationRecords(owner);
      assert.equal(legacy.deleted, 4);
      assert.ok(
        await readConsolidationRecord(
          owner,
          "legacy-evaluation",
          "evaluation:unrelated",
        ),
      );
      assert.equal(
        await readConsolidationRecord(owner, "tie-a", "analysis:tie"),
        null,
      );
      assert.ok(await readConsolidationRecord(owner, "tie-z", "analysis:tie"));
      assert.deepEqual(
        (
          await pool.query(
            "SELECT record_key FROM brain_consolidation_records WHERE owner_id=$1 AND run_id='old-run'",
            [owner],
          )
        ).rows,
        [],
      );
      // Replay the same Workflow invocation, including completed batch steps.
      const replay = await runPhase(
        owner,
        "retention",
        "2026-11-15",
        `retention-test-${invocation - 1}`,
      );
      assert.ok("deleted" in replay);
      assert.equal(replay.deleted, legacy.deleted);
      await pool.query(
        `UPDATE brain_consolidation_records SET created_at=now()-interval '61 days' WHERE owner_id=$1 AND run_id='legacy-protection'`,
        [owner],
      );
      assert.equal((await retainConsolidationRecords(owner)).deleted, 2);
      assert.equal(
        await readConsolidationRecord(
          owner,
          "legacy-evaluation",
          "evaluation:unrelated",
        ),
        null,
      );
      // Exercise a real runPhase failure with a successful outcome write, then
      // read the same Operations backend used by the existing error display.
      const log = t.mock.method(console, "error", () => {});
      await pool.query(
        `INSERT INTO brain_consolidation_records VALUES
         ($1,'bad-legacy','record','analysis:bad-shape','{"judgments":{}}',now()),
         ($1,'bad-legacy','record','evaluation:bad-shape','{}',now()-interval '61 days')`,
        [owner],
      );
      const failure = await runPhase(
        owner,
        "retention",
        "2026-11-15",
        "retention-failed",
      );
      assert.equal(failure.status, "failed");
      assert.ok("error" in failure);
      assert.equal(failure.error, "cannot extract elements from an object");
      assert.ok(
        log.mock.calls.some(
          (call) => call.arguments[0] === "nightly.retention_failed",
        ),
      );
      const operations = await operationsStatus(owner);
      const failedStage = operations.jobs.find(
        (job) => job.workflowRunId === "retention-failed",
      );
      assert.equal(failedStage?.kind, "retention");
      assert.equal(failedStage?.status, "failed");
      assert.equal(
        failedStage?.error,
        "cannot extract elements from an object",
      );
      log.mock.restore();
    } finally {
      await cleanup();
    }
  },
);
