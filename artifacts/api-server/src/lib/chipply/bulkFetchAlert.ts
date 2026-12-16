import type { pool } from "@workspace/db";
import type { AlertPayload } from "../printQueue/autoPrint/alertEvents";
import { sources, type Job } from "./bulkFetch";

export const bulkFetchKey = `chipply_bulk_fetch_${process.env.REPLIT_DEPLOYMENT === "1" ? "production" : "development"}`;

// Only aggregate states may cross into the inbox. Step details and even store
// names can contain sensitive information.
export function queueAlert(job: Job): AlertPayload | null {
  if (job.active) return null;
  let paused = 0, blocked = 0;
  for (const item of job.items) {
    for (const source of sources) {
      const state = item[source]?.state;
      if (state === "paused") paused++;
      if (state === "blocked") blocked++;
    }
  }
  if (!paused && !blocked) return null;
  return {
    title: "Chipply store queue needs attention",
    reason: `Queue steps: ${paused} paused, ${blocked} blocked. Review and retry in Chipply Stores.`,
    documentType: "Bulk fetch",
    visualId: null,
    poNumber: null,
    occurredAt: new Date().toISOString(),
    retryState: "needs_review",
    nextAttemptAt: null,
    href: "/chipply",
  };
}

// Commit completion and delivery in one statement. If insertion fails the
// last active checkpoint remains recoverable, without replaying finished work.
export async function saveQueue(client: Pick<typeof pool, "query">, job: Job) {
  const save = `INSERT INTO app_settings(key,value) VALUES ($1,$2::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
  const payload = queueAlert(job);
  const params = [bulkFetchKey, JSON.stringify(job)];
  if (!payload) {
    await client.query(save, params);
    return;
  }
  await client.query(`WITH saved AS (${save} RETURNING key, value)
    INSERT INTO pq_admin_alerts(event_key,kind,payload)
    SELECT key || ':' || (value->>'id'), 'chipply_queue', $3::jsonb FROM saved
    ON CONFLICT(event_key) DO NOTHING`, [...params, JSON.stringify(payload)]);
}
