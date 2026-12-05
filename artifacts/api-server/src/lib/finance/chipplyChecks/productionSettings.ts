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
 *  - CHIPPLY_CHECKS_PRODUCTION_WRITES=true — allows vendor/check creates. OFF by default.
 *  - CHIPPLY_CHECKS_PRODUCTION_MAX_CHECK — per-check ceiling in dollars, default 2500.
 *  - CHIPPLY_CHECKS_PRODUCTION_BATCHES=true — batch submission. OFF by default.
 */
export const PRODUCTION_SETTINGS_KEY = "chipply_checks_production_settings";
export const PRODUCTION_STORE_PREFIX = "chipply_checks_production";
export const DEFAULT_PRODUCTION_CEILING = "2500.00";

export interface ProductionCheckSettings {
  bankAccountId: string;
  bankAccountName: string;
  expenseAccountId: string;
  expenseAccountName: string;
  setBy: string;
  setAt: string;
}

export interface SettingsStore {
  read(): Promise<ProductionCheckSettings | null>;
  save(s: ProductionCheckSettings): Promise<void>;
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
  };
}

type Env = Record<string, string | undefined>;

/** The production-writes switch: published Hub AND its own flag. Reason names settings only. */
export function productionWritesSwitch(env: Env): { enabled: boolean; reason: string | null } {
  if (env.REPLIT_DEPLOYMENT !== "1") return { enabled: false, reason: "Live QuickBooks writes run only in the published Hub" };
  if (env.CHIPPLY_CHECKS_PRODUCTION_WRITES !== "true") return { enabled: false, reason: "Live QuickBooks writes are switched off (CHIPPLY_CHECKS_PRODUCTION_WRITES is not true)" };
  return { enabled: true, reason: null };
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
