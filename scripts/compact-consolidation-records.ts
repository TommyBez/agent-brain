import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { evaluationCacheKey } from "../lib/maintenance/consolidator/compact-record";
import { recordKeys } from "../lib/maintenance/consolidator/keys";
import type { EvaluationRequest } from "../lib/maintenance/consolidator/types";

type RecordId = {
  owner_id: string;
  run_id: string;
  kind: string;
  record_key: string;
};
type Prefix = "analysis:" | "evaluation:";
type Totals = Record<Prefix, { rows: number; estimatedBytesSaved: number }>;
type Options = {
  execute: boolean;
  batchSize: number;
  owner?: string;
  maxRows?: number;
  onBatch?: (
    progress: { cursor: RecordId; rows: number; estimatedBytesSaved: number },
    totals: Totals,
  ) => void;
};
type BatchStats = {
  prefix: Prefix;
  rows: string;
  estimated_bytes_saved: string;
};

const romeHour = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Rome",
  hour: "2-digit",
  hourCycle: "h23",
});

export function assertExecutionWindow(now: Date) {
  const hour = Number(romeHour.format(now));
  if (hour < 12 || hour >= 17)
    throw new Error("--execute requires 12:00–17:00 Europe/Rome");
}

const analysis = "record_key LIKE 'analysis:%'";
const evaluation = "record_key LIKE 'evaluation:%'";
const deadJudgmentFields = "ARRAY['state','questions','providerMetadata']";
// The SHA-256 placeholder has the same rendered length as a real evaluation
// key, so dry-run can estimate the new payload without fetching requests.
const dryRunKey = recordKeys.evaluation("0".repeat(64));

async function selectBatch(
  client: Client,
  { execute, owner }: Options,
  cursor: RecordId | undefined,
  batchSize: number,
) {
  return client.query<
    RecordId & { requests?: Record<string, EvaluationRequest> }
  >(
    `WITH batch AS MATERIALIZED (
       SELECT owner_id,run_id,kind,record_key${execute ? ",payload" : ""}
       FROM brain_consolidation_records
       WHERE kind='record'
         AND ($1::text IS NULL OR owner_id=$1)
         AND ($2::text IS NULL OR (owner_id,run_id,kind,record_key)>($2,$3,$4,$5))
         AND CASE
           WHEN ${evaluation} THEN jsonb_typeof(payload)='object' AND payload ? 'providerMetadata'
           WHEN ${analysis} AND jsonb_typeof(payload->'judgments')='array' THEN EXISTS (
             SELECT 1 FROM jsonb_array_elements(payload->'judgments') AS j(value)
             WHERE jsonb_typeof(value)='object' AND value ?| ${deadJudgmentFields}
           )
           ELSE false
         END
       ORDER BY owner_id,run_id,kind,record_key
       LIMIT $6 ${execute ? "FOR UPDATE" : ""}
     )
     SELECT owner_id,run_id,kind,record_key
       ${
         execute
           ? `,CASE WHEN ${analysis} THEN coalesce((
         SELECT jsonb_object_agg(j.position,coalesce((
           SELECT jsonb_object_agg(field,value) FROM jsonb_each(j.value) AS request(field,value)
           WHERE field IN ('state','questions')
         ),'{}'::jsonb))
         FROM jsonb_array_elements(payload->'judgments') WITH ORDINALITY AS j(value,position)
         WHERE jsonb_typeof(j.value)='object' AND NOT j.value ? 'evaluationKey'
       ),'{}'::jsonb) ELSE '{}'::jsonb END AS requests`
           : ""
       }
     FROM batch ORDER BY owner_id,run_id,kind,record_key`,
    [
      owner ?? null,
      cursor?.owner_id ?? null,
      cursor?.run_id ?? null,
      cursor?.kind ?? null,
      cursor?.record_key ?? null,
      batchSize,
    ],
  );
}

async function compactBatch(
  client: Client,
  options: Options,
  cursor: RecordId | undefined,
  batchSize: number,
  now: () => Date,
) {
  if (options.execute) assertExecutionWindow(now());
  // Execute locks its selected rows until the update commits. Dry-run gets a
  // stable batch snapshot and PostgreSQL enforces that the transaction is read-only.
  await client.query(
    options.execute
      ? "BEGIN"
      : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  );
  try {
    if (options.execute)
      await client.query(`SET LOCAL lock_timeout='2s';
        SET LOCAL idle_in_transaction_session_timeout='30s';
        SET LOCAL statement_timeout='30s'`);
    const { rows } = await selectBatch(client, options, cursor, batchSize);
    const last = rows.at(-1);
    if (!last) {
      await client.query("COMMIT");
      return null;
    }
    const keys = rows.map(({ requests, ...id }) => ({
      ...id,
      // Reuse the writer's canonical JSON hashing for pre-compaction rows.
      evaluation_keys: Object.fromEntries(
        Object.entries(requests ?? {}).map(([position, request]) => [
          position,
          evaluationCacheKey(request),
        ]),
      ),
    }));
    if (options.execute) assertExecutionWindow(now());
    // Measure both JSONB values as rendered text so TOAST compression and
    // out-of-line storage cannot skew the payload estimate.
    const stats = await client.query<BatchStats>(
      `WITH projected AS MATERIALIZED (
         SELECT owner_id,run_id,kind,record_key,pg_column_size(payload::text) AS old_text_size,
           CASE WHEN ${evaluation} THEN payload - 'providerMetadata'
             ELSE jsonb_set(payload,'{judgments}',(
               SELECT jsonb_agg(
                 CASE WHEN jsonb_typeof(j.value)='object' THEN
                   (j.value - ${deadJudgmentFields}) ||
                   CASE WHEN b.evaluation_keys ? j.position::text THEN
                     jsonb_build_object('evaluationKey',b.evaluation_keys->j.position::text)
                   WHEN $2::text IS NOT NULL AND NOT j.value ? 'evaluationKey' THEN
                     jsonb_build_object('evaluationKey',$2::text)
                   ELSE '{}'::jsonb END
                 ELSE j.value END ORDER BY j.position
               )
               FROM jsonb_array_elements(payload->'judgments') WITH ORDINALITY AS j(value,position)
             ))
           END AS payload
         FROM jsonb_to_recordset($1::jsonb) AS b(
           owner_id text,run_id text,kind text,record_key text,evaluation_keys jsonb
         )
         JOIN brain_consolidation_records USING (owner_id,run_id,kind,record_key)
       ), changed AS (
         ${
           options.execute
             ? `UPDATE brain_consolidation_records AS r SET payload=p.payload
                FROM projected p
                WHERE (r.owner_id,r.run_id,r.kind,r.record_key)=(p.owner_id,p.run_id,p.kind,p.record_key)
                  AND r.payload IS DISTINCT FROM p.payload
                RETURNING p.record_key,p.old_text_size,p.payload`
             : "SELECT record_key,old_text_size,payload FROM projected"
         }
       )
       SELECT left(record_key,strpos(record_key,':')) AS prefix,count(*) AS rows,
         sum(old_text_size - pg_column_size(payload::text)) AS estimated_bytes_saved
       FROM changed GROUP BY 1`,
      [JSON.stringify(keys), options.execute ? null : dryRunKey],
    );
    await client.query("COMMIT");
    const { requests: _requests, ...nextCursor } = last;
    return { cursor: nextCursor, stats: stats.rows };
  } catch (error) {
    // A disconnected session rolls back server-side.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

function emptyTotals(): Totals {
  return {
    "analysis:": { rows: 0, estimatedBytesSaved: 0 },
    "evaluation:": { rows: 0, estimatedBytesSaved: 0 },
  };
}

export async function compactConsolidationRecords(
  client: Client,
  options: Options,
  now: () => Date = () => new Date(),
) {
  if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1)
    throw new Error("--batch-size must be a positive integer");
  if (
    options.maxRows !== undefined &&
    (!Number.isSafeInteger(options.maxRows) || options.maxRows < 1)
  )
    throw new Error("--max-rows must be a positive integer");
  const maxRows = options.maxRows ?? Infinity;
  const totals = emptyTotals();
  let cursor: RecordId | undefined;
  let processed = 0;
  while (processed < maxRows) {
    const batchSize = Math.min(options.batchSize, maxRows - processed);
    const batch = await compactBatch(client, options, cursor, batchSize, now);
    if (!batch) break;
    let batchRows = 0;
    let batchBytes = 0;
    for (const { prefix, rows, estimated_bytes_saved } of batch.stats) {
      const count = Number(rows);
      const bytes = Number(estimated_bytes_saved);
      totals[prefix].rows += count;
      totals[prefix].estimatedBytesSaved += bytes;
      batchRows += count;
      batchBytes += bytes;
    }
    cursor = batch.cursor;
    processed += batchRows;
    options.onBatch?.(
      { cursor, rows: batchRows, estimatedBytesSaved: batchBytes },
      totals,
    );
  }
  return totals;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      execute: { type: "boolean" },
      owner: { type: "string" },
      "batch-size": { type: "string", default: "500" },
      "max-rows": { type: "string" },
    },
  });
  const execute = values.execute ?? false;
  if (execute && values["dry-run"])
    throw new Error("Choose either --dry-run or --execute");
  const connectionString = process.env.BRAIN_COMPACTION_DATABASE_URL;
  if (!connectionString)
    throw new Error("BRAIN_COMPACTION_DATABASE_URL is required");
  let client: Client;
  try {
    const url = new URL(connectionString);
    if (!/^postgres(?:ql)?:$/.test(url.protocol) || !url.hostname)
      throw new Error("Expected a PostgreSQL URL with a host");
    client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  } catch {
    throw new Error("Invalid BRAIN_COMPACTION_DATABASE_URL");
  }
  console.log(
    `Target host: ${client.host} (${execute ? "execute" : "dry-run"})`,
  );
  client.on("error", (error) => {
    console.error(`Database connection lost: ${error.message}`);
    process.exitCode = 1;
  });
  let totals = emptyTotals();
  try {
    if (execute) assertExecutionWindow(new Date());
    await client.connect();
    await compactConsolidationRecords(client, {
      execute,
      batchSize: Number(values["batch-size"]),
      owner: values.owner,
      maxRows:
        values["max-rows"] === undefined
          ? undefined
          : Number(values["max-rows"]),
      onBatch: ({ cursor, rows, estimatedBytesSaved }, committed) => {
        totals = committed;
        console.log(
          `Batch: ${rows} rows, ${estimatedBytesSaved} estimated bytes saved, cursor ${JSON.stringify(cursor)}`,
        );
      },
    });
  } finally {
    console.log(execute ? "Committed totals" : "Dry-run totals");
    for (const [prefix, { rows, estimatedBytesSaved }] of Object.entries(
      totals,
    ))
      console.log(
        `${prefix} ${rows} rows, ${estimatedBytesSaved} estimated bytes saved`,
      );
    await client.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Compaction failed");
    process.exitCode = 1;
  });
}
