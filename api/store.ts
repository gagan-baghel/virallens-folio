import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";
import pg from "pg";

const connectionString =
  process.env.FOLIO_DATABASE_URL || process.env.POSTGRES_URL;
export const cloud = Boolean(connectionString);
const database = connectionString ? new URL(connectionString) : null;
const hosted = database && /\.supabase\.(?:com|co)$/.test(database.hostname);
if (hosted) {
  for (const parameter of ["sslmode", "sslrootcert", "sslcert", "sslkey"])
    database.searchParams.delete(parameter);
}
const pool = database
  ? new pg.Pool({
      connectionString: database.toString(),
      ...(hosted
        ? {
            ssl: {
              ca: readFileSync(new URL("./supabase-ca.crt", import.meta.url)),
              rejectUnauthorized: true,
            },
          }
        : {}),
      max: 3,
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 12_000,
    })
  : null;
pool?.on("error", () =>
  console.error(JSON.stringify({ event: "postgres.idle_error" })),
);

const local = cloud ? null : (await import("./db.ts")).db;
type Row = Record<string, unknown>;
const context = new AsyncLocalStorage<pg.PoolClient | true>();
let localTail = Promise.resolve();

async function serializeLocal<T>(work: () => T | Promise<T>): Promise<T> {
  if (context.getStore()) return work();
  const previous = localTail;
  let done!: () => void;
  localTail = new Promise<void>((resolve) => {
    done = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    done();
  }
}

function pgStatement(sql: string) {
  let index = 0;
  return sql.replaceAll("?", () => "$" + ++index);
}

function connection() {
  const current = context.getStore();
  return current !== true && current ? current : pool!;
}

export async function all<T = Row>(
  sql: string,
  ...values: SQLInputValue[]
): Promise<T[]> {
  if (pool)
    return (await connection().query(pgStatement(sql), values)).rows as T[];
  return serializeLocal(() => local!.prepare(sql).all(...values) as T[]);
}

export async function one<T = Row>(
  sql: string,
  ...values: SQLInputValue[]
): Promise<T | undefined> {
  return (await all<T>(sql, ...values))[0];
}

export async function execute(
  sql: string,
  ...values: SQLInputValue[]
): Promise<number> {
  if (pool)
    return (await connection().query(pgStatement(sql), values)).rowCount ?? 0;
  return serializeLocal(() =>
    Number(local!.prepare(sql).run(...values).changes),
  );
}

// Both engines serialize writes for a workspace while a version-sensitive change commits.
export async function transaction<T>(
  owner: number,
  work: () => Promise<T>,
): Promise<T> {
  if (!pool)
    return serializeLocal(() =>
      context.run(true, async () => {
        local!.exec("BEGIN IMMEDIATE");
        try {
          const result = await work();
          local!.exec("COMMIT");
          return result;
        } catch (error) {
          local!.exec("ROLLBACK");
          throw error;
        }
      }),
    );

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [owner]);
    const result = await context.run(client, work);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export const idSet = cloud
  ? "SELECT jsonb_array_elements_text(?::jsonb)"
  : "SELECT value FROM json_each(?)";
