import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { evaluationCacheKey } from "../lib/maintenance/consolidator/compact-record";
import type { EvaluationRequest } from "../lib/maintenance/consolidator/types";

type Options = { execute: boolean; batchSize: number; owner?: string };
type RecordId = {
  owner_id: string;
  run_id: string;
  kind: string;
  record_key: string;
};
type Prefix = "analysis:" | "evaluation:";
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

async function selectBatch(
  client: Client,
  options: Options,
  cursor: RecordId | undefined,
) {
  return client.query<
    RecordId & { requests: Record<string, EvaluationRequest> }
  >(
    `WITH batch AS MATERIALIZED (
       SELECT owner_id,run_id,kind,record_key,payload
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
       LIMIT $6 ${options.execute ? "FOR UPDATE" : ""}
     )
     SELECT owner_id,run_id,kind,record_key,
       CASE WHEN ${analysis} THEN coalesce((
         SELECT jsonb_object_agg(j.position,coalesce((
           SELECT jsonb_object_agg(field,value) FROM jsonb_each(j.value) AS request(field,value)
           WHERE field IN ('state','questions')
         ),'{}'::jsonb))
         FROM jsonb_array_elements(payload->'judgments') WITH ORDINALITY AS j(value,position)
         WHERE jsonb_typeof(j.value)='object' AND NOT j.value ? 'evaluationKey'
       ),'{}'::jsonb) ELSE '{}'::jsonb END AS requests
     FROM batch ORDER BY owner_id,run_id,kind,record_key`,
    [
      options.owner ?? null,
      cursor?.owner_id ?? null,
      cursor?.run_id ?? null,
      cursor?.kind ?? null,
      cursor?.record_key ?? null,
      options.batchSize,
    ],
  );
}

async function compactBatch(
  client: Client,
  options: Options,
  cursor: RecordId | undefined,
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
    if (options.execute) await client.query("SET LOCAL lock_timeout='2s'");
    const { rows } = await selectBatch(client, options, cursor);
    const last = rows.at(-1);
    if (!last) {
      await client.query("COMMIT");
      return null;
    }
    const keys = rows.map(({ requests, ...id }) => ({
      ...id,
      // Reuse the writer's canonical JSON hashing for pre-compaction rows.
      evaluation_keys: Object.fromEntries(
        Object.entries(requests).map(([position, request]) => [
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
      [JSON.stringify(keys)],
    );
    await client.query("COMMIT");
    return { cursor: last, stats: stats.rows };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function compactConsolidationRecords(
  client: Client,
  options: Options,
  now: () => Date = () => new Date(),
) {
  if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1)
    throw new Error("--batch-size must be a positive integer");
  const totals = {
    "analysis:": { rows: 0, estimatedBytesSaved: 0 },
    "evaluation:": { rows: 0, estimatedBytesSaved: 0 },
  };
  let cursor: RecordId | undefined;
  for (;;) {
    const batch = await compactBatch(client, options, cursor, now);
    if (!batch) return totals;
    for (const { prefix, rows, estimated_bytes_saved } of batch.stats) {
      totals[prefix].rows += Number(rows);
      totals[prefix].estimatedBytesSaved += Number(estimated_bytes_saved);
    }
    cursor = batch.cursor;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      execute: { type: "boolean" },
      owner: { type: "string" },
      "batch-size": { type: "string", default: "500" },
    },
  });
  const execute = values.execute ?? false;
  if (execute && values["dry-run"])
    throw new Error("Choose either --dry-run or --execute");
  if (execute) assertExecutionWindow(new Date());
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
  try {
    await client.connect();
    const totals = await compactConsolidationRecords(client, {
      execute,
      batchSize: Number(values["batch-size"]),
      owner: values.owner,
    });
    for (const [prefix, { rows, estimatedBytesSaved }] of Object.entries(
      totals,
    ))
      console.log(
        `${prefix} ${rows} rows, ${estimatedBytesSaved} estimated bytes saved`,
      );
  } finally {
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
