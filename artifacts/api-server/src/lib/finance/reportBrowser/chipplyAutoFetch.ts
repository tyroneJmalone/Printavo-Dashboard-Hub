import { ReportBrowserError } from "./browserbase";
import { DOWNLOAD_SESSION_SECONDS, type PilotProvider, type ReportDownloader, type ReportDownloadResult } from "./chipplyReportProvider";
import { SIGNIN_SESSION_SECONDS } from "./chipplyReportProvider";
import { TAKEOVER_LINK_SECONDS } from "./chipplyReportPilot";
import type { AccountSummary } from "../../chipply/accountSummary";
import type { ParsedData } from "../../chipply/dataImport";

/**
 * Automatic Chipply report downloads (Tyler, 2026-12-14): the Hub downloads a
 * store's Data Export ("All Results") and Account Summary PDF from Chipply with
 * Tyler's saved Chipply sign-in, checks them, and imports them through the same
 * paths as a manual upload.
 *
 * Works in the published Hub, behind its own admin switch (off by default).
 * Safeguards:
 *  - One run at a time. Every run opens a fresh headless browser that only
 *    reaches manage.chipply.com, never types a password, and stops at any
 *    sign-in page or challenge.
 *  - Both files must carry this store's Sales ID, and the Data Export must agree
 *    with the Account Summary on order count, Total and Fundraising. Any
 *    mismatch stops the run and imports nothing.
 *  - Imports keep every earlier version (replacement, never deletion).
 *  - Stops before the Browserbase plan's included minutes run out (no overage).
 *  - The takeover link is returned only to the admin who opened the sign-in and
 *    is never stored or logged.
 */
export const SAVED_SIGNIN_DAYS = 30;
export const WEEKLY_STORE_CAP = 10;
/** Close-email watch (Tyler, 2026-12-14): stores are watched this many days after their latest close email. */
export const WATCH_DAYS = 45;
/** At most this many close-email downloads start per Eastern day, and per hourly check. */
export const WATCH_DAILY_CAP = 10;
export const WATCH_PER_TICK = 3;
/** A watched store is retried at most once in this many hours (unless a newer close email arrives). */
export const WATCH_RETRY_HOURS = 20;
const RUN_HISTORY = 60;
const EVENT_HISTORY = 40;

export interface AutoFetchRun {
  restage?: "pending" | "staged" | "held" | "skipped";
  id: string;
  storeId: string; salesId: string; storeName: string;
  trigger: "button" | "weekly" | "close_email";
  by: string;
  startedAt: string; finishedAt: string | null;
  state: "running" | "imported" | "stopped" | "failed";
  message: string;
  steps: Array<{ page: string; note: string }>;
  diagnostics: ReportDownloadResult["diagnostics"];
  downloadHosts: string[];
  crossCheck: Array<{ label: string; dataExport: string; accountSummary: string; ok: boolean }>;
  imported: { dataExport: string | null; accountSummary: string | null };
}
export interface AutoFetchRecord {
  enabled: boolean; enabledBy: string | null; enabledAt: string | null;
  context: { contextId: string; createdBy: string; createdAt: string; signedInAt: string | null; signedInBy: string | null; expiresAt: string } | null;
  signIn: { sessionId: string; startedBy: string; startedAt: string; expiresAt: string } | null;
  runs: AutoFetchRun[];
  weekly: { slot: string; at: string; picked: number; imported: number; stopped: number; skippedReason: string | null } | null;
  events: Array<{ at: string; by: string; text: string }>;
  /** Close-email watch: per-store attempt tracking plus the last check's list (sanitized). */
  watch?: WatchRecord | null;
}
export interface WatchTrack { tries: number; lastTryAt: string | null; lastResult: string | null; lastImportedAt: string | null }
export interface WatchItem { storeId: string; storeName: string; salesId: string; closeEmailAt: string; reason: string; tries: number; lastTryAt: string | null; lastResult: string | null }
export interface WatchRecord {
  day: string; started: number;
  checkedAt: string | null; skippedReason: string | null;
  stores: Record<string, WatchTrack>;
  list: WatchItem[];
}
/** One Hub store that has a close email within the watch window. */
export interface WatchRow {
  storeId: string; storeName: string; salesId: string;
  /** Newest close email's delivery time. */
  lastCloseEmailAt: string;
  /** When the current Data Export became current (null: none). */
  dataAt: string | null;
  /** Data Export line counts by status column ("Status", "Production Status"). */
  statusCounts: Record<string, Record<string, number>> | null;
  /** Newest Account Summary import (null: none). */
  summaryAt: string | null;
}

/**
 * Why a watched store still needs a download, or null when its reports are complete:
 * both reports present, every Data Export order "Complete", and nothing older than the
 * newest close email (unless a download after that email already succeeded — the
 * files may simply be unchanged).
 */
export function watchNeed(row: WatchRow, track: WatchTrack | undefined): string | null {
  if (!row.dataAt) return "No Data Export yet";
  if (!row.summaryAt) return "No Account Summary yet";
  const counts = row.statusCounts;
  if (!counts?.Status) return "Order statuses not read yet";
  for (const col of ["Status", "Production Status"]) {
    const c = counts[col];
    if (!c) continue;
    const total = Object.values(c).reduce((a, b) => a + b, 0);
    const open = total - (c.Complete ?? 0);
    if (open > 0) return `${open} of ${total} orders not Complete yet`;
  }
  const close = Date.parse(row.lastCloseEmailAt);
  const oldest = Math.min(Date.parse(row.dataAt), Date.parse(row.summaryAt));
  const importedSince = track?.lastImportedAt ? Date.parse(track.lastImportedAt) >= close : false;
  if (oldest < close && !importedSince) return "Store closed again after the last download";
  return null;
}
export interface AutoFetchStore { load(): Promise<AutoFetchRecord | null>; save(r: AutoFetchRecord): Promise<void> }
export interface HubStore { storeId: string; salesId: string | null; storeName: string; archived: boolean }

export interface AutoFetchDeps {
  provider: (PilotProvider & ReportDownloader) | null;
  store: AutoFetchStore;
  getStore(storeId: string): Promise<HubStore | null>;
  /** How many non-archived Hub stores use this Sales ID. */
  countSalesId(salesId: string): Promise<number>;
  parseSummary(pdf: Buffer): Promise<AccountSummary>;
  parseData(file: Buffer, name: string): Promise<ParsedData>;
  importData(storeId: string, parsed: ParsedData, actor: string, sourceName: string): Promise<void>;
  importSummary(storeId: string, pdf: Buffer, sourceName: string, actor: string): Promise<void>;
  /** Holds a cross-process lock while fn runs; returns null when another run holds it. */
  lock<T>(fn: () => Promise<T>): Promise<T | null>;
  now?: () => Date;
  newId?: () => string;
  onEvent?: (kind: string) => void;
}

const err = (code: string, message: string, status = 409) => new ReportBrowserError(code, message, status);
const empty = (): AutoFetchRecord => ({ enabled: false, enabledBy: null, enabledAt: null, context: null, signIn: null, runs: [], weekly: null, events: [], watch: null });
const usd = (c: number) => (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

/** The Data Export must agree with the Account Summary before either is imported. */
export function crossCheck(data: ParsedData, summary: AccountSummary): AutoFetchRun["crossCheck"] {
  const total = summary.totalsCents?.Total;
  const dataFund = data.summary.unitComponentsExtendedCents?.Fundraising;
  return [
    { label: "Orders", dataExport: String(data.summary.orderCount), accountSummary: summary.totalOrders == null ? "missing" : String(summary.totalOrders), ok: summary.totalOrders != null && summary.totalOrders === data.summary.orderCount },
    { label: "Total", dataExport: usd(data.summary.orderTotalCents), accountSummary: total == null ? "missing" : usd(total), ok: total != null && total === data.summary.orderTotalCents },
    { label: "Fundraising", dataExport: dataFund == null ? "missing" : usd(dataFund), accountSummary: usd(summary.fundraisingCents), ok: dataFund != null && dataFund === summary.fundraisingCents },
  ];
}

export function createChipplyAutoFetch(deps: AutoFetchDeps) {
  const now = deps.now ?? (() => new Date());
  let n = 0;
  const newId = deps.newId ?? (() => `run_${Date.now().toString(36)}${(++n).toString(36)}`);
  const emit = (k: string) => deps.onEvent?.(`chipply_autofetch_${k}`);
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn); chain = p.catch(() => undefined); return p; };
  let active: Promise<unknown> | null = null;

  const load = async () => (await deps.store.load()) ?? empty();
  const log = (r: AutoFetchRecord, by: string, text: string) => { r.events = [{ at: now().toISOString(), by, text }, ...r.events].slice(0, EVENT_HISTORY); };
  const prov = () => { if (!deps.provider) throw err("not_configured", "Browserbase is not configured (BROWSERBASE_API_KEY is missing)", 503); return deps.provider; };
  const signedIn = (r: AutoFetchRecord) => !!r.context?.signedInAt && new Date(r.context.expiresAt) > now();

  function disconnected(r: AutoFetchRecord) {
    return !!r.signIn && (Date.parse(r.signIn.expiresAt) <= now().getTime() || !deps.provider?.isSignInOpen(r.signIn.sessionId));
  }
  function requireWindow(r: AutoFetchRecord) {
    if (disconnected(r)) throw err("not_active", "This browser disconnected or expired. Cancel this sign-in and start a new one.", 409);
  }

  function view(r: AutoFetchRecord, adminId: string) {
    return {
      configured: !!deps.provider,
      enabled: r.enabled, enabledBy: r.enabledBy, enabledAt: r.enabledAt,
      signIn: {
        saved: signedIn(r), signedInAt: r.context?.signedInAt ?? null, signedInBy: r.context?.signedInBy ?? null,
        expiresAt: r.context?.signedInAt ? r.context.expiresAt : null,
        disconnected: disconnected(r), open: !!r.signIn, openStartedByYou: r.signIn?.startedBy === adminId, openExpiresAt: r.signIn?.expiresAt ?? null,
      },
      running: r.runs.find(x => x.state === "running") ?? null,
      weekly: r.weekly,
      watch: r.watch ? { checkedAt: r.watch.checkedAt, skippedReason: r.watch.skippedReason, startedToday: r.watch.started, list: r.watch.list } : null,
      events: r.events.slice(0, 15),
      limits: { savedSignInDays: SAVED_SIGNIN_DAYS, signInMinutes: SIGNIN_SESSION_SECONDS / 60, downloadMinutes: DOWNLOAD_SESSION_SECONDS / 60, weeklyStoreCap: WEEKLY_STORE_CAP,
        watchDays: WATCH_DAYS, watchDailyCap: WATCH_DAILY_CAP, watchRetryHours: WATCH_RETRY_HOURS },
    };
  }

  async function dropContext(r: AutoFetchRecord, by: string, why: string) {
    if (r.signIn) { await prov().closeSignIn(r.signIn.sessionId).catch(() => undefined); r.signIn = null; }
    if (r.context) { await prov().deleteContext(r.context.contextId).catch(() => undefined); r.context = null; log(r, by, why); }
  }

  /** Stale "running" rows (Hub restarted mid-run) become failed. */
  function settleStale(r: AutoFetchRecord) {
    if (active) return;
    for (const x of r.runs) if (x.state === "running") { x.state = "failed"; x.finishedAt = now().toISOString(); x.message = "The Hub restarted during this run. Nothing was imported after the restart; run it again."; }
  }

  async function status(adminId: string) {
    return serial(async () => { const r = await load(); settleStale(r); return view(r, adminId); });
  }

  async function setEnabled(adminId: string, enabled: boolean) {
    return serial(async () => {
      const r = await load();
      if (enabled) prov();
      if (!enabled) await dropContext(r, adminId, "Saved Chipply sign-in deleted (automatic downloads turned off)");
      r.enabled = enabled; r.enabledBy = enabled ? adminId : null; r.enabledAt = enabled ? now().toISOString() : null;
      log(r, adminId, enabled ? "Turned automatic Chipply downloads on" : "Turned automatic Chipply downloads off");
      await deps.store.save(r); emit(enabled ? "enabled" : "disabled");
      return view(r, adminId);
    });
  }

  async function needFreeTime(minutes: number) {
    const t = await prov().browserTime();
    if (t.used + minutes + 5 > t.included) throw err("browser_time_low", `Not enough Browserbase time left this month (${t.used} of ${t.included} minutes used). Nothing was started, so there is no overage.`);
  }

  async function startSignIn(adminId: string) {
    return serial(async () => {
      const r = await load();
      if (!r.enabled) throw err("disabled", "Turn on automatic Chipply downloads first");
      if (r.signIn) throw err("busy", "A sign-in window is already open");
      if (active) throw err("busy", "A download is running; wait for it to finish");
      await needFreeTime(SIGNIN_SESSION_SECONDS / 60);
      await dropContext(r, adminId, "Previous saved Chipply sign-in replaced");
      const contextId = await prov().createContext();
      const t = now();
      r.context = { contextId, createdBy: adminId, createdAt: t.toISOString(), signedInAt: null, signedInBy: null, expiresAt: new Date(t.getTime() + 30 * 60_000).toISOString() };
      await deps.store.save(r);
      let sessionId: string;
      try { ({ sessionId } = await prov().startSignIn(contextId)); }
      catch (e) { await dropContext(r, adminId, "Sign-in could not open; saved profile deleted"); await deps.store.save(r); throw e; }
      r.signIn = { sessionId, startedBy: adminId, startedAt: t.toISOString(), expiresAt: new Date(t.getTime() + SIGNIN_SESSION_SECONDS * 1000).toISOString() };
      log(r, adminId, "Chipply sign-in window opened");
      await deps.store.save(r); emit("signin_started");
      const takeover = await link(r);
      return { takeover, status: view(r, adminId) };
    });
  }

  async function link(r: AutoFetchRecord) {
    requireWindow(r);
    const url = await prov().takeoverLink(r.signIn!.sessionId, TAKEOVER_LINK_SECONDS);
    if (!url) throw err("no_link", "Browserbase did not return a sign-in link", 502);
    return { url, expiresAt: new Date(Math.min(now().getTime() + TAKEOVER_LINK_SECONDS * 1000, new Date(r.signIn!.expiresAt).getTime())).toISOString() };
  }

  async function reissueLink(adminId: string) {
    return serial(async () => {
      const r = await load();
      if (!r.signIn) throw err("not_active", "No sign-in window is open", 404);
      if (r.signIn.startedBy !== adminId) throw err("forbidden", "Only the admin who opened this sign-in can use it", 403);
      return link(r);
    });
  }

  /** Closes the sign-in window; Browserbase saves the profile when it ends. The first download shows whether sign-in worked. */
  async function finishSignIn(adminId: string) {
    return serial(async () => {
      const r = await load();
      if (!r.signIn || !r.context) throw err("not_active", "No sign-in window is open", 404);
      if (r.signIn.startedBy !== adminId) throw err("forbidden", "Only the admin who opened this sign-in can finish it", 403);
      requireWindow(r);
      const { ended } = await prov().closeSignIn(r.signIn.sessionId);
      r.signIn = null;
      const t = now();
      r.context.signedInAt = t.toISOString(); r.context.signedInBy = adminId;
      r.context.expiresAt = new Date(t.getTime() + SAVED_SIGNIN_DAYS * 86_400_000).toISOString();
      log(r, adminId, ended ? "Chipply sign-in saved" : "Chipply sign-in window closed; the first download will confirm the sign-in was saved");
      await deps.store.save(r); emit("signin_finished");
      return view(r, adminId);
    });
  }

  async function cancelSignIn(adminId: string, expiresAt: unknown) {
    return serial(async () => {
      const r = await load();
      if (!r.signIn || r.signIn.expiresAt !== expiresAt || r.context?.signedInAt || active)
        throw err("not_active", "Sign-in changed. Refresh before trying again.", 409);
      if (r.signIn.startedBy !== adminId && Date.parse(r.signIn.expiresAt) > now().getTime())
        throw err("forbidden", "Only the admin who started this sign-in can cancel it before expiry.", 403);
      await dropContext(r, adminId, "Cancelled unfinished Chipply sign-in");
      await deps.store.save(r);
      return view(r, adminId);
    });
  }

  async function disconnect(adminId: string) {
    return serial(async () => {
      const r = await load();
      if (active) throw err("busy", "A download is running; wait for it to finish");
      await dropContext(r, adminId, "Saved Chipply sign-in deleted");
      await deps.store.save(r); emit("disconnected");
      return view(r, adminId);
    });
  }

  /** Last runs for one store (newest first). */
  async function storeRuns(storeId: string) {
    const r = await load(); settleStale(r);
    return r.runs.filter(x => x.storeId === storeId).slice(0, 5);
  }

  async function saveRun(run: AutoFetchRun) {
    await serial(async () => {
      const r = await load();
      r.runs = [run, ...r.runs.filter(x => x.id !== run.id)].slice(0, RUN_HISTORY);
      await deps.store.save(r);
    });
  }

  /** Checks preconditions and records a running row. The download itself runs in the background. */
  async function begin(storeId: string, by: string, trigger: AutoFetchRun["trigger"], expectedSalesId?: string) {
    return serial(async () => {
      const r = await load(); settleStale(r);
      if (!r.enabled) throw err("disabled", "Automatic Chipply downloads are turned off");
      if (!signedIn(r)) throw err("signin_required", r.context?.signedInAt ? "The saved Chipply sign-in has expired; sign in again" : "Sign in to Chipply first (Chipply Checks → Admin & setup)");
      if (active || r.signIn) throw err("busy", "Another Chipply download or sign-in is running; try again in a few minutes");
      const s = await deps.getStore(storeId);
      if (!s || s.archived) throw err("bad_store", "Store not found", 404);
      if (expectedSalesId && s.salesId !== expectedSalesId) throw err("bad_store", "Sales ID changed");
      if (!s.salesId || !/^\d{5,7}$/.test(s.salesId)) throw err("no_sales_id", "This store has no Chipply Sales ID, so its reports cannot be found");
      if ((await deps.countSalesId(s.salesId)) > 1) throw err("ambiguous_store", "More than one Hub store uses this Sales ID; fix the store records first");
      await needFreeTime(DOWNLOAD_SESSION_SECONDS / 60);
      const run: AutoFetchRun = {
        id: newId(), storeId, salesId: s.salesId, storeName: s.storeName, trigger, by,
        startedAt: now().toISOString(), finishedAt: null, state: "running", message: "Downloading from Chipply…",
        steps: [], diagnostics: [], downloadHosts: [], crossCheck: [], imported: { dataExport: null, accountSummary: null },
      };
      r.runs = [run, ...r.runs].slice(0, RUN_HISTORY);
      await deps.store.save(r);
      return { run, contextId: r.context!.contextId };
    });
  }

  async function execute(run: AutoFetchRun, contextId: string, stage?: (salesId: string) => Promise<number>): Promise<AutoFetchRun> {
    const finish = async (state: AutoFetchRun["state"], message: string) => {
      run.state = state; run.message = message; run.finishedAt = now().toISOString();
      await saveRun(run); emit(state);
      return run;
    };
    try {
      const held = await deps.lock(async () => {
        const dl = await prov().downloadReports(contextId, { salesId: run.salesId, storeName: run.storeName });
        run.steps = dl.steps.slice(0, 60); run.diagnostics = dl.diagnostics.slice(0, 6); run.downloadHosts = dl.downloadHosts.slice(0, 6);
        if (dl.stop) return finish("stopped", dl.stop.code === "login_challenge" ? `${dl.stop.message} Sign in to Chipply again in Chipply Checks → Admin & setup.` : dl.stop.message);
        if (!dl.dataExport || !dl.accountSummary) return finish("stopped", "One of the two reports was not downloaded. Nothing was imported.");

        let summary: AccountSummary, data: ParsedData;
        try { summary = await deps.parseSummary(dl.accountSummary.data); }
        catch (e) { return finish("stopped", `The downloaded Account Summary could not be read: ${(e as Error).message} Nothing was imported.`); }
        try { data = await deps.parseData(dl.dataExport.data, dl.dataExport.name || "Data-Export-All-Results.csv"); }
        catch (e) { return finish("stopped", `The downloaded Data Export could not be read: ${(e as Error).message} Nothing was imported.`); }
        if (summary.salesOrder !== run.salesId) return finish("stopped", `The downloaded Account Summary is for Sales ID ${summary.salesOrder}, not ${run.salesId}. Nothing was imported.`);
        if (data.salesOrder !== run.salesId) return finish("stopped", `The downloaded Data Export is for Sales ID ${data.salesOrder}, not ${run.salesId}. Nothing was imported.`);
        run.crossCheck = crossCheck(data, summary);
        const bad = run.crossCheck.filter(c => !c.ok);
        if (bad.length) return finish("stopped", `The Data Export and Account Summary disagree on ${bad.map(c => c.label).join(", ")}. Nothing was imported; check the store in Chipply.`);

        const current = await deps.getStore(run.storeId);
        if (!current || current.archived || current.salesId !== run.salesId || (await deps.countSalesId(run.salesId)) !== 1)
          return finish("stopped", "The Hub store changed or the Sales ID became ambiguous during download. Nothing was imported.");
        const actor = `chipply-auto-fetch:${run.by}`;
        const stamp = now().toISOString().slice(0, 10);
        const dataName = `Chipply auto-download ${stamp} · ${dl.dataExport.name || "Data Export"}`.slice(0, 200);
        const pdfName = `Chipply auto-download ${stamp} · ${dl.accountSummary.name || "Account Summary.pdf"}`.slice(0, 200);
        try { await deps.importData(run.storeId, data, actor, dataName); run.imported.dataExport = dataName; }
        catch (e) { return finish("failed", `The Data Export could not be imported: ${(e as Error).message} Nothing was imported.`); }
        try { await deps.importSummary(run.storeId, dl.accountSummary.data, pdfName, actor); run.imported.accountSummary = pdfName; }
        catch (e) { return finish("failed", `The Data Export was imported, but the Account Summary could not be: ${(e as Error).message}`); }
        if (stage) {
          try {
            const count = await stage(run.salesId);
            run.restage = count ? "held" : "staged";
            return finish("imported", `Both reports refreshed. ${count ? `Draft staged with ${count} hold(s). Review below.` : "Draft staged for review."}`);
          } catch {
            run.restage = "skipped";
            return finish("imported", "Both reports refreshed but staging did not complete. Review eligibility, existing approvals and holds before trying again.");
          }
        }
        return finish("imported", `Imported both reports (${data.summary.orderCount} orders, Fundraising ${usd(summary.fundraisingCents)}).`);
      });
      if (held === null) return finish("stopped", "Another Chipply download was running in a second Hub process. Nothing was started.");
      return held;
    } catch (e) {
      const msg = e instanceof ReportBrowserError ? e.message : "Unexpected error";
      return finish("failed", `${msg}. Nothing was imported.`);
    }
  }

  async function runQueued(storeId: string, by: string, expectedSalesId: string) {
    const {run,contextId}=await begin(storeId,by,"button",expectedSalesId);
    const work=execute(run,contextId).finally(()=>{active=null;});
    active=work;
    return work;
  }

  /** Store-page button: starts the run in the background and returns the running row. */
  async function startStore(storeId: string, adminId: string, refresh?: {salesId: string; stage: (salesId: string) => Promise<number>}) {
    const { run, contextId } = await begin(storeId, adminId, "button", refresh?.salesId);
    const p = execute(run, contextId, refresh?.stage).finally(() => { active = null; });
    active = p;
    return run;
  }

  /** Weekly run: stores due for reports, one after another, at most WEEKLY_STORE_CAP. */
  async function runWeekly(slot: string, due: () => Promise<string[]>) {
    const r0 = await load();
    if (r0.weekly?.slot === slot) return r0.weekly;
    const record = async (w: NonNullable<AutoFetchRecord["weekly"]>) => serial(async () => { const r = await load(); r.weekly = w; log(r, "weekly", `Weekly download: ${w.skippedReason ?? `${w.imported} imported, ${w.stopped} stopped of ${w.picked}`}`); await deps.store.save(r); return w; });
    const at = () => now().toISOString();
    if (!r0.enabled) return record({ slot, at: at(), picked: 0, imported: 0, stopped: 0, skippedReason: "Automatic downloads are turned off" });
    if (!signedIn(r0)) return record({ slot, at: at(), picked: 0, imported: 0, stopped: 0, skippedReason: "No saved Chipply sign-in (or it expired)" });
    const ids = (await due()).slice(0, WEEKLY_STORE_CAP);
    let imported = 0, stopped = 0;
    for (const id of ids) {
      let started: Awaited<ReturnType<typeof begin>>;
      try { started = await begin(id, "weekly", "weekly"); }
      catch (e) { stopped++; if (e instanceof ReportBrowserError && ["signin_required", "disabled", "browser_time_low"].includes(e.code)) break; continue; }
      const p = execute(started.run, started.contextId);
      active = p;
      const done = await p.finally(() => { active = null; });
      if (done.state === "imported") imported++; else stopped++;
      // A sign-in page means every later store would stop the same way.
      if (/sign in to chipply again/i.test(done.message)) break;
    }
    return record({ slot, at: at(), picked: ids.length, imported, stopped, skippedReason: ids.length ? null : "No stores were due" });
  }

  /**
   * Close-email watch (hourly, published Hub only): every store whose close email arrived in
   * the last WATCH_DAYS days is downloaded soon after the email, then retried about daily
   * until both reports are in and every order is Complete. Capped per day and per check.
   */
  async function runWatch(day: string, rows: () => Promise<WatchRow[]>) {
    const t0 = now();
    const r0 = await load();
    const prev: WatchRecord = r0.watch && r0.watch.day === day ? r0.watch : { day, started: 0, checkedAt: null, skippedReason: null, stores: r0.watch?.stores ?? {}, list: [] };
    const all = (await rows()).filter(x => t0.getTime() - Date.parse(x.lastCloseEmailAt) <= WATCH_DAYS * 86_400_000);
    const stores: Record<string, WatchTrack> = {};
    for (const x of all) if (prev.stores[x.storeId]) stores[x.storeId] = prev.stores[x.storeId];
    const listOf = () => all.map(x => ({ x, reason: watchNeed(x, stores[x.storeId]) })).filter(i => i.reason)
      .map(({ x, reason }): WatchItem => ({ storeId: x.storeId, storeName: x.storeName, salesId: x.salesId, closeEmailAt: x.lastCloseEmailAt, reason: reason!,
        tries: stores[x.storeId]?.tries ?? 0, lastTryAt: stores[x.storeId]?.lastTryAt ?? null, lastResult: stores[x.storeId]?.lastResult ?? null }))
      .sort((a, b) => a.closeEmailAt.localeCompare(b.closeEmailAt));
    const save = async (w: WatchRecord) => serial(async () => { const r = await load(); r.watch = w; await deps.store.save(r); return w; });
    let started = prev.started;
    const base = () => ({ day, started, checkedAt: t0.toISOString(), stores, list: listOf() });
    if (!r0.enabled) return save({ ...base(), skippedReason: "Automatic downloads are turned off" });
    if (!signedIn(r0)) return save({ ...base(), skippedReason: "No saved Chipply sign-in (or it expired)" });

    const retryMs = WATCH_RETRY_HOURS * 3_600_000;
    const due = listOf().filter(i => {
      const tr = stores[i.storeId];
      if (!tr?.lastTryAt) return true;
      const last = Date.parse(tr.lastTryAt);
      return last < Date.parse(i.closeEmailAt) || t0.getTime() - last >= retryMs;
    }).sort((a, b) => (a.lastTryAt ? 1 : 0) - (b.lastTryAt ? 1 : 0) || a.closeEmailAt.localeCompare(b.closeEmailAt));
    let skippedReason: string | null = null;
    for (const item of due) {
      if (started >= WATCH_DAILY_CAP) { skippedReason = `Daily limit of ${WATCH_DAILY_CAP} close-email downloads reached`; break; }
      if (started - prev.started >= WATCH_PER_TICK) break;
      const track = stores[item.storeId] ?? { tries: 0, lastTryAt: null, lastResult: null, lastImportedAt: null };
      let begun: Awaited<ReturnType<typeof begin>>;
      try { begun = await begin(item.storeId, "close email", "close_email"); }
      catch (e) {
        const code = e instanceof ReportBrowserError ? e.code : "";
        if (["signin_required", "disabled", "browser_time_low", "busy", "not_configured"].includes(code)) { skippedReason = e instanceof Error ? e.message : "Stopped"; break; }
        stores[item.storeId] = { ...track, tries: track.tries + 1, lastTryAt: now().toISOString(), lastResult: e instanceof Error ? e.message : "Could not start" };
        continue;
      }
      started++;
      const p = execute(begun.run, begun.contextId);
      active = p;
      const done = await p.finally(() => { active = null; });
      stores[item.storeId] = { tries: track.tries + 1, lastTryAt: done.finishedAt ?? now().toISOString(), lastResult: done.message,
        lastImportedAt: done.state === "imported" ? done.finishedAt : track.lastImportedAt };
      // A sign-in page means every later store would stop the same way.
      if (/sign in to chipply again/i.test(done.message)) { skippedReason = "Chipply asked to sign in again"; break; }
    }
    return save({ ...base(), skippedReason });
  }

  return { runQueued, status, setEnabled, startSignIn, reissueLink, finishSignIn, cancelSignIn, disconnect, startStore, storeRuns, runWeekly, runWatch, /** test hook */ idle: () => active ?? Promise.resolve() };
}
