import type { PoolClient } from "pg";
import { assertOwner } from "../../brain/utils";
import { transaction } from "../../db";

const PAGE_SIZE = 1000;
const BATCH_SIZE = 500;
const BATCHES_PER_WRITE = 10;
const PLAN_KEY = "retention:plan";
const batchKey = (batch: number) => `retention:batch:${batch}`;

type Plan = { batches: number; candidates: number };
type RecordKey = { run_id: string; record_key: string };
type Candidate = RecordKey & { timestampUs: bigint | null };
type SourcePage = {
  cursor: [runId: string, kind: string, recordKey: string] | null;
  candidates: [runId: string, recordKey: string, timestampUs: string | null][];
  analyses: [runId: string, recordKey: string][];
};

/** The nightly owner lock spans this step. Only the final batches and plan
 * commit. A retry after rollback scans the owner again from the first page. */
export async function prepareConsolidationRetention(
  ownerId: string,
  runId: string,
): Promise<Plan> {
  "use step";
  assertOwner(ownerId);
  const startedAt = performance.now();
  return transaction(async (db) => {
    await db.query("SET LOCAL statement_timeout='5s'");
    await db.query("SET LOCAL lock_timeout='1s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      ownerId,
      `retention:${runId}`,
    ]);
    const previous = await db.query<{ payload: Plan }>(
      `SELECT payload FROM brain_consolidation_records
       WHERE owner_id=$1 AND run_id=$2 AND kind='record' AND record_key=$3`,
      [ownerId, runId, PLAN_KEY],
    );
    if (previous.rows[0]) {
      const { batches, candidates } = previous.rows[0].payload;
      return { batches, candidates };
    }

    const { candidates, analyses } = await scanRetentionRecords(db, ownerId);
    let eligible = candidates;
    if (
      candidates.some(({ record_key }) => record_key.startsWith("evaluation:"))
    ) {
      const { legacy, keys } = await readRetentionDependencies(
        db,
        ownerId,
        analyses,
      );
      // A reference protects every version of its key, regardless of its run.
      eligible = candidates.filter(({ record_key }) =>
        legacy ? !record_key.startsWith("evaluation:") : !keys.has(record_key),
      );
    }

    // Stable sort preserves the PK scan's run_id/record_key order at equal
    // timestamps, including the database's collation. null is -infinity;
    // eligible records are always at or before the finite age cutoff.
    eligible.sort((a, b) => {
      if (a.timestampUs === b.timestampUs) return 0;
      if (a.timestampUs === null) return -1;
      if (b.timestampUs === null) return 1;
      return a.timestampUs < b.timestampUs ? -1 : 1;
    });

    const plan = {
      batches: Math.ceil(eligible.length / BATCH_SIZE),
      candidates: eligible.length,
    };
    for (let first = 0; first < plan.batches; first += BATCHES_PER_WRITE) {
      const batches = [];
      const end = Math.min(first + BATCHES_PER_WRITE, plan.batches);
      for (let batch = first; batch < end; batch++) {
        const offset = batch * BATCH_SIZE;
        const rows = eligible
          .slice(offset, offset + BATCH_SIZE)
          .map(({ run_id, record_key, timestampUs }) => ({
            run_id,
            record_key,
            timestamp_us: timestampUs?.toString() ?? null,
          }));
        batches.push({ record_key: batchKey(batch), rows });
      }
      // Reconstruct the stored timestamptz in PostgreSQL. Split epoch
      // microseconds into UTC days and a remainder to preserve precision.
      await db.query(
        `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
         SELECT $1,$2,'record',b.record_key,jsonb_build_object('rows',(
           SELECT jsonb_agg(jsonb_build_object(
             'run_id',r.run_id,'record_key',r.record_key,'created_at',
             CASE WHEN r.timestamp_us IS NULL THEN '-infinity'::timestamptz
               ELSE (timestamp 'epoch' + make_interval(days => (r.timestamp_us / 86400000000)::int)
                 + (r.timestamp_us % 86400000000) * interval '1 microsecond') AT TIME ZONE 'UTC'
             END
           ) ORDER BY r.ordinality)
           FROM ROWS FROM (jsonb_to_recordset(b.rows) AS (
             run_id text,record_key text,timestamp_us bigint
           )) WITH ORDINALITY AS r
         ))
         FROM jsonb_to_recordset($3::jsonb) AS b(record_key text,rows jsonb)`,
        [ownerId, runId, JSON.stringify(batches)],
      );
    }
    const prepareMs = Math.round(performance.now() - startedAt);
    await db.query(
      `INSERT INTO brain_consolidation_records(owner_id,run_id,kind,record_key,payload)
       VALUES ($1,$2,'record',$3,$4::jsonb)`,
      [ownerId, runId, PLAN_KEY, JSON.stringify({ ...plan, prepareMs })],
    );
    return plan;
  });
}

async function scanRetentionRecords(db: PoolClient, ownerId: string) {
  const candidates: Candidate[] = [];
  const analyses: RecordKey[] = [];
  let cursor: SourcePage["cursor"] = null;
  do {
    // Limit raw PK entries before filtering. The latest lookup seeks straight
    // to the first version inside 60 days using the existing cache index.
    const {
      rows: [page],
    }: { rows: SourcePage[] } = await db.query<SourcePage>(
      `WITH page AS MATERIALIZED (
         SELECT run_id,kind,record_key,created_at,created_at <= now() - interval '14 days' AS old
         FROM brain_consolidation_records
         WHERE owner_id=$1 AND ($2::text IS NULL OR (run_id,kind,record_key)>($2,$3,$4))
         ORDER BY run_id,kind,record_key LIMIT $5
       ), classified AS MATERIALIZED (
         SELECT p.run_id,p.record_key,p.created_at,p.old,p.record_key LIKE 'analysis:%' AS analysis,
           CASE WHEN p.old AND p.record_key ~ '^(analysis:|evaluation:|decision:|task-keeper:)'
           THEN coalesce(p.run_id=(
             SELECT r.run_id FROM brain_consolidation_records r
             WHERE r.owner_id=$1 AND r.kind='record' AND r.record_key=p.record_key
               AND r.created_at > now() - interval '60 days'
             ORDER BY r.created_at DESC,r.run_id DESC LIMIT 1
           ),false) ELSE false END AS latest
         FROM page p
         WHERE p.kind='record' AND (p.old OR p.record_key LIKE 'analysis:%')
       )
       SELECT CASE WHEN (SELECT count(*) FROM page) = $5::int THEN (
           SELECT ARRAY[run_id,kind,record_key] FROM page
           ORDER BY run_id DESC,kind DESC,record_key DESC LIMIT 1
         ) END AS cursor,
         coalesce(jsonb_agg(jsonb_build_array(run_id,record_key,
           CASE WHEN isfinite(created_at)
             THEN trunc(extract(epoch FROM created_at)*1000000)::text END
         ) ORDER BY run_id,record_key) FILTER (WHERE old AND NOT latest),'[]'::jsonb) AS candidates,
         coalesce(jsonb_agg(jsonb_build_array(run_id,record_key) ORDER BY run_id,record_key)
           FILTER (WHERE analysis AND (NOT old OR latest)),'[]'::jsonb) AS analyses
       FROM classified`,
      [ownerId, ...(cursor ?? [null, null, null]), PAGE_SIZE],
    );
    for (const [run_id, record_key, timestampUs] of page.candidates) {
      candidates.push({
        run_id,
        record_key,
        timestampUs: timestampUs === null ? null : BigInt(timestampUs),
      });
    }
    for (const [run_id, record_key] of page.analyses) {
      analyses.push({ run_id, record_key });
    }
    cursor = page.cursor;
  } while (cursor);
  return { candidates, analyses };
}

async function readRetentionDependencies(
  db: PoolClient,
  ownerId: string,
  analyses: RecordKey[],
) {
  const keys = new Set<string>();
  for (let offset = 0; offset < analyses.length; offset += PAGE_SIZE) {
    const {
      rows: [result],
    } = await db.query<{ legacy: boolean; keys: string[] }>(
      `WITH judgments AS MATERIALIZED (
         SELECT j->>'evaluationKey' AS key, j ? 'state' OR j ? 'questions' AS legacy
         FROM jsonb_to_recordset($2::jsonb) AS a(run_id text,record_key text)
         CROSS JOIN LATERAL (
           SELECT payload FROM brain_consolidation_records r
           WHERE r.owner_id=$1 AND r.run_id=a.run_id AND r.kind='record'
             AND r.record_key=a.record_key LIMIT 1
         ) r
         CROSS JOIN LATERAL jsonb_array_elements(coalesce(r.payload->'judgments','[]'::jsonb)) j
       ), gate AS MATERIALIZED (
         SELECT EXISTS (SELECT 1 FROM judgments WHERE legacy) AS legacy
       )
       SELECT (SELECT legacy FROM gate) AS legacy,
         (SELECT coalesce(array_agg(DISTINCT key),ARRAY[]::text[]) FROM judgments
          WHERE NOT (SELECT legacy FROM gate) AND key IS NOT NULL) AS keys`,
      [ownerId, JSON.stringify(analyses.slice(offset, offset + PAGE_SIZE))],
    );
    if (result.legacy) return { legacy: true, keys };
    for (const key of result.keys) keys.add(key);
  }
  return { legacy: false, keys };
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
