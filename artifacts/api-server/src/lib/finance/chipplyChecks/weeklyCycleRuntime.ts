import { ReplitConnectors } from "@replit/connectors-sdk";
import { pool } from "@workspace/db";
import { createHubChipplySource } from "./hubSource";
import { createPgChecksStore } from "./store";
import { createChecksService, type ProviderAccess } from "./service";
import { createPgSettingsStore, productionCeiling, PRODUCTION_STORE_PREFIX } from "./productionSettings";
import {
  CycleError, DEFAULT_INCLUDE_FROM, MailRejectedError, WEEKLY_SCHEDULE, deliverCycleEmail, easternDay, nextScheduledDay,
  previewCycle, runCycle, weeklyLink, weeklySlotDue,
  type CycleDeps, type CycleMailer, type CycleRecord, type CycleStoreRow, type EmailLedger, type LatestEmail,
} from "./weeklyCycle";

/**
 * Postgres + Resend wiring for the weekly Chipply checks cycle.
 *
 * Switches (read at call time):
 *  - The schedule runs only in the published Hub (REPLIT_DEPLOYMENT=1).
 *  - CHIPPLY_CHECKS_WEEKLY_EMAIL=true — real delivery of the summary email,
 *    published Hub only. Otherwise the message is stored as a preview.
 */
type Env = Record<string, string | undefined>;
export const WEEKLY_SETTINGS_KEY = "chipply_checks_weekly_settings";
const isPublished = (env: Env) => env.REPLIT_DEPLOYMENT === "1";

export function weeklyEmailSwitch(env: Env): { live: boolean; reason: string | null } {
  if (!isPublished(env)) return { live: false, reason: "Development stores the email as a preview; it is never sent." };
  if (env.CHIPPLY_CHECKS_WEEKLY_EMAIL !== "true") return { live: false, reason: "Email delivery is switched off (CHIPPLY_CHECKS_WEEKLY_EMAIL is not true); the message is stored as a preview." };
  return { live: true, reason: null };
}

export async function readWeeklySettings(): Promise<{ includeClosedOnOrAfter: string; setBy: string | null; setAt: string | null }> {
  const { rows } = await pool.query<{ value: { includeClosedOnOrAfter?: string; setBy?: string; setAt?: string } }>(
    `SELECT value FROM app_settings WHERE key = $1`, [WEEKLY_SETTINGS_KEY]);
  const v = rows[0]?.value;
  const d = v?.includeClosedOnOrAfter && /^\d{4}-\d{2}-\d{2}$/.test(v.includeClosedOnOrAfter) ? v.includeClosedOnOrAfter : DEFAULT_INCLUDE_FROM;
  return { includeClosedOnOrAfter: d, setBy: v?.setBy ?? null, setAt: v?.setAt ?? null };
}

export async function saveWeeklySettings(input: Record<string, unknown>, by: string) {
  const d = typeof input.includeClosedOnOrAfter === "string" ? input.includeClosedOnOrAfter : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T12:00:00Z`))) {
    throw new CycleError(400, "bad_date", "Choose a valid date (YYYY-MM-DD).");
  }
  const value = { includeClosedOnOrAfter: d, setBy: by, setAt: new Date().toISOString() };
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [WEEKLY_SETTINGS_KEY, JSON.stringify(value)]);
  return value;
}

/** Reads only: the same draft rules as Chipply Checks, on real Hub stores, with no QuickBooks provider. */
async function cycleChecksService(env: Env) {
  const prod = isPublished(env);
  const store = prod ? createPgChecksStore(PRODUCTION_STORE_PREFIX) : createPgChecksStore();
  const settings = prod ? await createPgSettingsStore().read() : null;
  const access: ProviderAccess = {
    writesEnabled: false, writesDisabledReason: "The weekly cycle never writes",
    sandbox: { enabled: false, connected: false, reauthorizationRequired: false, disabledReasons: [] },
    async provider() { return null; },
  };
  return createChecksService({
    environment: prod ? "production" : "sandbox",
    source: createHubChipplySource({
      accounts: () => ({ bankAccountName: settings?.bankAccountName ?? "", expenseAccountName: settings?.expenseAccountName ?? "" }),
      reviews: () => store.listReviews(),
    }),
    store, access,
    policy: { amountCeiling: productionCeiling(env) },
  });
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : String(v).slice(0, 10));

function rowToRecord(r: Record<string, unknown>): CycleRecord {
  return {
    cycleDate: day(r.cycle_date)!, trigger: r.trigger as CycleRecord["trigger"], runBy: (r.run_by as string) ?? null,
    state: r.state as CycleRecord["state"], startedAt: iso(r.started_at)!, completedAt: iso(r.completed_at),
    result: (r.result as CycleRecord["result"]) ?? null, email: (r.email as EmailLedger) ?? null,
  };
}

function resendMailer(): CycleMailer {
  return {
    mode: "live",
    async send(email, key) {
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Send timed out; acceptance unknown")), 20_000).unref());
      const response = await Promise.race([new ReplitConnectors().proxy("resend", "/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ from: `Mint Printworks Hub <${process.env.FROM_EMAIL ?? "noreply@mintprintworks.com"}>`, to: email.to, subject: email.subject, text: email.text }),
      }), timeout]);
      // 4xx other than 409/429 is a definite refusal; anything else is unclear.
      if (response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 429) {
        throw new MailRejectedError(`Email provider refused the message (${response.status})`);
      }
      if (!response.ok) throw new Error(`Email provider returned ${response.status}`);
      const body = await response.json() as { id?: string };
      if (!body.id) throw new Error("Email provider did not confirm acceptance");
      return { id: body.id };
    },
  };
}

export function pgCycleDeps(env: Env = process.env): CycleDeps {
  const live = weeklyEmailSwitch(env).live;
  return {
    async candidates() { return (await cycleChecksService(env)).cycleCandidates(); },
    async includeFrom() { return (await readWeeklySettings()).includeClosedOnOrAfter; },
    async latestEmails(storeIds) {
      const out = new Map<string, LatestEmail>();
      const ids = storeIds.filter(id => /^[0-9a-f-]{36}$/i.test(id));
      if (!ids.length) return out;
      const { rows } = await pool.query<{ store_id: string; message_id: string; delivered_at: Date | null }>(
        `SELECT DISTINCT s.id AS store_id, i.message_id, i.delivered_at
           FROM chipply_stores s
           JOIN chipply_close_email_imports i
             ON i.store_id = s.id OR (s.event_id IS NOT NULL AND i.sales_id = s.event_id)
          WHERE s.id = ANY($1::uuid[])
            AND i.outcome IN ('created','updated_from_newer_email','already_in_hub')`, [ids]);
      for (const r of rows) {
        const cur = out.get(r.store_id);
        const at = r.delivered_at ? r.delivered_at.toISOString() : null;
        const newer = !cur || (at ?? "") > (cur.deliveredAt ?? "") || ((at ?? "") === (cur.deliveredAt ?? "") && r.message_id > cur.messageId);
        out.set(r.store_id, newer ? { messageId: r.message_id, deliveredAt: at, count: (cur?.count ?? 0) + 1 } : { ...cur!, count: cur!.count + 1 });
      }
      return out;
    },
    async claimCycle(cycleDate, trigger, by, allowRetryFailed) {
      const ins = await pool.query(
        `INSERT INTO chipply_check_cycles (cycle_date, trigger, run_by, state) VALUES ($1, $2, $3, 'running')
         ON CONFLICT (cycle_date) DO NOTHING RETURNING cycle_date`, [cycleDate, trigger, by]);
      if (ins.rowCount) return true;
      if (!allowRetryFailed) return false;
      const upd = await pool.query(
        `UPDATE chipply_check_cycles SET state='running', trigger=$2, run_by=$3, started_at=now(), completed_at=NULL, result=NULL, email=NULL
          WHERE cycle_date=$1 AND state='failed' RETURNING cycle_date`, [cycleDate, trigger, by]);
      return !!upd.rowCount;
    },
    async getCycle(cycleDate) {
      const { rows } = await pool.query(`SELECT * FROM chipply_check_cycles WHERE cycle_date = $1`, [cycleDate]);
      return rows[0] ? rowToRecord(rows[0]) : null;
    },
    async loadStates(storeIds) {
      const ids = storeIds.filter(id => /^[0-9a-f-]{36}$/i.test(id));
      const out = new Map<string, CycleStoreRow>();
      if (!ids.length) return out;
      const { rows } = await pool.query(`SELECT * FROM chipply_check_cycle_stores WHERE store_id = ANY($1::uuid[])`, [ids]);
      for (const r of rows) {
        out.set(r.store_id, {
          storeId: r.store_id, state: r.state, intakeCycle: day(r.intake_cycle), fingerprint: r.fingerprint, snapshot: r.snapshot,
          holdReasons: r.hold_reasons ?? [], lastCycle: day(r.last_cycle), finalizedCycle: day(r.finalized_cycle),
          restarts: r.restarts ?? 0, history: r.history ?? [],
        });
      }
      return out;
    },
    async complete(cycleDate, rows, result) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const r of rows) {
          await client.query(
            `INSERT INTO chipply_check_cycle_stores (store_id, state, intake_cycle, fingerprint, snapshot, hold_reasons, last_cycle, finalized_cycle, restarts, history, updated_at)
             VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10::jsonb, now())
             ON CONFLICT (store_id) DO UPDATE SET state=EXCLUDED.state, intake_cycle=EXCLUDED.intake_cycle, fingerprint=EXCLUDED.fingerprint,
               snapshot=EXCLUDED.snapshot, hold_reasons=EXCLUDED.hold_reasons, last_cycle=EXCLUDED.last_cycle, finalized_cycle=EXCLUDED.finalized_cycle,
               restarts=EXCLUDED.restarts, history=EXCLUDED.history, updated_at=now()`,
            [r.storeId, r.state, r.intakeCycle, r.fingerprint, JSON.stringify(r.snapshot), JSON.stringify(r.holdReasons), r.lastCycle,
              r.finalizedCycle, r.restarts, JSON.stringify(r.history)]);
        }
        await client.query(`UPDATE chipply_check_cycles SET state='complete', completed_at=now(), result=$2::jsonb WHERE cycle_date=$1`,
          [cycleDate, JSON.stringify(result)]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally { client.release(); }
    },
    async fail(cycleDate, error) {
      await pool.query(`UPDATE chipply_check_cycles SET state='failed', completed_at=now(), result=$2::jsonb WHERE cycle_date=$1`,
        [cycleDate, JSON.stringify({ error })]);
    },
    async claimEmail(cycleDate, ledger) {
      const r = await pool.query(`UPDATE chipply_check_cycles SET email=$2::jsonb WHERE cycle_date=$1 AND email IS NULL RETURNING cycle_date`,
        [cycleDate, JSON.stringify(ledger)]);
      return !!r.rowCount;
    },
    async saveEmail(cycleDate, ledger) {
      await pool.query(`UPDATE chipply_check_cycles SET email=$2::jsonb WHERE cycle_date=$1`, [cycleDate, JSON.stringify(ledger)]);
    },
    mailer: live ? resendMailer() : { mode: "preview", async send() { throw new Error("preview mailer never sends"); } },
    link: weeklyLink(env.HUB_BASE_URL ?? null),
  };
}

export async function listCycles(limit = 8): Promise<CycleRecord[]> {
  const { rows } = await pool.query(`SELECT * FROM chipply_check_cycles ORDER BY cycle_date DESC LIMIT $1`, [limit]);
  return rows.map(rowToRecord);
}

export async function weeklyOverview(env: Env = process.env) {
  const [cycles, settings] = await Promise.all([listCycles(), readWeeklySettings()]);
  const email = weeklyEmailSwitch(env);
  return {
    schedule: WEEKLY_SCHEDULE,
    scheduled: isPublished(env),
    nextRun: nextScheduledDay(new Date()),
    manualRunAvailable: !isPublished(env),
    emailMode: email.live ? "live" as const : "preview" as const,
    emailNote: email.reason,
    settings,
    latest: cycles[0] ?? null,
    recent: cycles.map(c => ({
      cycleDate: c.cycleDate, state: c.state, trigger: c.trigger, emailState: c.email?.state ?? null,
      counts: c.result && "held" in c.result ? { held: c.result.held.length, pending: c.result.pending.length, final: c.result.final.length } : null,
    })),
  };
}

export const previewWeeklyCycle = (env: Env = process.env) => previewCycle(pgCycleDeps(env), easternDay(new Date()));

/**
 * Manual run. Development: any day, once per day. Published Hub: only to retry
 * today's run after it failed (the schedule owns normal runs).
 */
export async function runWeeklyCycleManually(by: string, env: Env = process.env) {
  const today = easternDay(new Date());
  if (isPublished(env)) {
    const existing = await pgCycleDeps(env).getCycle(today);
    if (existing?.state !== "failed") {
      throw new CycleError(409, "scheduled_only", `The published Hub runs the cycle automatically (${WEEKLY_SCHEDULE}). Only a failed run can be retried by hand.`);
    }
  }
  return runCycle(pgCycleDeps(env), { cycleDate: today, trigger: "manual", by, allowRetryFailed: true });
}

let started = false;
/** Published Hub only. Checks once a minute; the first 15 minutes after 8 AM Wednesday are due. */
export function startWeeklyCycleScheduler(log: { error: (o: object, m: string) => void; info: (o: object, m: string) => void }, env: Env = process.env) {
  if (started || !isPublished(env)) return;
  started = true;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    const slot = weeklySlotDue(new Date());
    if (!slot) return;
    busy = true;
    try {
      const deps = pgCycleDeps(env);
      const existing = await deps.getCycle(slot.cycleDate);
      if (!existing) {
        const rec = await runCycle(deps, { cycleDate: slot.cycleDate, trigger: "schedule", by: null });
        log.info({ cycle: rec.cycleDate, email: rec.email?.state }, "Chipply weekly check cycle complete");
      } else if (existing.state === "complete" && !existing.email) {
        await deliverCycleEmail(deps, slot.cycleDate);
      }
    } catch (err) {
      if (!(err instanceof CycleError)) log.error({ kind: err instanceof Error ? err.name : typeof err }, "Chipply weekly check cycle failed");
    } finally { busy = false; }
  };
  setInterval(() => void tick(), 60_000).unref();
  void tick();
}
