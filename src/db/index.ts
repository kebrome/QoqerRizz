import { Pool, neon } from "@neondatabase/serverless";
import { drizzle as drizzleHttp } from "drizzle-orm/neon-http";
import { drizzle as drizzleServerless } from "drizzle-orm/neon-serverless";
import * as schema from "./schema.js";

/**
 * Creates a stateless HTTP Drizzle client for fast single-statement reads/writes.
 * Note: HTTP mode does not support interactive multi-statement transactions.
 */
export function createHttpDb(databaseUrl: string) {
  const sql = neon(databaseUrl);
  return drizzleHttp(sql, { schema });
}

/**
 * Creates a WebSocket Pool-backed Drizzle client for interactive transactions
 * (e.g., transactional outbox ingestion).
 * Prefer `withTransaction()` to guarantee `pool.end()` cleanup in Cloudflare Workers.
 */
export function createTransactionalDb(databaseUrl: string) {
  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzleServerless(pool, { schema });
  return { db, pool };
}

export type HttpDb = ReturnType<typeof createHttpDb>;
export type TransactionalDb = ReturnType<typeof createTransactionalDb>["db"];
export type TransactionHandle = Parameters<
  Parameters<TransactionalDb["transaction"]>[0]
>[0];

/**
 * Opens a per-request Neon WebSocket Pool, runs an interactive PostgreSQL transaction,
 * and guarantees `pool.end()` is awaited in `finally` even on rollback or error.
 */
export async function withTransaction<T>(
  databaseUrl: string,
  fn: (tx: TransactionHandle) => Promise<T>
): Promise<T> {
  const { db, pool } = createTransactionalDb(databaseUrl);
  try {
    return await db.transaction(fn);
  } finally {
    await pool.end();
  }
}
