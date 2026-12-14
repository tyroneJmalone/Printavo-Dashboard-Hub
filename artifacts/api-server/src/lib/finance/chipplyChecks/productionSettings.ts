import { pool } from "@workspace/db";
import { toCents, fromCents } from "./engine";

/**
 * Production settings for Finance → Chipply Checks.
 *
 * The bank and expense accounts are chosen by an approver from the LIVE
 * company's account list and stored by QuickBooks id (plus the name read at
 * that moment). They are never guessed or defaulted. Stored in the existing
 * app_settings table (no schema change).
 *
 * Switches (published Hub only; read at request time):
 *  - Live check writing (vendor/check creates) is switched on/off by an admin in
 *    Settings → QuickBooks, stored in app_settings with who/when history. OFF by default.
 *    CHIPPLY_CHECKS_PRODUCTION_WRITES=false is an emergency override that forces it off;
 *    =true (the older way) still turns it on.
 *  - CHIPPLY_CHECKS_PRODUCTION_MAX_CHECK — per-check ceiling in dollars, default 2500.
 *  - CHIPPLY_CHECKS_PRODUCTION_BATCHES=true — batch submission. OFF by default.
 */
export const PRODUCTION_SETTINGS_KEY = "chipply_checks_production_settings";
export const PRODUCTION_STORE_PREFIX = "chipply_checks_production";
export const WRITES_SWITCH_KEY = "chipply_checks_production_writes_switch";
export const DEFAULT_PRODUCTION_CEILING = "2500.00";

export interface ProductionCheckSettings {
  bankAccountId: string;
  bankAccountName: string;
  expenseAccountId: string;
  expenseAccountName: string;
  setBy: string;
  setAt: string;
}

export interface WritesSwitchState {
  enabled: boolean;
  changedBy: string;
  changedAt: string;
  history: { enabled: boolean; by: string; at: string }[];
}

export interface SettingsStore {
  read(): Promise<ProductionCheckSettings | null>;
  save(s: ProductionCheckSettings): Promise<void>;
  /** Admin on/off switch for live check writing. Absent (e.g. test fakes) means off. */
  readWritesSwitch?(): Promise<WritesSwitchState | null>;
  saveWritesSwitch?(enabled: boolean, by: string, at: string): Promise<WritesSwitchState>;
}

export function createPgSettingsStore(): SettingsStore {
  return {
    async read() {
      const { rows } = await pool.query<{ value: ProductionCheckSettings }>(`SELECT value FROM app_settings WHERE key = $1`, [PRODUCTION_SETTINGS_KEY]);
      return rows[0]?.value ?? null;
    },
    async save(s) {
      await pool.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [PRODUCTION_SETTINGS_KEY, JSON.stringify(s)]);
    },
    async readWritesSwitch() {
      const { rows } = await pool.query<{ value: WritesSwitchState }>(`SELECT value FROM app_settings WHERE key = $1`, [WRITES_SWITCH_KEY]);
      return rows[0]?.value ?? null;
    },
    async saveWritesSwitch(enabled, by, at) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query<{ value: WritesSwitchState }>(`SELECT value FROM app_settings WHERE key = $1 FOR UPDATE`, [WRITES_SWITCH_KEY]);
        const history = [{ enabled, by, at }, ...(rows[0]?.value?.history ?? [])].slice(0, 50);
        const next: WritesSwitchState = { enabled, changedBy: by, changedAt: at, history };
        await client.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [WRITES_SWITCH_KEY, JSON.stringify(next)]);
        await client.query("COMMIT");
        return next;
      } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
    },
  };
}

type Env = Record<string, string | undefined>;

/**
 * The production-writes switch: published Hub only, then the emergency secret override,
 * then the admin switch in Settings → QuickBooks.
 */
export function productionWritesSwitch(env: Env, stored: WritesSwitchState | null = null): { enabled: boolean; reason: string | null; source: "development" | "secret_off" | "secret_on" | "admin" } {
  if (env.REPLIT_DEPLOYMENT !== "1") return { enabled: false, reason: "Live QuickBooks writes run only in the published Hub", source: "development" };
  if (env.CHIPPLY_CHECKS_PRODUCTION_WRITES === "false") return { enabled: false, reason: "Live QuickBooks writes are forced off by the CHIPPLY_CHECKS_PRODUCTION_WRITES=false secret", source: "secret_off" };
  if (env.CHIPPLY_CHECKS_PRODUCTION_WRITES === "true") return { enabled: true, reason: null, source: "secret_on" };
  if (stored?.enabled === true) return { enabled: true, reason: null, source: "admin" };
  return { enabled: false, reason: "Live check writing is switched off (Settings → QuickBooks)", source: "admin" };
}

/** Per-check ceiling; an unreadable or non-positive value falls back to the safe default. */
export function productionCeiling(env: Env): string {
  const raw = (env.CHIPPLY_CHECKS_PRODUCTION_MAX_CHECK ?? "").replace(/[$,\s]/g, "");
  const cents = raw ? toCents(raw) : null;
  return cents !== null && cents > 0 ? fromCents(cents) : DEFAULT_PRODUCTION_CEILING;
}

export const productionBatchesEnabled = (env: Env) => env.CHIPPLY_CHECKS_PRODUCTION_BATCHES === "true";

export interface LiveAccount { id: string; name: string; type: string | null; classification: string | null; active: boolean | null }
const EXPENSE_TYPES = new Set(["Expense", "Other Expense", "Cost of Goods Sold"]);
export const isBankAccount = (a: LiveAccount) => a.active !== false && a.type === "Bank";
export const isExpenseAccount = (a: LiveAccount) => a.active !== false && !!a.type && EXPENSE_TYPES.has(a.type);
