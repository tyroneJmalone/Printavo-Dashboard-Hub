import { pool } from "@workspace/db";
import type { SmokeResult } from "./browserbase";
import type { SignInRecord, SignInStore } from "./chipplySignIn";
import type { PilotRecord, PilotStore } from "./chipplyReportPilot";

/**
 * Development-only record of the last smoke test in the existing app_settings
 * table (no schema change). Holds only the sanitized result — never the key,
 * connect URL, signing key or live-view links.
 */
const KEY = "finance_report_browser_development_smoke_last";
const LOCK = 0x5242_4253; // "RBBS": one smoke test at a time across processes

export async function readLastSmoke(): Promise<SmokeResult | null> {
  const { rows } = await pool.query<{ value: SmokeResult }>("SELECT value FROM app_settings WHERE key = $1", [KEY]);
  return rows[0]?.value ?? null;
}

export async function saveLastSmoke(result: SmokeResult): Promise<void> {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [KEY, JSON.stringify(result)]);
}

/** Open Chipply sign-in (ids and times only — never links or keys). */
const SIGNIN_KEY = "finance_report_browser_development_chipply_signin";
export const pgSignInStore: SignInStore = {
  async load() {
    const { rows } = await pool.query<{ value: SignInRecord }>("SELECT value FROM app_settings WHERE key = $1", [SIGNIN_KEY]);
    return rows[0]?.value ?? null;
  },
  async save(r) {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SIGNIN_KEY, JSON.stringify(r)]);
  },
  async clear() { await pool.query("DELETE FROM app_settings WHERE key = $1", [SIGNIN_KEY]); },
};

/** Saved-session report test state (ids, times, consent and sanitized results — never links, cookies or keys). */
const PILOT_KEY = "finance_report_browser_development_chipply_report_pilot";
export const pgPilotStore: PilotStore = {
  async load() {
    const { rows } = await pool.query<{ value: PilotRecord }>("SELECT value FROM app_settings WHERE key = $1", [PILOT_KEY]);
    return rows[0]?.value ?? null;
  },
  async save(r) {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [PILOT_KEY, JSON.stringify(r)]);
  },
};

/**
 * Real Hub Chipply stores that staff already linked to a Sales ID (5–7 digit
 * event id). Read-only; only id, Sales ID and name are returned.
 */
export async function liveChipplyStores(): Promise<Array<{ storeId: string; salesId: string; storeName: string }>> {
  const { rows } = await pool.query<{ id: string; event_id: string; store_name: string }>(
    `SELECT id, event_id, store_name FROM chipply_stores
      WHERE archived = false AND event_id ~ '^[0-9]{5,7}$'
      ORDER BY closed_at DESC NULLS LAST, store_name LIMIT 300`);
  return rows.map(r => ({ storeId: r.id, salesId: r.event_id, storeName: r.store_name }));
}

/** Runs fn only if no other smoke test holds the lock; returns null when busy. */
export async function withSmokeLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK]);
    if (!rows[0]?.ok) return null;
    try { return await fn(); } finally { await client.query("SELECT pg_advisory_unlock($1)", [LOCK]); }
  } finally { client.release(); }
}
