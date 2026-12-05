import { pool } from "@workspace/db";
import type { PendingState, SandboxStore, StoredConnection } from "./sandbox";

/** Same persistence contract for any OAuth connection kind; the key prefix keeps connections apart. */
export interface ConnectionStore<C> {
  putState(state: PendingState): Promise<void>;
  takeState(): Promise<PendingState | null>;
  read(): Promise<C | null>;
  withConnectionLock<T>(fn: (current: C | null, tx: { save(next: C): Promise<void>; remove(): Promise<void> }) => Promise<T>): Promise<T>;
}

/**
 * Uses the existing app_settings table (no schema change, nothing for a
 * production migration). Keys are development-scoped; tests pass their own prefix.
 */
export function createPgSandboxStore(prefix = "quickbooks_sandbox_development"): SandboxStore {
  return createPgConnectionStore<StoredConnection>(prefix);
}

export function createPgConnectionStore<C>(prefix: string): ConnectionStore<C> {
  const connectionKey = `${prefix}_connection`;
  const stateKey = `${prefix}_oauth_state`;
  return {
    async putState(state: PendingState) {
      // One pending authorization at a time; a new launch invalidates the previous one.
      await pool.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [stateKey, JSON.stringify(state)]);
    },
    async takeState() {
      const { rows } = await pool.query<{ value: PendingState }>(
        `DELETE FROM app_settings WHERE key = $1 RETURNING value`, [stateKey]);
      return rows[0]?.value ?? null;
    },
    async read() {
      const { rows } = await pool.query<{ value: C }>(
        `SELECT value FROM app_settings WHERE key = $1`, [connectionKey]);
      return rows[0]?.value ?? null;
    },
    async withConnectionLock(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Serializes renewals/saves across processes even before the row exists.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [connectionKey]);
        const { rows } = await client.query<{ value: C }>(
          `SELECT value FROM app_settings WHERE key = $1 FOR UPDATE`, [connectionKey]);
        const result = await fn(rows[0]?.value ?? null, {
          async save(next) {
            await client.query(
              `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
              [connectionKey, JSON.stringify(next)]);
          },
          async remove() { await client.query(`DELETE FROM app_settings WHERE key = $1`, [connectionKey]); },
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally { client.release(); }
    },
  };
}

/**
 * Newest-first list of Intuit failure IDs (intuit_tid) in app_settings, capped in SQL so concurrent
 * writers cannot grow it. Holds only time, step, HTTP status and the ID.
 */
export function createPgIntuitTidLog<E>(key: string, limit: number) {
  return {
    async record(entry: E) {
      await pool.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, jsonb_build_array($2::jsonb), now())
         ON CONFLICT (key) DO UPDATE SET updated_at = now(), value = (
           SELECT COALESCE(jsonb_agg(e ORDER BY i), '[]'::jsonb) FROM (
             SELECT e, i FROM jsonb_array_elements(jsonb_build_array($2::jsonb) || app_settings.value) WITH ORDINALITY AS t(e, i)
             ORDER BY i LIMIT $3) x)`,
        [key, JSON.stringify(entry), limit]);
    },
    async recent(): Promise<E[]> {
      const { rows } = await pool.query<{ value: E[] }>(`SELECT value FROM app_settings WHERE key = $1`, [key]);
      return Array.isArray(rows[0]?.value) ? rows[0].value : [];
    },
  };
}
