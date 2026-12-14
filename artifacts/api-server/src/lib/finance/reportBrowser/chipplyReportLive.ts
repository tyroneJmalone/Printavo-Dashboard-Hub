import { createBrowserbaseClient, ReportBrowserError, scrub, type CdpSocket, type OpenSocket } from "./browserbase";
import type { Stop } from "./chipplyReportCheck";
import {
  buildInspection, checkSelectionDestination, checkStorePageDestination, sanitizeStoreOpen, storeOpenScript, checkFundraisingDestination, reportFilled, fundraisingMenuScript, sanitizeMenuOpen, surveyStoreMenu, classify, countNameOnlyLinks, describeUrl, eventIdOf, FOCUS_SEARCH_SCRIPT, onAllowedHost, parseReport, planHop, planSearchResult,
  READ_PAGE_SCRIPT, READY_SCRIPT, REPORT_PATH, surveySalesReport, type SalesReportSurvey, resultDiagnosticsScript, resultSelectScript, resultSelectionVerdict, sanitizeSelectResult, selectionAllowedVerdict, sanitizeResultDiagnostics, sanitizeSearchDiagnostics, SEARCH_CONTROL_LABEL, SEARCH_FIELD_LABEL, searchBlocker, toSnapshot, type Inspection, type PageRead, type ParsedReport,
} from "./chipplyReportPage";
import {
  DOWNLOAD_SESSION_SECONDS, FETCH_SESSION_SECONDS, PILOT_SIGNIN_URL, pilotFetchSessionBody, pilotSignInSessionBody, reportDownloadSessionBody,
  type DownloadedFile, type FetchRequest, type PageSnapshot, type PilotProvider, type ReportDownloader, type ReportDownloadResult,
} from "./chipplyReportProvider";
import {
  allResultsChoiceScript, generatePdfChoiceScript, pageProbeScript, checkReportDestination, downloadHost, exportControlScript, REPORT_MENU_LABEL, sanitizeDownloadStep, storeMenuItemScript, summaryDownloadScript,
  type DownloadStepResult, type ReportKind,
} from "./chipplyDownloadPage";
import { readZipEntries } from "./zipEntries";

/**
 * LIVE provider for the saved-session Chipply report test.
 * DEVELOPMENT ONLY; used only after an admin turns the test on in Live mode and
 * records consent for one exact Sales ID. Every Browserbase call goes through
 * the shared client (free-plan check, scrubbed errors, key never exposed).
 *
 * Session 1 (sign-in): dedicated profile with persist:true, allowlisted to
 * manage.chipply.com. The Hub opens Chipply's front page and then sends
 * nothing else — the person signs in (and handles any MFA) in the takeover
 * view. The connection is held open because Browserbase ends a non-keep-alive
 * session when it drops; "Finish" releases it, which is when Browserbase saves
 * the profile.
 *
 * Session 2 (read): a NEW session on the same profile with persist:false and no
 * live view. It opens Chipply's front page and only follows site-provided links
 * carrying the exact Sales ID (see chipplyReportPage.ts). It reads visible text
 * with a read-only script. Its ONLY input is the admin-approved search step:
 * the consented Sales ID digits typed into the verified "Find a store or batch"
 * field (Input.insertText — no key events, no Enter, no clicks, no submit). It
 * never reads cookies, storage or field values and never changes a setting.
 */

const MAX_PAGES = 5;

class Cdp {
  private pending = new Map<number, (m: { error?: unknown; result?: any }) => void>();
  private n = 0;
  closed = false;
  onClose: (() => void) | null = null;
  /** Protocol events (messages without an id), e.g. download progress. */
  onEvent: ((method: string, params: any) => void) | null = null;
  constructor(private socket: CdpSocket) {
    socket.onMessage((d) => {
      try {
        const m = JSON.parse(d);
        if (typeof m.id === "number") { this.pending.get(m.id)?.(m); this.pending.delete(m.id); }
        else if (typeof m.method === "string") this.onEvent?.(m.method, m.params ?? {});
      } catch { /* not JSON */ }
    });
    socket.onError(() => {
      if (this.closed) return;
      this.closed = true;
      for (const f of this.pending.values()) f({ error: {} });
      this.pending.clear();
      this.onClose?.();
    });
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (this.closed) return Promise.reject(new ReportBrowserError("connect_failed", "The browser connection is closed"));
    const id = ++this.n;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new ReportBrowserError("timeout", "Browser did not answer")); }, 20_000);
      this.pending.set(id, (m) => { clearTimeout(t); m.error ? reject(new ReportBrowserError("cdp_error", "Browser refused a command")) : resolve(m.result ?? {}); });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() { this.closed = true; try { this.socket.close(); } catch { /* closed */ } }
}

export interface LiveProviderDeps {
  apiKey: string | undefined;
  fetch: typeof fetch;
  openSocket: OpenSocket;
  isDeployment?: boolean;
  /**
   * Lets the published Hub use this provider. Only the automatic report
   * download feature sets it (behind its own admin switch); the pilot never does.
   */
  allowDeployment?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

export function createLiveChipplyReportProvider(deps: LiveProviderDeps): PilotProvider & ReportDownloader {
  const bb = createBrowserbaseClient({ apiKey: deps.apiKey, fetch: deps.fetch, openSocket: deps.openSocket, isDeployment: deps.isDeployment });
  const sleep = deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
  const signIns = new Map<string, Cdp>();
  const guard = () => {
    if (deps.isDeployment && !deps.allowDeployment) throw new ReportBrowserError("unavailable", "Not available outside development", 404);
    if (!deps.apiKey) throw new ReportBrowserError("not_configured", "BROWSERBASE_API_KEY is not set in Secrets");
  };

  async function newSession(body: unknown) {
    const plan = await bb.checkPlan();
    const s = await bb.request<{ id?: string; connectUrl?: string; projectId?: string }>("POST", "/v1/sessions", body);
    if (!s?.id) throw new ReportBrowserError("bad_response", "Browserbase did not create a browser", 502);
    if (!s.connectUrl) { await bb.release(s.id).catch(() => undefined); throw new ReportBrowserError("bad_response", "Browserbase did not return a connection", 502); }
    if (s.projectId && !plan.projectIds.includes(s.projectId)) { await bb.release(s.id).catch(() => undefined); throw new ReportBrowserError("bad_response", "Browser belongs to an unexpected project", 502); }
    return { id: s.id, connectUrl: s.connectUrl };
  }

  async function attach(connectUrl: string) {
    const socket = deps.openSocket(connectUrl);
    const cdp = new Cdp(socket);
    await socket.opened;
    const targets = await cdp.call("Target.getTargets");
    const page = (targets.targetInfos ?? []).find((t: { type?: string }) => t.type === "page");
    if (!page?.targetId) { cdp.close(); throw new ReportBrowserError("cdp_error", "Browser has no tab to open"); }
    const { sessionId: tab } = await cdp.call("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    return { cdp, tab: tab as string, targetId: page.targetId as string };
  }

  async function waitEnded(sessionId: string): Promise<boolean> {
    for (let i = 0; i < 10; i++) {
      try {
        const s = await bb.request<{ status?: string }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`);
        if (s?.status && s.status !== "RUNNING" && s.status !== "PENDING") return s.status === "COMPLETED";
      } catch { return false; }
      await sleep(1000);
    }
    return false;
  }

  async function navigate(cdp: Cdp, tab: string, url: string) {
    if (!onAllowedHost(url)) throw new ReportBrowserError("unapproved", "Refused to open an address outside manage.chipply.com");
    const r = await cdp.call("Page.navigate", { url }, tab);
    if (r?.errorText) throw new ReportBrowserError("navigation_failed", `The page did not load (${scrub(String(r.errorText)).slice(0, 60)})`);
    let last = "";
    for (let i = 0; i < 20; i++) {
      await sleep(i === 0 ? 1500 : 1000);
      const v = await cdp.call("Runtime.evaluate", { expression: READY_SCRIPT, returnByValue: true }, tab);
      const now = String(v?.result?.value ?? "");
      if (now.startsWith("complete|") && now === last && !now.endsWith("|0")) return;
      last = now;
    }
  }

  async function read(cdp: Cdp, tab: string): Promise<PageRead> {
    const v = await cdp.call("Runtime.evaluate", { expression: READ_PAGE_SCRIPT, returnByValue: true }, tab);
    const p = v?.result?.value as Partial<PageRead> | undefined;
    if (!p || typeof p.url !== "string") throw new ReportBrowserError("cdp_error", "The page could not be read");
    const arr = <T,>(x: unknown, n: number) => (Array.isArray(x) ? (x as T[]).slice(0, n) : []);
    return {
      url: p.url, title: String(p.title ?? "").slice(0, 150),
      lines: arr<unknown>(p.lines, 400).map(String), headings: arr<unknown>(p.headings, 30).map(String),
      links: arr<{ href?: unknown; text?: unknown }>(p.links, 800).map(l => ({ href: String(l?.href ?? ""), text: String(l?.text ?? "") })),
      passwordFields: Number(p.passwordFields) || 0, challenge: p.challenge === true,
    };
  }

  /**
   * The one approved search step. Focuses the single verified, empty
   * "Find a store or batch" field, types only the Sales ID digits, then waits
   * for a single result link carrying exactly that Sales ID.
   */
  async function searchOnce(cdp: Cdp, tab: string, salesId: string, where: string, allowSelect = false, openAfterSelect = false): Promise<
    { steps: Inspection["steps"]; search: Inspection["search"]; last: PageRead | null } &
    ({ kind: "hop"; href: string } | { kind: "landed"; page: PageRead } | { kind: "stop"; stop: Stop })> {
    const steps: Inspection["steps"] = [];
    const stop = (s: Stop, search: Inspection["search"] = null, last: PageRead | null = null) => ({ kind: "stop" as const, stop: s, steps, search, last });
    if (!/^\d{5,7}$/.test(salesId)) return stop({ code: "search_not_verified", message: "The Sales ID is not 5–7 digits; nothing was typed." });
    const diagnostics = sanitizeSearchDiagnostics((await cdp.call("Runtime.evaluate", { expression: FOCUS_SEARCH_SCRIPT, returnByValue: true }, tab))?.result?.value);
    const blocked = searchBlocker(diagnostics);
    if (blocked) {
      steps.push({ page: where, note: `Store search not typed: heading ${diagnostics.headingsFound}, card isolated ${diagnostics.containerIsolated ? "yes" : "no"}, eligible fields ${diagnostics.visibleEligible}, label matches ${diagnostics.labelMatched}` });
      return stop(blocked, { label: SEARCH_FIELD_LABEL, typedSalesId: null, otherResultsIgnored: 0, diagnostics });
    }
    await cdp.call("Input.insertText", { text: salesId }, tab);
    steps.push({ page: where, note: `Typed the Sales ID digits into "${SEARCH_CONTROL_LABEL}" under "${SEARCH_FIELD_LABEL}" (no Enter, no submit)` });
    let otherResults = 0;
    const info = () => ({ label: SEARCH_FIELD_LABEL, typedSalesId: salesId, otherResultsIgnored: otherResults, diagnostics });
    let last: PageRead | null = null;
    for (let k = 0; k < 10; k++) {
      await sleep(k === 0 ? 1200 : 800);
      last = await read(cdp, tab);
      const w = describeUrl(last.url, salesId);
      if (!onAllowedHost(last.url)) { steps.push({ page: w, note: "Left the allowlist after the search" }); return stop({ code: "unapproved_redirect", message: "The browser ended up outside manage.chipply.com after the search. Stopped without reading it." }, info(), last); }
      if (classify(last) !== "page") { steps.push({ page: w, note: "Sign-in / challenge after the search" }); return stop({ code: "login_challenge", message: "Chipply showed a sign-in or verification page after the search. Stopped; it is never bypassed." }, info(), last); }
      const p = planSearchResult(last, salesId);
      otherResults = p.otherResults;
      if (p.kind === "hop") { steps.push({ page: w, note: `Following ${p.why}` }); return { kind: "hop", href: p.href, steps, search: info(), last }; }
      if (p.kind === "stop") {
        steps.push({ page: w, note: "Search results not usable" });
        if (!p.idShownAsText) return stop(p.stop, info(), last);
        // Read-only structure check of the row showing the Sales ID. Nothing is clicked or selected.
        const row = sanitizeResultDiagnostics((await cdp.call("Runtime.evaluate", { expression: resultDiagnosticsScript(salesId), returnByValue: true }, tab))?.result?.value);
        const verdict = resultSelectionVerdict(row);
        steps.push({ page: w, note: `Result row checked without clicking: ${row.rowsWithId} visible row(s) with this Sales ID, kind ${row.rowKind ?? "unknown"}, ${row.actionableCount} actionable control(s)${row.controlKinds.length ? ` (${row.controlKinds.join(", ")})` : ""}; ${verdict.candidate ? "uniquely actionable" : "not uniquely actionable"}` });
        const message = `${p.stop.message} Row check (no click): ${verdict.reason}`;
        const rowInfo = { ...info(), resultRow: { ...row, verdict } };
        if (!allowSelect) return stop({ code: verdict.candidate || row.rowsWithId <= 1 ? p.stop.code : "ambiguous", message }, rowInfo, last);
        return selectOnce(cdp, tab, salesId, w, row, rowInfo, last, steps, openAfterSelect);
      }
    }
    steps.push({ page: where, note: "No search result carrying this exact Sales ID appeared" });
    return stop({ code: "search_not_verified", message: "No search result link carrying this exact Sales ID appeared (name or other-ID results are never used). Stopped." }, info(), last);
  }

  /**
   * The separately approved result-selection step. Only after the no-click row
   * check found one uniquely actionable option: re-read the page, re-run the
   * exact-ID/one-row/one-control check and click that one control in the same
   * page turn (at most once), then verify the destination carries the same Sales
   * ID. Then either STOP for review, or — only when the admin allowed opening
   * the report with this selection — hand the verified page back so the walk
   * continues along site links carrying the exact Sales ID (no further clicks).
   */
  async function selectOnce(cdp: Cdp, tab: string, salesId: string, where: string, row: ReturnType<typeof sanitizeResultDiagnostics>,
    rowInfo: NonNullable<Inspection["search"]>, before: PageRead, steps: Inspection["steps"], openAfterSelect = false): Promise<
    { steps: Inspection["steps"]; search: Inspection["search"]; last: PageRead | null } &
    ({ kind: "landed"; page: PageRead } | { kind: "stop"; stop: Stop })> {
    const done = (s: Stop, selection: NonNullable<NonNullable<Inspection["search"]>["selection"]>, last: PageRead) =>
      ({ kind: "stop" as const, stop: s, steps, search: { ...rowInfo, selection }, last });
    const sel = { attempted: false, clicked: false, reason: "", recheck: null as ReturnType<typeof sanitizeResultDiagnostics> | null, destination: null as string | null, destinationVerified: false };
    const pre = selectionAllowedVerdict(row);
    if (!pre.ok) {
      steps.push({ page: where, note: "Selection not attempted: the row is not uniquely selectable" });
      return done({ code: row.rowsWithId > 1 || row.hiddenRowsWithId > 0 ? "ambiguous" : "search_not_verified", message: `The selection step was not attempted: ${pre.reason} Nothing was clicked.` }, { ...sel, reason: pre.reason }, before);
    }
    // Fresh read immediately before acting: same site, still signed in, still no link carrying the ID, still shown as text.
    const fresh = await read(cdp, tab);
    if (!onAllowedHost(fresh.url)) return done({ code: "unapproved_redirect", message: "The page left manage.chipply.com before the selection. Nothing was clicked." }, { ...sel, reason: "left the allowlist" }, fresh);
    if (classify(fresh) !== "page") return done({ code: "login_challenge", message: "Chipply asked to sign in or verify before the selection. Nothing was clicked." }, { ...sel, reason: "sign-in or challenge" }, fresh);
    const again = planSearchResult(fresh, salesId);
    if (again.kind !== "stop" || !again.idShownAsText) {
      return done({ code: "search_not_verified", message: "The search results changed before the selection. Nothing was clicked." }, { ...sel, reason: "results changed" }, fresh);
    }
    // The script re-checks and clicks in one page turn; nothing can change between its check and its click.
    sel.attempted = true;
    const out = sanitizeSelectResult((await cdp.call("Runtime.evaluate", { expression: resultSelectScript(salesId), returnByValue: true }, tab))?.result?.value);
    sel.recheck = out.row; sel.clicked = out.clicked;
    const re = selectionAllowedVerdict(out.row);
    if (!out.clicked) {
      steps.push({ page: where, note: "Selection re-check failed; nothing clicked" });
      return done({ code: out.row.rowsWithId > 1 || out.row.hiddenRowsWithId > 0 ? "ambiguous" : "search_not_verified", message: `The fresh re-check right before selecting did not confirm one exact option${re.ok ? "" : `: ${re.reason}`} Nothing was clicked.` }, { ...sel, reason: re.ok ? "page refused" : re.reason }, fresh);
    }
    steps.push({ page: where, note: `Selected the single option carrying this exact Sales ID (${out.row.controlKinds.join(", ").replace(/-/g, " ")}), once` });
    if (!re.ok) {
      // The page reported a click but its own re-check no longer qualifies: never continue.
      return done({ code: "ambiguous", message: `The selection's re-check does not match the approved rules (${re.reason}). Stopped without reading further.` }, { ...sel, reason: re.reason }, fresh);
    }
    let last = fresh;
    for (let k = 0; k < 10; k++) {
      await sleep(k === 0 ? 1500 : 1000);
      last = await read(cdp, tab);
      const w = describeUrl(last.url, salesId);
      sel.destination = w;
      const d = checkSelectionDestination(last, salesId, fresh.url);
      if (d.kind === "stop") {
        steps.push({ page: w, note: "Destination not accepted" });
        // Off-site, sign-in and challenge pages are never read into the record; keep the last approved page instead.
        const keep = d.stop.code === "changed_store" ? last : fresh;
        return done(d.stop, { ...sel, reason: d.stop.message }, keep);
      }
      if (d.kind === "verified") {
        sel.destinationVerified = true;
        if (openAfterSelect) {
          steps.push({ page: w, note: "Destination shows this exact Sales ID; continuing along site links to the Fundraising page" });
          return { kind: "landed" as const, page: last, steps, search: { ...rowInfo, selection: { ...sel, reason: "destination verified" } }, last };
        }
        steps.push({ page: w, note: "Destination shows this exact Sales ID; stopped for review before the report" });
        return done({ code: "selection_review_required", message: `Selected the one search result for Sales ID ${salesId}; the page it opened shows that Sales ID. Stopped for review — the report was not opened.` },
          { ...sel, reason: "destination verified" }, last);
      }
    }
    steps.push({ page: describeUrl(last.url, salesId), note: "No page for this Sales ID opened after the selection" });
    return done({ code: "search_not_verified", message: "The selection did not open a page showing this exact Sales ID. Stopped; nothing else was clicked." }, { ...sel, reason: "destination not verified" }, last);
  }

  /** Clicks the store's name on the filtered Online Stores list once and verifies the store page it opens. */
  async function openStore(cdp: Cdp, tab: string, salesId: string, from: PageRead, steps: Inspection["steps"]) {
    const where = describeUrl(from.url, salesId);
    const res = sanitizeStoreOpen((await cdp.call("Runtime.evaluate", { expression: storeOpenScript(salesId), returnByValue: true }, tab))?.result?.value);
    const info = { ...res, attempted: true, destination: null as string | null, destinationVerified: false, reason: "" };
    if (!res.clicked) {
      info.reason = res.blocked ?? "not clicked";
      const why = info.reason.replace(/-/g, " ");
      steps.push({ page: where, note: `Store name not clicked (${why})` });
      return { info, page: null, last: null, stop: { code: "path_not_verified", message: `The store's name on the Online Stores list could not be singled out safely (${why}). Nothing was clicked.` } as Stop };
    }
    steps.push({ page: where, note: "Clicked this store's name in its one row on the Online Stores list, once" });
    let last = from;
    for (let k = 0; k < 10; k++) {
      await sleep(k === 0 ? 1500 : 1000);
      last = await read(cdp, tab);
      const w = describeUrl(last.url, salesId);
      info.destination = w;
      const d = checkStorePageDestination(last, salesId, from.url);
      if (d.kind === "stop") {
        info.reason = d.stop.message;
        steps.push({ page: w, note: "Store page not accepted" });
        return { info, page: null, last: d.stop.code === "changed_store" ? last : from, stop: d.stop };
      }
      if (d.kind === "verified") {
        info.destinationVerified = true; info.reason = "store page verified";
        steps.push({ page: w, note: "Store page shows this exact Sales ID" });
        return { info, page: last, last, stop: null };
      }
    }
    info.reason = "store page not verified";
    steps.push({ page: describeUrl(last.url, salesId), note: "No store page for this Sales ID opened" });
    return { info, page: null, last, stop: { code: "search_not_verified", message: "Clicking the store's name did not open a page labeled with this exact Sales ID. Stopped; nothing else was clicked." } as Stop };
  }

  /** Clicks the verified store page's "Fundraising" menu item once and verifies the Fundraising page it opens. */
  async function openFundraisingMenu(cdp: Cdp, tab: string, salesId: string, from: PageRead, steps: Inspection["steps"]) {
    const where = describeUrl(from.url, salesId);
    const res = sanitizeMenuOpen((await cdp.call("Runtime.evaluate", { expression: fundraisingMenuScript(salesId), returnByValue: true }, tab))?.result?.value);
    const info = { ...res, attempted: true, destination: null as string | null, destinationVerified: false, reason: "" };
    if (!res.clicked) {
      info.reason = res.blocked ?? "not clicked";
      const why = info.reason.replace(/-/g, " ");
      steps.push({ page: where, note: `Fundraising menu not clicked (${why})` });
      return { info, page: null, stop: { code: "path_not_verified", message: `The store page's Fundraising menu item could not be singled out safely (${why}). Nothing was clicked.` } as Stop };
    }
    steps.push({ page: where, note: "Clicked the store page's \"Fundraising\" menu item, once" });
    let last = from;
    for (let k = 0; k < 10; k++) {
      await sleep(k === 0 ? 1500 : 1000);
      last = await read(cdp, tab);
      const w = describeUrl(last.url, salesId);
      info.destination = w;
      const d = checkFundraisingDestination(last, salesId, from.url);
      if (d.kind === "stop") {
        info.reason = d.stop.message;
        steps.push({ page: w, note: "Page after the Fundraising menu not accepted" });
        return { info, page: null, stop: d.stop };
      }
      if (d.kind === "verified") {
        info.destinationVerified = true; info.reason = "fundraising page reached";
        // Read-only: wait (up to ~20s) for Chipply to fill in the page; an unfilled page is still read and then fails the checks.
        for (let j = 0; j < 20 && !reportFilled(last, salesId); j++) {
          await sleep(1000);
          const again = await read(cdp, tab);
          if (checkFundraisingDestination(again, salesId, from.url).kind !== "verified") break;
          last = again;
        }
        return { info, page: last, stop: null };
      }
    }
    info.reason = "fundraising page did not open";
    steps.push({ page: describeUrl(last.url, salesId), note: "The Fundraising page did not open" });
    return { info, page: null, stop: { code: "path_not_verified", message: "Clicking the Fundraising menu item did not open Chipply's Fundraising page. Stopped; nothing else was clicked." } as Stop };
  }

  /** Walks Chipply's normal UI to the Fundraising page for one exact Sales ID. */
  async function walk(cdp: Cdp, tab: string, req: FetchRequest) {
    const steps: Inspection["steps"] = [];
    const chain: string[] = [];
    let nameOnly = 0, offSite = 0;
    let target = PILOT_SIGNIN_URL;
    let last: PageRead | null = null;
    let search: Inspection["search"] = null;
    /** A page already open after the verified selection (read instead of navigating). */
    let landed: PageRead | null = null;
    let survey: SalesReportSurvey | null = null;
    let storeOpenUsed = false;
    let menuUsed = false;
    const stopWith = (stop: Stop) => ({ steps, chain, last, report: null as PageRead | null, summary: null as PageRead | null, storePage: null as PageRead | null, stop, nameOnly, offSite, search, survey });

    for (let i = 0; i < MAX_PAGES; i++) {
      if (landed) { last = landed; landed = null; chain.push(last.url); }
      else {
        await navigate(cdp, tab, target);
        last = await read(cdp, tab);
        chain.push(target, last.url);
      }
      const where = describeUrl(last.url, req.salesId);
      if (!onAllowedHost(last.url)) { steps.push({ page: where, note: "Left the allowlist" }); return stopWith({ code: "unapproved_redirect", message: "The browser ended up outside manage.chipply.com. Stopped without reading it." }); }
      const kind = classify(last);
      if (kind !== "page") {
        steps.push({ page: where, note: kind === "login" ? "Sign-in page" : "Challenge / verification page" });
        return stopWith({ code: "login_challenge", message: kind === "login" ? "Chipply showed its sign-in page, so the saved sign-in did not carry over. Stopped; sign in again." : "Chipply showed a verification or challenge page. Stopped; it is never bypassed." });
      }
      const landedId = eventIdOf(last.url);
      if (i > 0 && landedId !== null && landedId !== req.salesId) {
        steps.push({ page: where, note: "Landed on a page for a different Sales ID" });
        return stopWith({ code: "changed_store", message: "Following the link landed on a page for a different Sales ID. Stopped." });
      }
      if (req.untilStorePage && search?.storeOpen?.destinationVerified) {
        // Download runs stop the walk on the verified store page; the report menus are clicked from there.
        return { ...stopWith({ code: "path_not_verified", message: "" }), stop: null as Stop | null, storePage: last };
      }
      nameOnly += countNameOnlyLinks(last, req.storeName, req.salesId);
      survey = surveySalesReport(survey, last, req.salesId);
      const onReport = new URL(last.url).pathname.toLowerCase() === REPORT_PATH;
      if (onReport) {
        steps.push({ page: where, note: "Fundraising page (site link)" });
        let summary: PageRead | null = null;
        if (!last.lines.some(l => /profit\s*check/i.test(l))) {
          const s = last.links.find(l => onAllowedHost(l.href) && /account\s*summary/i.test(l.text) && eventIdOf(l.href) === req.salesId);
          if (s) {
            const report = last;
            await navigate(cdp, tab, s.href);
            summary = await read(cdp, tab);
            chain.push(s.href, summary.url);
            steps.push({ page: describeUrl(summary.url, req.salesId), note: "Account Summary (site link, notes only)" });
            if (!onAllowedHost(summary.url) || classify(summary) !== "page") summary = null;
            last = report;
          }
        }
        if (req.untilStorePage) return stopWith({ code: "path_not_verified", message: "A site link went straight to the Fundraising page instead of the store page. Stopped; the downloads start from the store page." });
        return { steps, chain, last, report: last, summary, storePage: null as PageRead | null, stop: null as Stop | null, nameOnly, offSite, search, survey };
      }
      const hop = planHop(last, req.salesId, chain);
      offSite += hop.offSiteIgnored;
      if (hop.kind === "stop") {
        // The one approved search step: only from the first signed-in page, only
        // when that page offers no link at all carrying this Sales ID.
        if (hop.stop.code === "path_not_verified" && i === 0 && !search) {
          if (!req.allowSearch) {
            steps.push({ page: where, note: "No link carrying the Sales ID; search step not permitted" });
            return stopWith({ code: "path_not_verified", message: "No site link carrying this exact Sales ID was on the first page, and the store search step is not permitted for this read. Stopped." });
          }
          const r = await searchOnce(cdp, tab, req.salesId, where, req.allowSelect === true, req.allowSelect === true && req.openAfterSelect === true);
          steps.push(...r.steps);
          search = r.search;
          if (r.last) last = r.last;
          if (r.kind === "stop") return stopWith(r.stop);
          if (r.kind === "landed") { landed = r.page; continue; }
          target = r.href;
          continue;
        }
        steps.push({ page: where, note: "No safe next link" });
        if (search?.selection?.destinationVerified && !search.storeOpen && hop.stop.code === "path_not_verified") {
          // Read-only: describe the structure of this store's row on the opened page (nothing clicked).
          const row = sanitizeResultDiagnostics((await cdp.call("Runtime.evaluate", { expression: resultDiagnosticsScript(req.salesId, { listRow: true }), returnByValue: true }, tab))?.result?.value);
          search = { ...search, landedRow: row };
          steps.push({ page: where, note: `This store's row checked without clicking: ${row.rowsWithId} visible row(s), kind ${row.rowKind ?? "unknown"}, ${row.actionableCount} actionable control(s)${row.controlKinds.length ? ` (${row.controlKinds.join(", ")})` : ""}` });
          if (req.openStoreRow === true && !storeOpenUsed) {
            // The separately approved store-open step: click this store's name in its one row, once.
            storeOpenUsed = true;
            const o = await openStore(cdp, tab, req.salesId, last, steps);
            search = { ...search, storeOpen: o.info, ...(o.page ? { storeMenu: surveyStoreMenu(o.page, req.salesId) } : {}) };
            if (o.page) { landed = o.page; continue; }
            if (o.last) last = o.last;
            return stopWith(o.stop!);
          }
        } else if (search?.storeOpen?.destinationVerified && hop.stop.code === "path_not_verified") {
          search = { ...search, storeMenu: surveyStoreMenu(last, req.salesId) };
          if (req.openFundraisingMenu === true && !menuUsed) {
            // The separately approved menu step: click this store page's "Fundraising" item, once.
            menuUsed = true;
            const m = await openFundraisingMenu(cdp, tab, req.salesId, last, steps);
            search = { ...search, menuOpen: m.info };
            if (m.page) { landed = m.page; continue; }
            return stopWith(m.stop!);
          }
        }
        return stopWith(hop.stop);
      }
      steps.push({ page: where, note: `Following ${hop.why}` });
      target = hop.href;
    }
    return stopWith({ code: "path_not_verified", message: `The Fundraising page was not reached within ${MAX_PAGES} pages. Stopped.` });
  }

  // ---------------- Report downloads (Data Export + Account Summary) ----------------

  type Dl = { name: string; host: string; state: "inProgress" | "completed" | "canceled" };
  type DlCtx = { steps: Inspection["steps"]; diagnostics: ReportDownloadResult["diagnostics"]; downloads: Map<string, Dl>; newTabs: string[] };

  async function clickStep(cdp: Cdp, tab: string, expression: string, step: string, ctx: DlCtx): Promise<DownloadStepResult> {
    const r = sanitizeDownloadStep((await cdp.call("Runtime.evaluate", { expression, returnByValue: true }, tab))?.result?.value);
    if (!r.clicked) ctx.diagnostics.push({ step, blocked: r.blocked, matches: r.matches, controls: r.controls, page: r.page });
    return r;
  }

  /** Store page → one report menu item → its verified page. */
  async function openReportPage(cdp: Cdp, tab: string, salesId: string, from: PageRead, kind: ReportKind, ctx: DlCtx): Promise<{ page: PageRead } | { stop: Stop }> {
    const what = REPORT_MENU_LABEL[kind];
    const where = describeUrl(from.url, salesId);
    const r = await clickStep(cdp, tab, storeMenuItemScript(salesId, kind), `menu:${kind}`, ctx);
    if (!r.clicked) {
      const why = (r.blocked ?? "not clicked").replace(/-/g, " ");
      ctx.steps.push({ page: where, note: `${what} menu not clicked (${why})` });
      return { stop: { code: "path_not_verified", message: `The store page's "${what}" menu item could not be singled out safely (${why}). Nothing was clicked.` } };
    }
    ctx.steps.push({ page: where, note: `Clicked the store page's "${what}" menu item, once` });
    let last = from;
    for (let k = 0; k < 15; k++) {
      await sleep(k === 0 ? 1500 : 1000);
      last = await read(cdp, tab);
      const d = checkReportDestination(last, salesId, from.url, kind);
      if (d.kind === "stop") { ctx.steps.push({ page: describeUrl(last.url, salesId), note: `${what} page not accepted` }); return { stop: d.stop }; }
      if (d.kind === "verified") { ctx.steps.push({ page: describeUrl(last.url, salesId), note: `${what} page shows this exact Sales ID` }); return { page: last }; }
    }
    ctx.steps.push({ page: describeUrl(last.url, salesId), note: `The ${what} page did not open` });
    return { stop: { code: "path_not_verified", message: `Clicking "${what}" did not open its page for this Sales ID in this tab. Stopped.` } };
  }

  /** Waits for a download that began after `before` known downloads, until it completes or is canceled. */
  async function awaitDownload(before: Set<string>, what: string, ctx: DlCtx, where: string, startWithinSeconds = 20): Promise<Stop | null> {
    let guid: string | null = null;
    const tabsBefore = ctx.newTabs.length;
    for (let k = 0; k < 240; k++) {
      await sleep(500);
      if (!guid) guid = [...ctx.downloads.keys()].find(g => !before.has(g)) ?? null;
      if (!guid) { if (k >= startWithinSeconds * 2) break; continue; }
      const d = ctx.downloads.get(guid)!;
      if (d.state === "completed") { ctx.steps.push({ page: where, note: `${what} downloaded (from ${d.host})` }); return null; }
      if (d.state === "canceled") {
        ctx.steps.push({ page: where, note: `${what} download was canceled (from ${d.host})` });
        return { code: "provider_policy", message: `The ${what} download was canceled by the browser (source: ${d.host}). If the source is not manage.chipply.com, the browser's site allowlist blocked it.` };
      }
    }
    const opened = ctx.newTabs.slice(tabsBefore);
    ctx.steps.push({ page: where, note: guid ? `${what} download did not finish` : `No ${what} download started within ${startWithinSeconds} seconds${opened.length ? `; a new tab opened instead (${opened.join(", ")}) and was not used` : "; no new tab opened"}` });
    return { code: "missing_report", message: guid ? `The ${what} download did not finish in time. Stopped.` : `Clicking the control did not start a ${what} download. Stopped.` };
  }

  async function downloadWalk(cdp: Cdp, tab: string, req: { salesId: string; storeName: string }, ctx: DlCtx): Promise<Stop | null> {
    const { salesId } = req;
    const w = await walk(cdp, tab, {
      salesId, storeName: req.storeName, mode: "inspect", accountMarker: null, scenario: null,
      allowSearch: true, allowSelect: true, openAfterSelect: true, openStoreRow: true, untilStorePage: true,
    });
    ctx.steps.push(...w.steps);
    if (!w.storePage) return w.stop ?? { code: "path_not_verified", message: "The store page for this Sales ID was not reached. Stopped." };
    const storeUrl = w.storePage.url;

    // 1. Data Export → Export → All Results.
    const de = await openReportPage(cdp, tab, salesId, w.storePage, "data_export", ctx);
    if ("stop" in de) return de.stop;
    const deWhere = describeUrl(de.page.url, salesId);
    // Chipply fills this page after it loads. Nothing is clicked while no control is found,
    // so keep looking for up to ~25 seconds before stopping.
    let exp: DownloadStepResult = { matches: 0, blocked: "no-control", clicked: false, controls: [], page: null };
    for (let k = 0; k < 12; k++) {
      await sleep(k === 0 ? 3000 : 2000);
      exp = sanitizeDownloadStep((await cdp.call("Runtime.evaluate", { expression: exportControlScript(salesId), returnByValue: true }, tab))?.result?.value);
      if (exp.clicked || exp.blocked !== "no-control") break;
    }
    if (!exp.clicked) {
      ctx.diagnostics.push({ step: "export_control", blocked: exp.blocked, matches: exp.matches, controls: exp.controls, page: exp.page });
      const why = (exp.blocked ?? "not clicked").replace(/-/g, " ");
      ctx.steps.push({ page: deWhere, note: `Export control not clicked (${why})` });
      return { code: "path_not_verified", message: `The Data Export page's Export control could not be singled out safely (${why}). Nothing was clicked.` };
    }
    ctx.steps.push({ page: deWhere, note: `Clicked the Data Export page's Export control, once (${exp.controls.join(", ")})` });
    const before1 = new Set(ctx.downloads.keys());
    let choice: DownloadStepResult | null = null;
    for (let k = 0; k < 4; k++) {
      await sleep(800);
      choice = sanitizeDownloadStep((await cdp.call("Runtime.evaluate", { expression: allResultsChoiceScript(salesId), returnByValue: true }, tab))?.result?.value);
      if (choice.clicked || choice.blocked !== "no-choice") break;
    }
    if (!choice?.clicked) {
      const why = (choice?.blocked ?? "not clicked").replace(/-/g, " ");
      ctx.diagnostics.push({ step: "all_results", blocked: choice?.blocked ?? null, matches: choice?.matches ?? 0, controls: choice?.controls ?? [], page: choice?.page ?? null });
      ctx.steps.push({ page: deWhere, note: `"All Results" not clicked (${why})` });
      return { code: "path_not_verified", message: `The Export menu's "All Results" choice could not be singled out safely (${why}). Nothing else was clicked.` };
    }
    ctx.steps.push({ page: deWhere, note: "Chose \"All Results\" in the Export menu, once" });
    const s1 = await awaitDownload(before1, "Data Export", ctx, deWhere);
    if (s1) return s1;

    // 2. Back to the verified store page → Account Summary → its download icon.
    await navigate(cdp, tab, storeUrl);
    let store: PageRead | null = null;
    for (let k = 0; k < 10 && !store; k++) {
      const p = await read(cdp, tab);
      const d = checkStorePageDestination(p, salesId, de.page.url);
      if (d.kind === "stop") { ctx.steps.push({ page: describeUrl(p.url, salesId), note: "Store page not accepted on return" }); return d.stop; }
      if (d.kind === "verified") store = p; else await sleep(1000);
    }
    if (!store) return { code: "path_not_verified", message: "The store page did not show this exact Sales ID when returning to it. Stopped." };
    ctx.steps.push({ page: describeUrl(store.url, salesId), note: "Returned to the store page (same address as before)" });
    const as = await openReportPage(cdp, tab, salesId, store, "account_summary", ctx);
    if ("stop" in as) return as.stop;
    const asWhere = describeUrl(as.page.url, salesId);
    const before2 = new Set(ctx.downloads.keys());
    let dl: DownloadStepResult | null = null;
    for (let k = 0; k < 12; k++) {
      await sleep(k === 0 ? 3000 : 2000);
      dl = sanitizeDownloadStep((await cdp.call("Runtime.evaluate", { expression: summaryDownloadScript(salesId), returnByValue: true }, tab))?.result?.value);
      if (dl.clicked || dl.blocked !== "no-control") break;
    }
    if (!dl?.clicked) {
      const why = (dl?.blocked ?? "not clicked").replace(/-/g, " ");
      ctx.diagnostics.push({ step: "summary_download", blocked: dl?.blocked ?? null, matches: dl?.matches ?? 0, controls: dl?.controls ?? [], page: dl?.page ?? null });
      ctx.steps.push({ page: asWhere, note: `Download arrow not clicked (${why})` });
      return { code: "path_not_verified", message: `The Account Summary's download arrow could not be singled out safely (${why}). Nothing was clicked.` };
    }
    ctx.steps.push({ page: asWhere, note: `Clicked the Account Summary's download arrow, once (${dl.controls.join(", ")})` });
    // Same as Data Export: the arrow opens a small menu; choose "Generate PDF" only.
    let pdf: DownloadStepResult | null = null;
    for (let k = 0; k < 4; k++) {
      await sleep(800);
      pdf = sanitizeDownloadStep((await cdp.call("Runtime.evaluate", { expression: generatePdfChoiceScript(salesId), returnByValue: true }, tab))?.result?.value);
      if (pdf.clicked || pdf.blocked !== "no-choice") break;
    }
    if (!pdf?.clicked) {
      const why = (pdf?.blocked ?? "not clicked").replace(/-/g, " ");
      ctx.diagnostics.push({ step: "summary_pdf", blocked: pdf?.blocked ?? null, matches: pdf?.matches ?? 0, controls: pdf?.controls ?? [], page: pdf?.page ?? null });
      ctx.steps.push({ page: asWhere, note: `"Generate PDF" not clicked (${why})` });
      return { code: "path_not_verified", message: `The Account Summary menu's "Generate PDF" choice could not be singled out safely (${why}). Nothing else was clicked.` };
    }
    ctx.steps.push({ page: asWhere, note: "Chose \"Generate PDF\" in the Account Summary menu, once" });
    const s2 = await awaitDownload(before2, "Account Summary", ctx, asWhere, 60);
    if (s2) {
      // Read-only look at what the page shows now (no clicks), so the next fix is based on evidence.
      const probe = sanitizeDownloadStep((await cdp.call("Runtime.evaluate", { expression: pageProbeScript(salesId), returnByValue: true }, tab).catch(() => null))?.result?.value);
      ctx.diagnostics.push({ step: "after_summary_click", blocked: null, matches: 0, controls: probe.controls, page: probe.page });
    }
    return s2;
  }

  /** Picks exactly one CSV/XLSX and one PDF from the session's downloaded files. */
  function pickFiles(zip: Buffer): { dataExport: DownloadedFile | null; accountSummary: DownloadedFile | null; problem: string | null } {
    const entries = readZipEntries(zip);
    const sheets = entries.filter(e => /\.(csv|xlsx)$/i.test(e.name));
    const pdfs = entries.filter(e => /\.pdf$/i.test(e.name) || e.data.subarray(0, 5).toString("latin1") === "%PDF-");
    if (sheets.length > 1) return { dataExport: null, accountSummary: null, problem: "More than one spreadsheet was downloaded, so the Data Export could not be singled out." };
    if (pdfs.length > 1) return { dataExport: null, accountSummary: null, problem: "More than one PDF was downloaded, so the Account Summary could not be singled out." };
    return { dataExport: sheets[0] ?? null, accountSummary: pdfs[0] ?? null, problem: null };
  }

  const downloader: ReportDownloader = {
    async downloadReports(contextId, req) {
      guard();
      if (!/^\d{5,7}$/.test(req.salesId)) throw new ReportBrowserError("bad_request", "The Sales ID must be 5–7 digits", 400);
      const s = await newSession(reportDownloadSessionBody(contextId));
      const ctx: DlCtx = { steps: [], diagnostics: [], downloads: new Map(), newTabs: [] };
      let stop: Stop | null = null;
      let cdp: Cdp | null = null;
      try {
        const a = await attach(s.connectUrl);
        cdp = a.cdp;
        cdp.onEvent = (method, params) => {
          if (method === "Browser.downloadWillBegin" || method === "Page.downloadWillBegin") {
            const guid = String(params?.guid ?? "");
            if (guid && !ctx.downloads.has(guid)) ctx.downloads.set(guid, { name: String(params?.suggestedFilename ?? "").slice(0, 120), host: downloadHost(params?.url), state: "inProgress" });
          } else if (method === "Browser.downloadProgress" || method === "Page.downloadProgress") {
            const d = ctx.downloads.get(String(params?.guid ?? ""));
            if (d && (params?.state === "completed" || params?.state === "canceled")) d.state = params.state;
          } else if (method === "Target.targetCreated" && params?.targetInfo?.type === "page" && params?.targetInfo?.targetId !== a.targetId) {
            // Noted only (host + path, no query); the Hub never uses or opens other tabs.
            let u = "unknown"; try { const x = new URL(String(params.targetInfo.url || "about:blank")); u = x.protocol === "about:" ? "about:blank" : x.protocol === "blob:" ? "blob (made in the page)" : (x.hostname + x.pathname).slice(0, 80); } catch { /* keep unknown */ }
            if (ctx.newTabs.length < 5) ctx.newTabs.push(u);
          }
        };
        // Browserbase keeps files saved to "downloads" and returns them through its API.
        await cdp.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "downloads", eventsEnabled: true });
        await cdp.call("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
        stop = await withDeadline(downloadWalk(cdp, a.tab, req, ctx), (DOWNLOAD_SESSION_SECONDS - 30) * 1000);
      } catch (e) {
        if (!(e instanceof ReportBrowserError)) throw e;
        stop = { code: "provider_error", message: e.message };
      } finally {
        cdp?.close();
        await bb.release(s.id).catch(() => undefined);
      }
      const base = { sessionId: s.id, steps: ctx.steps, diagnostics: ctx.diagnostics, downloadHosts: [...new Set([...ctx.downloads.values()].map(d => d.host))] };
      if (stop) return { ...base, stop, dataExport: null, accountSummary: null };
      // Files sync to Browserbase shortly after the browser finishes them.
      let picked: ReturnType<typeof pickFiles> = { dataExport: null, accountSummary: null, problem: null };
      for (let k = 0; k < 15; k++) {
        const zip = await bb.downloads(s.id);
        if (zip.length) {
          picked = pickFiles(zip);
          if (picked.problem || (picked.dataExport && picked.accountSummary)) break;
        }
        await sleep(2000);
      }
      if (picked.problem) return { ...base, stop: { code: "ambiguous", message: picked.problem }, dataExport: null, accountSummary: null };
      if (!picked.dataExport || !picked.accountSummary) {
        return { ...base, stop: { code: "missing_report", message: `The browser finished the downloads, but Browserbase did not return ${!picked.dataExport && !picked.accountSummary ? "either file" : !picked.dataExport ? "the Data Export" : "the Account Summary"}. Try again in a few minutes.` }, dataExport: null, accountSummary: null };
      }
      return { ...base, stop: null, dataExport: picked.dataExport, accountSummary: picked.accountSummary };
    },
  };

  return {
    ...downloader,
    mode: "live",
    async browserTime() { guard(); const p = await bb.checkPlan(); return { used: p.browserMinutesUsed, included: p.includedMinutes, plan: p.planName }; },
    async createContext() {
      guard();
      const ctx = await bb.request<{ id?: string }>("POST", "/v1/contexts", {});
      if (!ctx?.id) throw new ReportBrowserError("bad_response", "Browserbase did not create a browser profile", 502);
      return ctx.id;
    },
    async deleteContext(contextId) {
      guard();
      const path = `/v1/contexts/${encodeURIComponent(contextId)}`;
      try { await bb.request("DELETE", path); }
      catch (e) { if (!(e instanceof ReportBrowserError && e.httpStatus === 404)) return { confirmed: false }; }
      // Verify at the provider: the profile must now be gone.
      try { await bb.request("GET", path); return { confirmed: false }; }
      catch (e) { return { confirmed: e instanceof ReportBrowserError && e.httpStatus === 404 }; }
    },
    async startSignIn(contextId) {
      guard();
      const s = await newSession(pilotSignInSessionBody(contextId));
      let cdp: Cdp | null = null;
      try {
        const a = await attach(s.connectUrl);
        cdp = a.cdp;
        const r = await cdp.call("Page.navigate", { url: PILOT_SIGNIN_URL }, a.tab);
        if (r?.errorText) throw new ReportBrowserError("navigation_failed", "Chipply's sign-in page did not load");
        // From here on the Hub sends nothing to this browser; it only holds the connection open.
        const held = cdp;
        held.onClose = () => { if (signIns.get(s.id) === held) signIns.delete(s.id); };
        signIns.set(s.id, held);
        return { sessionId: s.id };
      } catch (e) {
        cdp?.close();
        await bb.release(s.id).catch(() => undefined);
        throw e;
      }
    },
    isSignInOpen(sessionId) { const c = signIns.get(sessionId); return !!c && !c.closed; },
    async takeoverLink(sessionId, ttlSeconds) {
      guard();
      if (!signIns.has(sessionId)) throw new ReportBrowserError("not_active", "The sign-in browser is no longer open", 409);
      const links = await bb.request<{ debuggerFullscreenUrl?: string }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/debug?expiresIn=${ttlSeconds}`);
      if (!links?.debuggerFullscreenUrl || !/^https:\/\//.test(links.debuggerFullscreenUrl)) throw new ReportBrowserError("bad_response", "Browserbase did not return a takeover link", 502);
      return links.debuggerFullscreenUrl;
    },
    async closeSignIn(sessionId) {
      const c = signIns.get(sessionId);
      signIns.delete(sessionId);
      c?.close();
      try { await bb.release(sessionId); } catch { /* may already be over */ }
      return { ended: await waitEnded(sessionId) };
    },
    async fetchReport(contextId, req) {
      guard();
      const s = await newSession(pilotFetchSessionBody(contextId));
      let cdp: Cdp | null = null;
      try {
        const a = await attach(s.connectUrl);
        cdp = a.cdp;
        const run = withDeadline(walk(cdp, a.tab, req), (FETCH_SESSION_SECONDS - 15) * 1000);
        const w = await run;
        let parsed: ParsedReport | null = null;
        let snapshot: PageSnapshot | null = null;
        if (w.report) {
          parsed = parseReport(w.report, w.summary, { storeName: req.storeName, accountMarker: req.accountMarker });
          snapshot = toSnapshot(w.chain, w.report, parsed);
        }
        const inspection = buildInspection({
          salesId: req.salesId, steps: w.steps, last: w.report ?? w.last, reached: !!w.report, parsed, stop: w.stop,
          nameOnly: w.nameOnly, offSite: w.offSite, search: w.search, salesReportSurvey: w.survey,
        });
        return { sessionId: s.id, snapshot, inspection };
      } finally {
        cdp?.close();
        await bb.release(s.id).catch(() => undefined);
      }
    },
  };
}

async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new ReportBrowserError("timeout", "The read session ran out of time")), ms); })]);
  } finally { if (t) clearTimeout(t); }
}
