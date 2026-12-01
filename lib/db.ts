import { AsyncLocalStorage } from "node:async_hooks";
import { attachDatabasePool } from "@vercel/functions";
import { Pool, type PoolClient, type QueryConfig, types } from "pg";

const globalForPool = globalThis as typeof globalThis & {
  brainPool?: Pool;
  brainDbReads?: AsyncLocalStorage<{ bytes: number }>;
};
globalForPool.brainDbReads ??= new AsyncLocalStorage();
const dbReads = globalForPool.brainDbReads;

export async function measureDbReads<T>(
  report: (bytes: number) => void,
  work: () => Promise<T>,
): Promise<T> {
  const count = { bytes: 0 };
  try {
    return await dbReads.run(count, work);
  } finally {
    report(count.bytes);
  }
}

function measuredQuery<Db extends Pool | PoolClient>(db: Db): Db["query"] {
  const query = db.query.bind(db);
  return ((...args: unknown[]) => {
    const count = dbReads.getStore();
    if (!count) return Reflect.apply(query, db, args);
    const [statement] = args;
    const config =
      typeof statement === "string"
        ? { text: statement }
        : statement &&
            typeof statement === "object" &&
            "text" in statement &&
            !("submit" in statement)
          ? (statement as QueryConfig)
          : undefined;
    if (config) {
      args[0] = {
        ...config,
        types: {
          getTypeParser(oid: number, format: "binary" | "text") {
            const parse = (config.types ?? types).getTypeParser(oid, format);
            return (value: string | Buffer) => {
              // Count column values before decoding JSON, timestamps, etc.
              // NULL values, protocol framing and TLS are outside this metric.
              count.bytes += Buffer.byteLength(value);
              return parse(value);
            };
          },
        },
      };
    }
    return Reflect.apply(query, db, args);
  }) as Db["query"];
}

export function isDatabaseConfigured() {
  return Boolean(process.env.DATABASE_URL);
}

export function getPool(): Pool {
  if (!process.env.DATABASE_URL)
    throw new Error(
      "DATABASE_URL is not configured. Connect a Neon Postgres database before using the brain.",
    );
  if (!globalForPool.brainPool) {
    globalForPool.brainPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 10_000,
    });
    globalForPool.brainPool.query = measuredQuery(globalForPool.brainPool);
    if (process.env.VERCEL) attachDatabasePool(globalForPool.brainPool);
  }
  return globalForPool.brainPool;
}

export async function transaction<T>(
  callback: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  const query = client.query;
  const measuring = dbReads.getStore() !== undefined;
  if (measuring) client.query = measuredQuery(client);
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    if (measuring) client.query = query;
    client.release();
  }
}
