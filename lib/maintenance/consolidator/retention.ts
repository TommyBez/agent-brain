import type { PoolClient } from "pg";
import { assertOwner } from "../../brain/utils";
import { transaction } from "../../db";

const PAGE_SIZE = 1000;
const BATCH_SIZE = 500;
const PLAN_KEY = "retention:plan";
const CHECKPOINT_KEY = "retention:prepare";
const batchKey = (batch: number) => `retention:batch:${batch}`;
const workKey = (page: number) => String(page).padStart(16, "0");

type Plan = { batches: number; candidates: number };
type Identity = { run_id: string; record_key: string; created_at: string };
type SourceCursor = { run_id: string; kind: string; record_key: string };
type Checkpoint = Plan & {
  stagingId: string;
  recent: string;
  cache: string;
  stagedAt: string;
  step: number;
  prepareMs: number;
  phase: "source" | "dependencies" | "batches" | "cleanup" | "done";
  source: SourceCursor | null;
  workPages: number;
  workDone: number;
  needsDependencies: boolean;
  legacy: boolean;
  candidateCursor: string | null;
  dependencyCursor: string | null;
  tail: Identity[];
};
type StoredPrepare =
  | { record_key: typeof PLAN_KEY; payload: Plan }
  | { record_key: typeof CHECKPOINT_KEY; payload: Checkpoint };

const stagingKeys = (state: Checkpoint) => ({
  candidate: `retention:${state.stagingId}:candidate`,
  workRun: `retention:${state.stagingId}:work`,
  dependencyRun: `retention:${state.stagingId}:dependency`,
});

/** The owner lock holds across all pages. Only the step number and final plan
 * cross the Workflow boundary. The database holds all intermediate results. */
export async function prepareConsolidationRetention(
  ownerId: string,
  runId: string,
) {
  for (let step = 0; ; step++) {
    const plan = await prepareConsolidationRetentionPage(ownerId, runId, step);
    if (plan) return plan;
  }
}

export async function prepareConsolidationRetentionPage(
  ownerId: string,
  runId: string,
  step: number,
): Promise<Plan | null> {
  "use step";
  assertOwner(ownerId);
  const startedAt = performance.now();
  return transaction(async (db) => {
    // Keep range walks and point probes on the existing B-trees.
    await db.query(`SET LOCAL statement_timeout='5s';
      SET LOCAL lock_timeout='1s';
      SET LOCAL enable_seqscan=off;
      SET LOCAL enable_bitmapscan=off`);
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      ownerId,
      `retention:${runId}`,
    ]);
    const previous = await db.query<StoredPrepare>(
      `SELECT record_key,payload FROM brain_consolidation_records
       WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key IN ($3,$4)`,
      [ownerId, runId, PLAN_KEY, CHECKPOINT_KEY],
    );
    const plan = previous.rows.find(
      (row) => row.record_key === PLAN_KEY,
    )?.payload;
    if (plan) return { batches: plan.batches, candidates: plan.candidates };

    let state = previous.rows.find(
      (row) => row.record_key === CHECKPOINT_KEY,
    )?.payload;
    if (!state) {
      // Preserve the transaction clock, including microseconds, across every page.
      const clock = await db.query<
        Pick<Checkpoint, "stagingId" | "recent" | "cache" | "stagedAt">
      >(
        `SELECT gen_random_uuid()::text AS "stagingId", now()::text AS "stagedAt",
           (now() - interval '14 days')::text AS recent,
           (now() - interval '60 days')::text AS cache`,
      );
      state = {
        ...clock.rows[0],
        step: 0,
        prepareMs: 0,
        phase: "source",
        source: null,
        workPages: 0,
        workDone: 0,
        needsDependencies: false,
        legacy: false,
        candidateCursor: null,
        dependencyCursor: null,
        batches: 0,
        candidates: 0,
        tail: [],
      };
    }
    // A retry can arrive after COMMIT succeeded but the step response was lost.
    if (step < state.step) return null;
    if (step !== state.step)
      throw new Error("Retention prepare page is out of order");

    switch (state.phase) {
      case "source":
        await stageSourcePage(db, ownerId, runId, state);
        break;
      case "dependencies":
        await stageDependencies(db, ownerId, state);
        break;
      case "batches":
        await writeBatches(db, ownerId, runId, state);
        break;
      case "cleanup":
        await clearStaging(db, ownerId, state);
        break;
    }

    state.prepareMs += performance.now() - startedAt;
    const complete = state.phase === "done";
    const summary = { batches: state.batches, candidates: state.candidates };
    await db.query(
      `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
       VALUES ($1,$2,'record',$3,$4::jsonb)
       ON CONFLICT (owner_id,run_id,kind,record_key) DO UPDATE SET payload=EXCLUDED.payload`,
      [
        ownerId,
        runId,
        complete ? PLAN_KEY : CHECKPOINT_KEY,
        JSON.stringify(
          complete
            ? { ...summary, prepareMs: Math.round(state.prepareMs) }
            : { ...state, step: step + 1 },
        ),
      ],
    );
    if (!complete) return null;
    await db.query(
      `DELETE FROM brain_consolidation_records
       WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3`,
      [ownerId, runId, CHECKPOINT_KEY],
    );
    return summary;
  });
}

async function stageSourcePage(
  db: PoolClient,
  ownerId: string,
  runId: string,
  state: Checkpoint,
) {
  const keys = stagingKeys(state);
  // Limit raw PK entries before filtering, including receipts and ineligible
  // rows. The latest lookup seeks straight to the first version in the cache
  // index, even for keys with many versions or no version inside 60 days.
  const {
    rows: [page],
  } = await db.query<{
    cursor: SourceCursor | null;
    more: boolean;
    work: boolean;
    evaluation: boolean;
  }>(
    `WITH scanned AS MATERIALIZED (
       SELECT run_id,kind,record_key,created_at FROM brain_consolidation_records
       WHERE owner_id=$1 AND ($2::text IS NULL OR (run_id,kind,record_key)>($2,$3,$4))
       ORDER BY run_id,kind,record_key LIMIT ($5::int+1)
     ), page AS MATERIALIZED (
       SELECT * FROM scanned ORDER BY run_id,kind,record_key LIMIT $5
     ), eligible AS MATERIALIZED (
       SELECT p.*, CASE
         WHEN p.created_at <= $6::timestamptz
           AND p.record_key ~ '^(analysis:|evaluation:|decision:|task-keeper:)'
         THEN coalesce(p.run_id=(
           SELECT r.run_id FROM brain_consolidation_records r
           WHERE r.owner_id=$1 AND r.kind='record' AND r.record_key=p.record_key
             AND r.created_at > $7::timestamptz
           ORDER BY r.created_at DESC,r.run_id DESC LIMIT 1
         ),false) ELSE false END AS latest
       FROM page p
       WHERE p.kind='record' AND p.record_key <> $8 AND p.run_id <> $9
         AND (p.run_id <> $10 OR p.record_key <> $11)
     ), selected AS MATERIALIZED (
       SELECT run_id,record_key,created_at FROM eligible
       WHERE created_at <= $6::timestamptz AND
         NOT latest
     ), candidates AS (
       INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload,created_at)
       SELECT $1,
         $15 || ':' || CASE WHEN created_at='-infinity' THEN '0'
           ELSE '1' || lpad((extract(epoch FROM created_at)*1000000+10000000000000000000)::numeric(21,0)::text,21,'0') END
           || ':' || lpad(($12::bigint*$5+row_number() OVER (ORDER BY run_id,record_key))::text,20,'0'),
         'record',$8,to_jsonb(selected),$13::timestamptz
       FROM selected
     ), work AS (
       INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
       SELECT $1,$9,'record',$14,jsonb_agg(jsonb_build_object('run_id',run_id,'record_key',record_key)
         ORDER BY run_id,record_key)
       FROM eligible
       WHERE record_key LIKE 'analysis:%' AND (created_at > $6::timestamptz OR latest)
       HAVING count(*) > 0
       RETURNING 1
     )
     SELECT (SELECT jsonb_build_object('run_id',run_id,'kind',kind,'record_key',record_key)
       FROM page ORDER BY run_id DESC,kind DESC,record_key DESC LIMIT 1) AS cursor,
       (SELECT count(*)>$5 FROM scanned) AS more,
       EXISTS (SELECT 1 FROM work) AS work,
       EXISTS (SELECT 1 FROM selected WHERE record_key LIKE 'evaluation:%') AS evaluation`,
    [
      ownerId,
      state.source?.run_id ?? null,
      state.source?.kind,
      state.source?.record_key,
      PAGE_SIZE,
      state.recent,
      state.cache,
      keys.candidate,
      keys.workRun,
      runId,
      CHECKPOINT_KEY,
      state.step,
      state.stagedAt,
      workKey(state.workPages),
      state.stagingId,
    ],
  );
  // Candidate run IDs order by timestamp then rank in the source PK scan.
  // This preserves the database's run_id/record_key collation for time ties.
  if (page.work) state.workPages++;
  state.needsDependencies ||= page.evaluation;
  state.source = page.cursor;
  if (!page.more) {
    state.phase =
      state.needsDependencies && state.workPages > 0
        ? "dependencies"
        : "batches";
  }
}

async function stageDependencies(
  db: PoolClient,
  ownerId: string,
  state: Checkpoint,
) {
  const keys = stagingKeys(state);
  // Store full keys in the payload to preserve exact matches, including long
  // keys, while keeping staging rows outside the cache key families.
  const {
    rows: [result],
  } = await db.query<{ legacy: boolean }>(
    `WITH judgments AS MATERIALIZED (
       SELECT j->>'evaluationKey' AS key, j ? 'state' OR j ? 'questions' AS legacy
       FROM brain_consolidation_records work
       CROSS JOIN LATERAL jsonb_to_recordset(work.payload) AS a(run_id text,record_key text)
       CROSS JOIN LATERAL (
         SELECT payload FROM brain_consolidation_records r
         WHERE r.owner_id=$1 AND r.run_id=a.run_id AND r.kind='record'
           AND r.record_key=a.record_key LIMIT 1
       ) r
       CROSS JOIN LATERAL jsonb_array_elements(coalesce(r.payload->'judgments','[]'::jsonb)) j
       WHERE work.owner_id=$1 AND work.run_id=$2 AND work.kind='record' AND work.record_key=$3
     ), legacy AS MATERIALIZED (
       SELECT EXISTS (SELECT 1 FROM judgments WHERE legacy) AS found
     ), keys AS (
       SELECT DISTINCT key FROM judgments
       WHERE NOT (SELECT found FROM legacy) AND char_length(key) BETWEEN 1 AND 256
     ), saved AS (
       INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
       SELECT $1,$4,'record','retention:key:'||encode(sha256(convert_to(key,'UTF8')),'hex'),
         jsonb_object_agg(key,true)
       FROM keys GROUP BY 4
       ON CONFLICT (owner_id,run_id,kind,record_key) DO UPDATE
       SET payload=brain_consolidation_records.payload || EXCLUDED.payload
       WHERE NOT brain_consolidation_records.payload @> EXCLUDED.payload
     )
     SELECT found AS legacy FROM legacy`,
    [ownerId, keys.workRun, workKey(state.workDone), keys.dependencyRun],
  );
  state.workDone++;
  state.legacy = result.legacy;
  if (state.legacy || state.workDone === state.workPages)
    state.phase = "batches";
}

async function writeBatches(
  db: PoolClient,
  ownerId: string,
  runId: string,
  state: Checkpoint,
) {
  const keys = stagingKeys(state);
  const { rows: page } = await db.query<{
    cursor: string;
    candidate: Identity | null;
  }>(
    `WITH picked AS MATERIALIZED (
       SELECT run_id,payload FROM brain_consolidation_records
       WHERE owner_id=$1 AND kind='record' AND record_key=$2 AND created_at=$3::timestamptz
         AND run_id>$4 AND run_id<$9
       ORDER BY run_id LIMIT $5
     )
     SELECT p.run_id AS cursor,
       CASE WHEN CASE
         WHEN $6::boolean THEN p.payload->>'record_key' NOT LIKE 'evaluation:%'
         WHEN $7::boolean THEN NOT EXISTS (
           SELECT 1 FROM brain_consolidation_records d
           WHERE d.owner_id=$1 AND d.run_id=$8 AND d.kind='record'
             AND d.record_key='retention:key:'||encode(sha256(convert_to(p.payload->>'record_key','UTF8')),'hex')
             AND d.payload ? (p.payload->>'record_key')
         )
         ELSE true END THEN p.payload END AS candidate
     FROM picked p ORDER BY p.run_id`,
    [
      ownerId,
      keys.candidate,
      state.stagedAt,
      state.candidateCursor ?? state.stagingId,
      PAGE_SIZE,
      state.legacy,
      state.needsDependencies,
      keys.dependencyRun,
      `${state.stagingId}:2`,
    ],
  );
  const pending = state.tail.concat(
    page.flatMap(({ candidate }) => (candidate ? [candidate] : [])),
  );
  const last = page.length < PAGE_SIZE;
  const batches = [];
  while (pending.length >= BATCH_SIZE || (last && pending.length > 0)) {
    const rows = pending.splice(0, BATCH_SIZE);
    batches.push({ record_key: batchKey(state.batches++), payload: { rows } });
    state.candidates += rows.length;
  }
  if (batches.length > 0) {
    await db.query(
      `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
       SELECT $1,$2,'record',record_key,payload
       FROM jsonb_to_recordset($3::jsonb) AS b(record_key text,payload jsonb)`,
      [ownerId, runId, JSON.stringify(batches)],
    );
  }
  const cursor = page.at(-1)?.cursor;
  if (cursor) {
    await db.query(
      `DELETE FROM brain_consolidation_records
       WHERE owner_id=$1 AND kind='record' AND record_key=$2 AND created_at=$3::timestamptz
         AND run_id>$4 AND run_id<=$5`,
      [
        ownerId,
        keys.candidate,
        state.stagedAt,
        state.candidateCursor ?? state.stagingId,
        cursor,
      ],
    );
    state.candidateCursor = cursor;
  }
  state.tail = pending;
  if (last) {
    state.phase = "cleanup";
    state.workDone = 0;
  }
}

async function clearStaging(
  db: PoolClient,
  ownerId: string,
  state: Checkpoint,
) {
  const keys = stagingKeys(state);
  const {
    rows: [page],
  } = await db.query<{ cursor: string | null; more: boolean }>(
    `WITH picked AS MATERIALIZED (
       SELECT record_key FROM brain_consolidation_records
       WHERE owner_id=$1 AND run_id=$2 AND kind='record'
         AND ($3::text IS NULL OR record_key>$3)
       ORDER BY record_key LIMIT $4
     ), edge AS (
       SELECT max(record_key) AS cursor,count(*)=$4 AS more FROM picked
     ), removed AS (
       DELETE FROM brain_consolidation_records
       WHERE owner_id=$1 AND run_id=$2 AND kind='record'
         AND ($3::text IS NULL OR record_key>$3) AND record_key<=(SELECT cursor FROM edge)
     )
     SELECT * FROM edge`,
    [ownerId, keys.dependencyRun, state.dependencyCursor, PAGE_SIZE],
  );
  state.dependencyCursor = page.cursor;
  // Worklist pages have consecutive keys and can be removed in a bounded range.
  // Reuse workDone as the cleanup cursor after the dependency scan finishes.
  const workEnd = Math.min(state.workDone + PAGE_SIZE, state.workPages);
  await db.query(
    `DELETE FROM brain_consolidation_records
     WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key >= $3 AND record_key < $4`,
    [ownerId, keys.workRun, workKey(state.workDone), workKey(workEnd)],
  );
  state.workDone = workEnd;
  if (!page.more && workEnd === state.workPages) state.phase = "done";
}

/** Exactly one bounded batch per step. No legacy payload reads, no dependency
 * computation, and primary-key deletes only. Persist the result atomically so a
 * retry after commit reports the same count and never repeats its deletions.
 */
export async function pruneConsolidationBatch(
  ownerId: string,
  runId: string,
  batch: number,
) {
  "use step";
  assertOwner(ownerId);
  return transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='5s'");
    await db.query("SET LOCAL lock_timeout='1s'");
    const plan = await db.query<{
      payload: { rows?: unknown[]; deleted?: number };
    }>(
      `SELECT payload FROM brain_consolidation_records WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3 FOR UPDATE`,
      [ownerId, runId, batchKey(batch)],
    );
    if (!plan.rows[0]) throw new Error("Retention batch is unavailable");
    if (plan.rows[0].payload.deleted !== undefined)
      return plan.rows[0].payload.deleted;
    const result = await db.query(
      `DELETE FROM brain_consolidation_records r
       USING jsonb_to_recordset($2::jsonb) AS v(run_id text,record_key text,created_at timestamptz)
       WHERE r.owner_id=$1 AND r.kind='record' AND r.run_id=v.run_id
         AND r.record_key=v.record_key AND r.created_at=v.created_at`,
      [ownerId, JSON.stringify(plan.rows[0].payload.rows)],
    );
    const deleted = result.rowCount ?? 0;
    await db.query(
      `UPDATE brain_consolidation_records SET payload=$4::jsonb WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3`,
      [ownerId, runId, batchKey(batch), JSON.stringify({ deleted })],
    );
    return deleted;
  });
}

export async function recordRetentionOutcome(
  ownerId: string,
  runId: string,
  outcome: Record<string, unknown>,
) {
  "use step";
  assertOwner(ownerId);
  await transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='5s'");
    await db.query("SET LOCAL lock_timeout='1s'");
    await db.query(
      `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
    VALUES ($1,$2,'record','retention:outcome',$3::jsonb)
    ON CONFLICT (owner_id,run_id,kind,record_key) DO UPDATE SET payload=EXCLUDED.payload`,
      [ownerId, runId, JSON.stringify(outcome)],
    );
  });
}
