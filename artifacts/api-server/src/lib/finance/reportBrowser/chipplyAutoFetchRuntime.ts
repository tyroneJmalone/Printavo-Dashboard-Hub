import { pool } from "@workspace/db";
import { openGlobalWebSocket } from "./browserbase";
import { createLiveChipplyReportProvider } from "./chipplyReportLive";
import { createChipplyAutoFetch, WATCH_DAYS, type AutoFetchRecord, type AutoFetchStore, type WatchRow } from "./chipplyAutoFetch";
import { parseAccountSummaryText, pdfText, saveAccountSummary } from "../../chipply/accountSummary";
import { parseDataUpload } from "../../chipply/dataUpload";
import { confirmChipplyData, previewChipplyData } from "../../chipply/dataService";
import { easternParts } from "../chipplyChecks/weeklyCycle";
import { readWeeklySettings } from "../chipplyChecks/weeklyCycleRuntime";

/**
 * Postgres + Browserbase wiring for automatic Chipply report downloads.
 * State lives in app_settings (ids, times, sanitized results only — never
 * links, cookies or keys). Development and the published Hub each have their
 * own database, so each keeps its own switch and saved sign-in.
 */
type Env = Record<string, string | undefined>;
const KEY = "chipply_report_autofetch";
const LOCK = 0x4348_4146; // "CHAF": one Chipply download at a time across processes

const pgStore: AutoFetchStore = {
  async load() {
    const { rows } = await pool.query<{ value: AutoFetchRecord }>("SELECT value FROM app_settings WHERE key = $1", [KEY]);
    return rows[0]?.value ?? null;
  },
  async save(r) {
    // Preserve successful fetch times beyond the bounded diagnostic run log.
    const run = r.runs[0];
    if (run?.state === "imported" && run.finishedAt) {
      await pool.query(`INSERT INTO app_settings (key,value) VALUES ($1,jsonb_build_object('at',$2::text))
        ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()
        WHERE (app_settings.value->>'at')::timestamptz < ($2::text)::timestamptz`,
        [`chipply_report_success:${run.storeId}:${run.salesId}`, run.finishedAt]);
    }
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [KEY, JSON.stringify(r)]);
  },
};

async function lock<T>(fn: () => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK]);
    if (!rows[0]?.ok) return null;
    try { return await fn(); } finally { await client.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => undefined); }
  } finally { client.release(); }
}

let singleton: ReturnType<typeof createChipplyAutoFetch> | null = null;
export function chipplyAutoFetch(env: Env = process.env, log?: { info: (o: object, m: string) => void }) {
  if (singleton) return singleton;
  const isDeployment = env.REPLIT_DEPLOYMENT === "1";
  const apiKey = env.BROWSERBASE_API_KEY;
  singleton = createChipplyAutoFetch({
    provider: apiKey ? createLiveChipplyReportProvider({ apiKey, fetch, openSocket: openGlobalWebSocket, isDeployment, allowDeployment: true }) : null,
    store: pgStore,
    async getStore(storeId) {
      const { rows } = await pool.query<{ id: string; event_id: string | null; store_name: string; archived: boolean }>(
        "SELECT id, event_id, store_name, archived FROM chipply_stores WHERE id::text = $1", [storeId]);
      const s = rows[0];
      return s ? { storeId: s.id, salesId: s.event_id, storeName: s.store_name, archived: s.archived } : null;
    },
    async countSalesId(salesId) {
      const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM chipply_stores WHERE event_id = $1 AND archived = false", [salesId]);
      return rows[0]?.n ?? 0;
    },
    parseSummary: async (pdf) => parseAccountSummaryText(await pdfText(pdf)),
    parseData: (file, name) => parseDataUpload(file, name),
    async importData(storeId, parsed, actor, sourceName) {
      const preview = await previewChipplyData(parsed, actor, sourceName, storeId);
      await confirmChipplyData(preview.previewId, actor, true);
    },
    async importSummary(storeId, pdf, sourceName, actor) { await saveAccountSummary(storeId, pdf, sourceName, actor); },
    lock,
    onEvent: (kind) => log?.info({ kind }, "Chipply auto-download event"),
  });
  return singleton;
}

/**
 * Stores due for the weekly download: closed (not in the future) on or after the
 * weekly cycle's include-from date, closed in the last 60 days, and still
 * missing the Data Export or the Account Summary. Oldest close first.
 */
export async function weeklyDueStores(): Promise<string[]> {
  const { includeClosedOnOrAfter } = await readWeeklySettings();
  const { rows } = await pool.query<{ id: string }>(
    `SELECT s.id FROM chipply_stores s
      WHERE s.archived = false AND s.event_id ~ '^[0-9]{5,7}$'
        AND s.closed_at IS NOT NULL AND s.closed_at >= $1::date AND s.closed_at <= current_date
        AND s.closed_at >= current_date - 60
        AND (NOT EXISTS (SELECT 1 FROM chipply_data_current c WHERE c.store_id = s.id)
          OR NOT EXISTS (SELECT 1 FROM chipply_account_summaries a WHERE a.store_id = s.id))
      ORDER BY s.closed_at, s.store_name LIMIT 50`, [includeClosedOnOrAfter]);
  return rows.map(r => r.id);
}

/**
 * Stores watched after their close email: a close email (any outcome tied to a Hub store)
 * delivered in the last WATCH_DAYS days, not archived, with a valid Sales ID.
 */
export async function watchRows(): Promise<WatchRow[]> {
  const { rows } = await pool.query<{ store_id: string; store_name: string; sales_id: string; last_close: Date; data_at: Date | null;
    status_counts: WatchRow["statusCounts"]; summary_at: Date | null }>(
    `SELECT s.id::text AS store_id, s.store_name, s.event_id AS sales_id, max(i.delivered_at) AS last_close,
            (SELECT c.updated_at FROM chipply_data_current c WHERE c.store_id = s.id) AS data_at,
            (SELECT d.payload->'summary'->'lineStatusCounts' FROM chipply_data_current c JOIN chipply_data_snapshots d ON d.id = c.snapshot_id
              WHERE c.store_id = s.id) AS status_counts,
            (SELECT max(a.created_at) FROM chipply_account_summaries a WHERE a.store_id = s.id) AS summary_at
       FROM chipply_stores s JOIN chipply_close_email_imports i ON i.store_id = s.id
      WHERE s.archived = false AND s.event_id ~ '^[0-9]{5,7}$' AND i.delivered_at IS NOT NULL
        AND i.delivered_at > now() - make_interval(days => $1)
      GROUP BY s.id ORDER BY last_close LIMIT 200`, [WATCH_DAYS]);
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return rows.map(r => ({ storeId: r.store_id, storeName: r.store_name, salesId: r.sales_id, lastCloseEmailAt: iso(r.last_close)!,
    dataAt: iso(r.data_at), statusCounts: r.status_counts ?? null, summaryAt: iso(r.summary_at) }));
}

/** Close-email watch runs hourly between 7 AM and 7 PM Eastern; returns the Eastern date or null. */
export function watchSlotDue(now: Date): string | null {
  const p = easternParts(now);
  return p.hour >= 7 && p.hour < 19 ? p.date : null;
}

/** Wednesday 7:00–7:14 AM Eastern: one hour before the 8 AM check cycle. No catch-up if the server was down. */
export function autoFetchSlotDue(now: Date): string | null {
  const p = easternParts(now);
  return p.weekday === "Wed" && p.hour === 7 && p.minute < 15 ? p.date : null;
}

let started = false;
export function startChipplyAutoFetchScheduler(log: { error: (o: object, m: string) => void; info: (o: object, m: string) => void }, env: Env = process.env) {
  if (started || env.REPLIT_DEPLOYMENT !== "1") return;
  started = true;
  let busy = false;
  const tick = async () => {
    const slot = autoFetchSlotDue(new Date());
    if (busy || !slot) return;
    busy = true;
    try {
      const w = await chipplyAutoFetch(env, log).runWeekly(slot, weeklyDueStores);
      log.info({ slot: w.slot, picked: w.picked, imported: w.imported, stopped: w.stopped }, "Chipply weekly report download finished");
    } catch (err) {
      log.error({ kind: err instanceof Error ? err.name : typeof err }, "Chipply weekly report download failed");
    } finally { busy = false; }
  };
  setInterval(() => void tick(), 60_000).unref();
  void tick();

  // Close-email watch: hourly (first check 5 minutes after start), skipped while the weekly run is busy.
  let watching = false;
  const watchTick = async () => {
    const day = watchSlotDue(new Date());
    if (watching || busy || !day) return;
    watching = true;
    try {
      const w = await chipplyAutoFetch(env, log).runWatch(day, watchRows);
      log.info({ day: w.day, watched: w.list.length, startedToday: w.started, skipped: w.skippedReason }, "Chipply close-email download check finished");
    } catch (err) {
      log.error({ kind: err instanceof Error ? err.name : typeof err }, "Chipply close-email download check failed");
    } finally { watching = false; }
  };
  setTimeout(() => void watchTick(), 5 * 60_000).unref();
  setInterval(() => void watchTick(), 60 * 60_000).unref();
}
