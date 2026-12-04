import { pool } from "@workspace/db";
import type { PendingState, SandboxStore, StoredConnection } from "./sandbox";

/**
 * Uses the existing app_settings table (no schema change, nothing for a
 * production migration). Keys are development-scoped; tests pass their own prefix.
 */
export function createPgSandboxStore(prefix = "quickbooks_sandbox_development"): SandboxStore {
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
      const { rows } = await pool.query<{ value: StoredConnection }>(
        `SELECT value FROM app_settings WHERE key = $1`, [connectionKey]);
      return rows[0]?.value ?? null;
    },
    async withConnectionLock(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Serializes renewals/saves across processes even before the row exists.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [connectionKey]);
        const { rows } = await client.query<{ value: StoredConnection }>(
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
