import { createHash } from "node:crypto";
import type { Address } from "./types";
import type { CycleCandidate } from "./service";
import { CHECK_BATCH_SUMMARY_RECIPIENT } from "./batch";

/**
 * Finance → Chipply Checks: the weekly Wednesday cycle (Tyler, 2026-12-11).
 *
 *  - Runs every Wednesday at 8 AM Eastern in the published Hub (no catch-up for
 *    a missed run, never twice on one day). Admins can preview at any time and,
 *    in development, run it by hand.
 *  - A closed store with a complete draft is "Pending 1-week pause" until 7 days
 *    have passed since it closed (Tyler, 2026-12-15: counted from the close date —
 *    the later of the store's closed date and its newest close email — not from
 *    the run that first saw it). A store whose draft holds is "Held for error".
 *  - It becomes "Final" = ready for approval once that week has passed, only if no
 *    newer close email arrived and its figures and payee still match what was
 *    recorded. A newer close email restarts the week from that email; changed
 *    figures or payee restart it from the run day.
 *  - A store with a check, or a write in progress, is reported and never moved.
 *  - Hub-only: nothing here calls QuickBooks, approves, or creates anything.
 */

export const WEEKLY_SCHEDULE = "Wednesdays at 8:00 AM Eastern";
export const PAUSE_DAYS = 7;
/** Stores closed before this date are left out until an admin changes it. */
export const DEFAULT_INCLUDE_FROM = "2026-12-01";
/** Account-name configuration is a global notice, not a per-store error. */
const GLOBAL_HOLDS = new Set(["accounts_missing"]);

export type CycleState = "pending" | "final" | "held" | "completed";

export interface CycleStoreRow {
  storeId: string;
  state: CycleState;
  intakeCycle: string | null;
  fingerprint: string | null;
  snapshot: CycleSnapshot | null;
  holdReasons: string[];
  lastCycle: string | null;
  finalizedCycle: string | null;
  restarts: number;
  history: Array<{ cycle: string; event: string; detail?: string }>;
}

export interface LatestEmail { messageId: string; deliveredAt: string | null; count: number }

export interface CycleSnapshot {
  amount: string | null;
  payeeName: string | null;
  printOnCheckName: string | null;
  mailingAddress: Address | null;
  latestEmailId: string | null;
}

export interface CycleEntry {
  storeId: string;
  eventId: string | null;
  storeName: string;
  organizationName: string;
  closedAt: string | null;
  payeeName: string | null;
  amount: string | null;
  reopened: boolean;
  closeEmails: number;
  /** held: plain reasons. */
  reasons?: string[];
  /** pending: the pause started on this run day and ends on finalOn. */
  intakeCycle?: string | null;
  finalOn?: string | null;
  /** pending: why the pause (re)started this week. */
  restartReason?: string | null;
  /** not moved: why. */
  notMovedReason?: "has_check" | "write_in_progress";
  checkId?: string | null;
}

export interface CycleResult {
  cycleDate: string;
  includeFrom: string;
  held: CycleEntry[];
  pending: CycleEntry[];
  final: CycleEntry[];
  notMoved: CycleEntry[];
  notices: string[];
}

// ── Eastern calendar helpers ─────────────────────────────────────────

const easternFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
});
export function easternParts(d: Date) {
  const p = Object.fromEntries(easternFmt.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday as string, hour: Number(p.hour), minute: Number(p.minute) };
}
export const easternDay = (d: Date) => easternParts(d).date;

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

/**
 * The scheduled slot is due only in the first 15 minutes after 8:00 AM Eastern
 * on a Wednesday (civil time, so daylight-saving changes are followed). A server
 * that was down at 8 AM does not catch up later that day.
 */
export function weeklySlotDue(now: Date): { cycleDate: string } | null {
  const p = easternParts(now);
  if (p.weekday !== "Wed" || p.hour !== 8 || p.minute >= 15) return null;
  return { cycleDate: p.date };
}

/** Next Wednesday 8 AM Eastern on or after `now` (for display). */
export function nextScheduledDay(now: Date): string {
  const p = easternParts(now);
  for (let i = 0; i < 8; i++) {
    const day = addDays(p.date, i);
    const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (wd === 3 && (i > 0 || p.hour < 8 || (p.hour === 8 && p.minute < 15))) return day;
  }
  return addDays(p.date, 7);
}

// ── Decisions ────────────────────────────────────────────────────────

export function fingerprintOf(s: CycleSnapshot): string {
  const a = s.mailingAddress;
  const norm = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const payload = {
    amount: s.amount ?? "", payee: norm(s.payeeName), printOn: norm(s.printOnCheckName),
    address: a ? [a.line1, a.line2, a.city, a.state, a.postalCode].map(norm).join("|") : "",
    email: s.latestEmailId ?? "",
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export interface Decision {
  next: CycleStoreRow | null;
  group: "held" | "pending" | "final" | "notMoved" | "none";
  entry: CycleEntry;
}

/** One store's move for this run day. Pure. */
export function decideStore(prev: CycleStoreRow | null, c: CycleCandidate, email: LatestEmail | null, cycleDate: string): Decision {
  const entry: CycleEntry = {
    storeId: c.storeId, eventId: c.eventId, storeName: c.storeName, organizationName: c.organizationName, closedAt: c.closedAt,
    payeeName: c.payeeName, amount: c.amount, reopened: (email?.count ?? 0) > 1, closeEmails: email?.count ?? 0,
  };
  const base: CycleStoreRow = prev ? { ...prev, history: [...prev.history] } : {
    storeId: c.storeId, state: "pending", intakeCycle: null, fingerprint: null, snapshot: null, holdReasons: [],
    lastCycle: null, finalizedCycle: null, restarts: 0, history: [],
  };
  base.lastCycle = cycleDate;
  const log = (event: string, detail?: string) => { base.history = [...base.history, { cycle: cycleDate, event, ...(detail ? { detail } : {}) }].slice(-40); };

  if (c.checkId) {
    entry.notMovedReason = "has_check"; entry.checkId = c.checkId;
    if (prev?.state === "completed") return { next: base, group: "none", entry };
    base.state = "completed"; base.intakeCycle = null; log("check_exists", `QuickBooks check ${c.checkId}`);
    return { next: base, group: "notMoved", entry };
  }
  if (c.writeInProgress) {
    entry.notMovedReason = "write_in_progress";
    if (prev) log("not_moved", "A QuickBooks write is in progress");
    return { next: prev ? base : null, group: "notMoved", entry };
  }
  const reasons = c.holds.filter(h => !GLOBAL_HOLDS.has(h.code)).map(h => h.message);
  if (reasons.length) {
    const changed = prev?.state !== "held" || JSON.stringify(prev.holdReasons) !== JSON.stringify(reasons);
    base.state = "held"; base.intakeCycle = null; base.fingerprint = null; base.snapshot = null; base.holdReasons = reasons;
    if (changed) log("held", reasons.join(" · ").slice(0, 400));
    entry.reasons = reasons;
    return { next: base, group: "held", entry };
  }
  base.holdReasons = [];
  const snapshot: CycleSnapshot = {
    amount: c.amount, payeeName: c.payeeName, printOnCheckName: c.printOnCheckName, mailingAddress: c.mailingAddress,
    latestEmailId: email?.messageId ?? null,
  };
  const fp = fingerprintOf(snapshot);
  // Tyler (2026-12-15): a store can be paid once a week has passed since it closed; the week
  // leaves time for it to be reopened or extended. The pause therefore starts on the close
  // date — the later of the store's closed date and its newest close email (a reopened store
  // waits a week from its newest close). Changed figures or payee restart the pause from today.
  const latestEmailDay = email?.deliveredAt ? easternDay(new Date(email.deliveredAt)) : null;
  const closeDay = [c.closedAt?.slice(0, 10) ?? null, latestEmailDay].filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().pop() ?? null;
  const startPause = (event: string, reason: string | null, from: string | null) => {
    const anchor = from && from < cycleDate ? from : cycleDate;
    base.intakeCycle = anchor; base.fingerprint = fp; base.snapshot = snapshot; base.finalizedCycle = null;
    log(event, [reason, anchor !== cycleDate ? `week counted from ${anchor}` : null].filter(Boolean).join(" · ") || undefined);
    entry.intakeCycle = anchor; entry.restartReason = reason;
    if (daysBetween(anchor, cycleDate) >= PAUSE_DAYS) {
      base.state = "final"; base.finalizedCycle = cycleDate;
      log("final", "Ready for approval (a week has passed since the store closed)");
      return { next: base, group: "final" as const, entry };
    }
    base.state = "pending";
    entry.finalOn = addDays(anchor, PAUSE_DAYS);
    return { next: base, group: "pending" as const, entry };
  };
  if (!prev || prev.state === "held" || prev.state === "completed" || !prev.intakeCycle || !prev.fingerprint) {
    return startPause("intake", prev?.state === "held" ? "Hold cleared" : null, closeDay);
  }
  if (prev.fingerprint !== fp) {
    base.restarts = prev.restarts + 1;
    const reopened = (prev.snapshot?.latestEmailId ?? null) !== snapshot.latestEmailId;
    return reopened
      ? startPause("restarted", "Reopened: a newer Chipply close email arrived", latestEmailDay)
      : startPause("restarted", "The amount or payee details changed since intake", null);
  }
  if (prev.state === "final") {
    entry.intakeCycle = prev.intakeCycle;
    return { next: base, group: "final", entry };
  }
  if (daysBetween(prev.intakeCycle, cycleDate) >= PAUSE_DAYS) {
    base.state = "final"; base.finalizedCycle = cycleDate;
    log("final", "Ready for approval");
    entry.intakeCycle = prev.intakeCycle;
    return { next: base, group: "final", entry };
  }
  entry.intakeCycle = prev.intakeCycle; entry.finalOn = addDays(prev.intakeCycle, PAUSE_DAYS);
  return { next: base, group: "pending", entry };
}

export function computeCycle(input: {
  cycleDate: string; includeFrom: string; candidates: CycleCandidate[];
  emails: Map<string, LatestEmail>; previous: Map<string, CycleStoreRow>;
}): { result: CycleResult; rows: CycleStoreRow[] } {
  const result: CycleResult = { cycleDate: input.cycleDate, includeFrom: input.includeFrom, held: [], pending: [], final: [], notMoved: [], notices: [] };
  const rows: CycleStoreRow[] = [];
  const inScope = input.candidates.filter(c => !!c.closedAt && c.closedAt >= input.includeFrom);
  if (inScope.some(c => c.holds.some(h => h.code === "accounts_missing"))) {
    result.notices.push("The bank and expense accounts are not chosen yet (Chipply Checks settings). Approval stays blocked until they are.");
  }
  for (const c of inScope) {
    const d = decideStore(input.previous.get(c.storeId) ?? null, c, input.emails.get(c.storeId) ?? null, input.cycleDate);
    if (d.next) rows.push(d.next);
    if (d.group !== "none") result[d.group].push(d.entry);
  }
  const byClosed = (a: CycleEntry, b: CycleEntry) => (a.closedAt ?? "").localeCompare(b.closedAt ?? "") || a.storeName.localeCompare(b.storeName);
  for (const k of ["held", "pending", "final", "notMoved"] as const) result[k].sort(byClosed);
  return { result, rows };
}

// ── Summary email ────────────────────────────────────────────────────

export interface CycleEmail { to: string; subject: string; text: string }

const money = (s: string | null) => s && /^-?\d+(\.\d+)?$/.test(s)
  ? `$${Number(s).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "amount missing";
const usDate = (d: string | null | undefined) => d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : "unknown";

function line(e: CycleEntry): string {
  return `• ${e.storeName}${e.eventId ? ` (#${e.eventId})` : ""} | Organization: ${e.organizationName || "unknown"} | Closed: ${usDate(e.closedAt)} | Payee: ${e.payeeName ?? "missing"} | Draft amount: ${money(e.amount)}${e.reopened ? " | Reopened" : ""}`;
}

/**
 * The weekly summary for the shared info@ inbox. Lists Store, Organization,
 * Date Closed, Payee and draft Amount per store in three sections. Never
 * includes internal notes, addresses, account details or QuickBooks ids.
 */
export function renderCycleEmail(r: CycleResult, link: string | null): CycleEmail {
  const section = (title: string, items: CycleEntry[], extra: (e: CycleEntry) => string[]) => [
    `${title} (${items.length})`,
    ...(items.length ? items.flatMap(e => [line(e), ...extra(e).map(x => `    ${x}`)]) : ["• None"]),
    "",
  ];
  const text = [
    `Chipply checks — weekly cycle for ${usDate(r.cycleDate)}`,
    "Amounts are draft amounts. Nothing has been approved, created in QuickBooks, printed or paid.",
    "",
    ...section("HELD FOR ERROR", r.held, e => (e.reasons ?? []).map(x => `Reason: ${x}`)),
    ...section("PENDING 1-WEEK PAUSE", r.pending, e => [
      `Final on: ${usDate(e.finalOn)}${e.restartReason ? ` (pause restarted: ${e.restartReason})` : ""}`]),
    ...section("FINAL — READY FOR APPROVAL", r.final, () => []),
    ...(r.notMoved.length ? [`Not moved: ${r.notMoved.length} store(s) already have a QuickBooks check or a write in progress. Details are in the Hub.`, ""] : []),
    ...r.notices.map(n => `Note: ${n}`),
    ...(r.notices.length ? [""] : []),
    `Approve Final stores in the Hub (sign-in required): ${link ?? "Finance → Chipply Checks"}`,
  ].join("\n");
  return {
    to: CHECK_BATCH_SUMMARY_RECIPIENT,
    subject: `[Hub] Chipply checks ${usDate(r.cycleDate)}: ${r.final.length} final, ${r.pending.length} pending, ${r.held.length} held`,
    text,
  };
}

export function weeklyLink(hubBaseUrl: string | null | undefined): string | null {
  if (!hubBaseUrl || !/^https:\/\/[^\s/]+/.test(hubBaseUrl)) return null;
  return `${hubBaseUrl.replace(/\/+$/, "")}/finance/chipply-checks#weekly`;
}

// ── Runner ───────────────────────────────────────────────────────────

export type EmailLedger =
  | { state: "previewed"; mode: "preview"; message: CycleEmail; claimedAt: string; finishedAt: string }
  | { state: "claimed" | "sent" | "unconfirmed" | "failed"; mode: "live"; message: CycleEmail; claimedAt: string; finishedAt: string | null; providerId: string | null; error?: string };

export interface CycleRecord {
  cycleDate: string; trigger: "schedule" | "manual"; runBy: string | null; state: "running" | "complete" | "failed";
  startedAt: string; completedAt: string | null; result: CycleResult | null; email: EmailLedger | null;
}

export interface CycleMailer {
  readonly mode: "preview" | "live";
  /** Must pass idempotencyKey to the provider. Throws when acceptance is unclear. */
  send(email: CycleEmail, idempotencyKey: string): Promise<{ id: string }>;
}

export interface CycleDeps {
  candidates(): Promise<CycleCandidate[]>;
  latestEmails(storeIds: string[]): Promise<Map<string, LatestEmail>>;
  includeFrom(): Promise<string>;
  /** First claim for a day wins. A failed day may be re-claimed only when allowRetryFailed. */
  claimCycle(cycleDate: string, trigger: CycleRecord["trigger"], by: string | null, allowRetryFailed: boolean): Promise<boolean>;
  getCycle(cycleDate: string): Promise<CycleRecord | null>;
  loadStates(storeIds: string[]): Promise<Map<string, CycleStoreRow>>;
  /** Saves the store rows and completes the cycle in one transaction. */
  complete(cycleDate: string, rows: CycleStoreRow[], result: CycleResult): Promise<void>;
  fail(cycleDate: string, error: string): Promise<void>;
  /** Sets the email ledger only when none exists yet (the claim). */
  claimEmail(cycleDate: string, ledger: EmailLedger): Promise<boolean>;
  saveEmail(cycleDate: string, ledger: EmailLedger): Promise<void>;
  mailer: CycleMailer;
  link: string | null;
  now?: () => Date;
}

export class CycleError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

async function compute(deps: CycleDeps, cycleDate: string) {
  const [candidates, includeFrom] = await Promise.all([deps.candidates(), deps.includeFrom()]);
  const ids = candidates.map(c => c.storeId);
  const [emails, previous] = await Promise.all([deps.latestEmails(ids), deps.loadStates(ids)]);
  return computeCycle({ cycleDate, includeFrom, candidates, emails, previous });
}

/** Dry run: nothing is saved and nothing is sent. */
export async function previewCycle(deps: CycleDeps, cycleDate: string) {
  const { result } = await compute(deps, cycleDate);
  return { result, email: renderCycleEmail(result, deps.link) };
}

export async function runCycle(deps: CycleDeps, opts: { cycleDate: string; trigger: CycleRecord["trigger"]; by: string | null; allowRetryFailed?: boolean }): Promise<CycleRecord> {
  if (!(await deps.claimCycle(opts.cycleDate, opts.trigger, opts.by, !!opts.allowRetryFailed))) {
    throw new CycleError(409, "already_ran", "The weekly cycle already ran today. It runs once per day at most.");
  }
  try {
    const { result, rows } = await compute(deps, opts.cycleDate);
    await deps.complete(opts.cycleDate, rows, result);
  } catch (err) {
    await deps.fail(opts.cycleDate, err instanceof Error ? err.message.slice(0, 300) : "Run failed").catch(() => undefined);
    throw err;
  }
  await deliverCycleEmail(deps, opts.cycleDate);
  return (await deps.getCycle(opts.cycleDate))!;
}

/**
 * Claim-before-send. The ledger is written before the provider call, so a
 * repeat call (or a restart mid-send) can never send a second email; a send
 * whose acceptance is unclear is left "unconfirmed" and is not retried.
 */
export async function deliverCycleEmail(deps: CycleDeps, cycleDate: string): Promise<EmailLedger | null> {
  const cycle = await deps.getCycle(cycleDate);
  if (!cycle?.result || cycle.state !== "complete") return null;
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  const message = renderCycleEmail(cycle.result, deps.link);
  if (deps.mailer.mode === "preview") {
    const ledger: EmailLedger = { state: "previewed", mode: "preview", message, claimedAt: now(), finishedAt: now() };
    await deps.claimEmail(cycleDate, ledger);
    return (await deps.getCycle(cycleDate))?.email ?? null;
  }
  const claimed: EmailLedger = { state: "claimed", mode: "live", message, claimedAt: now(), finishedAt: null, providerId: null };
  if (!(await deps.claimEmail(cycleDate, claimed))) return (await deps.getCycle(cycleDate))?.email ?? null;
  let done: EmailLedger;
  try {
    const r = await deps.mailer.send(message, `chipply-weekly-${cycleDate}`);
    done = { ...claimed, state: "sent", finishedAt: now(), providerId: r.id };
  } catch (err) {
    const definite = err instanceof MailRejectedError;
    done = { ...claimed, state: definite ? "failed" : "unconfirmed", finishedAt: now(),
      error: err instanceof Error ? err.message.slice(0, 200) : "Send failed" };
  }
  await deps.saveEmail(cycleDate, done);
  return done;
}

/** The provider definitely refused the message (nothing was sent). */
export class MailRejectedError extends Error {}
