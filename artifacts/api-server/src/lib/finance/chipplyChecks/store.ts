import { pool } from "@workspace/db";
import type { ChecksStore, Intent, Review } from "./types";
import type { BatchConfirmation, CheckBatch } from "./batch";

/**
 * Development-only persistence in the existing app_settings table (no schema
 * change, so nothing can reach a production migration). Every key carries the
 * development prefix.
 */
export function createPgChecksStore(prefix = "chipply_checks_development"): ChecksStore {
  const reviewKey = (storeId: string) => `${prefix}_review:${storeId}`;
  const intentKey = (id: string) => `${prefix}_intent:${id}`;
  const batchKey = (id: string) => `${prefix}_batch:${id}`;
  const confirmKey = (id: string) => `${prefix}_batchconfirm:${id}`;
  const upsert = (key: string, value: unknown) => pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  return {
    async getReview(storeId) {
      const { rows } = await pool.query<{ value: Review }>(`SELECT value FROM app_settings WHERE key = $1`, [reviewKey(storeId)]);
      return rows[0]?.value ?? null;
    },
    async listReviews() {
      const { rows } = await pool.query<{ value: Review }>(
        `SELECT value FROM app_settings WHERE key LIKE $1 ORDER BY key`, [`${prefix}_review:%`]);
      return rows.map(r => r.value);
    },
    async saveReview(review) { await upsert(reviewKey(review.storeId), review); },
    async claimIntent(intent) {
      // Durable idempotency: the first claim wins; every later attempt reads the existing record.
      const inserted = await pool.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO NOTHING RETURNING key`, [intentKey(intent.id), JSON.stringify(intent)]);
      if (inserted.rowCount) return { claimed: true, intent };
      const existing = await this.getIntent(intent.id);
      return { claimed: false, intent: existing ?? intent };
    },
    async saveIntent(intent) { await upsert(intentKey(intent.id), intent); },
    async getIntent(id) {
      const { rows } = await pool.query<{ value: Intent }>(`SELECT value FROM app_settings WHERE key = $1`, [intentKey(id)]);
      return rows[0]?.value ?? null;
    },
    async listIntentsForStore(storeId) {
      const { rows } = await pool.query<{ value: Intent }>(
        `SELECT value FROM app_settings WHERE starts_with(key, $1) OR starts_with(key, $2)`,
        [intentKey(`vendor:${storeId}:`), intentKey(`check:${storeId}:`)]);
      return rows.map(r => r.value).filter(i => i.storeId === storeId);
    },
    async claimBatch(batch) {
      const inserted = await pool.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO NOTHING RETURNING key`, [batchKey(batch.id), JSON.stringify(batch)]);
      if (inserted.rowCount) return { claimed: true, batch };
      return { claimed: false, batch: (await this.getBatch(batch.id)) ?? batch };
    },
    async saveBatch(batch) { await upsert(batchKey(batch.id), batch); },
    async getBatch(id) {
      const { rows } = await pool.query<{ value: CheckBatch }>(`SELECT value FROM app_settings WHERE key = $1`, [batchKey(id)]);
      return rows[0]?.value ?? null;
    },
    async listBatches() {
      const { rows } = await pool.query<{ value: CheckBatch }>(
        `SELECT value FROM app_settings WHERE key LIKE $1 ORDER BY updated_at DESC LIMIT 50`, [`${prefix}_batch:%`]);
      return rows.map(r => r.value);
    },
    async saveBatchConfirmation(c) { await upsert(confirmKey(c.id), c); },
    async takeBatchConfirmation(id) {
      // DELETE … RETURNING: only one request can ever take a given confirmation.
      const { rows } = await pool.query<{ value: BatchConfirmation }>(`DELETE FROM app_settings WHERE key = $1 RETURNING value`, [confirmKey(id)]);
      return rows[0]?.value ?? null;
    },
    async withStoreLock(storeId, fn) {
      // Session-level advisory lock on a dedicated connection, held across provider calls.
      const client = await pool.connect();
      const lockKey = `${prefix}_lock:${storeId}`;
      try {
        await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [lockKey]);
        try { return await fn(); }
        finally { await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [lockKey]).catch(() => undefined); }
      } finally { client.release(); }
    },
  };
}
