import { createBrowserbaseClient, ReportBrowserError, scrub, type CdpSocket, type OpenSocket } from "./browserbase";
import type { Stop } from "./chipplyReportCheck";
import {
  buildInspection, checkSelectionDestination, checkStorePageDestination, sanitizeStoreOpen, storeOpenScript, checkFundraisingDestination, reportFilled, fundraisingMenuScript, sanitizeMenuOpen, surveyStoreMenu, classify, countNameOnlyLinks, describeUrl, eventIdOf, FOCUS_SEARCH_SCRIPT, onAllowedHost, parseReport, planHop, planSearchResult,
  READ_PAGE_SCRIPT, READY_SCRIPT, REPORT_PATH, surveySalesReport, type SalesReportSurvey, resultDiagnosticsScript, resultSelectScript, resultSelectionVerdict, sanitizeSelectResult, selectionAllowedVerdict, sanitizeResultDiagnostics, sanitizeSearchDiagnostics, SEARCH_CONTROL_LABEL, SEARCH_FIELD_LABEL, searchBlocker, toSnapshot, type Inspection, type PageRead, type ParsedReport,
} from "./chipplyReportPage";
import {
  FETCH_SESSION_SECONDS, PILOT_SIGNIN_URL, pilotFetchSessionBody, pilotSignInSessionBody,
  type FetchRequest, type PageSnapshot, type PilotProvider,
} from "./chipplyReportProvider";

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
  constructor(private socket: CdpSocket) {
    socket.onMessage((d) => {
      try { const m = JSON.parse(d); if (typeof m.id === "number") { this.pending.get(m.id)?.(m); this.pending.delete(m.id); } } catch { /* not JSON */ }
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
  sleep?: (ms: number) => Promise<void>;
}

export function createLiveChipplyReportProvider(deps: LiveProviderDeps): PilotProvider {
  const bb = createBrowserbaseClient({ apiKey: deps.apiKey, fetch: deps.fetch, openSocket: deps.openSocket, isDeployment: deps.isDeployment });
  const sleep = deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
  const signIns = new Map<string, Cdp>();
  const guard = () => {
    if (deps.isDeployment) throw new ReportBrowserError("unavailable", "Not available outside development", 404);
    if (!deps.apiKey) throw new ReportBrowserError("not_configured", "BROWSERBASE_API_KEY is not set in development Secrets");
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
    return { cdp, tab: tab as string };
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
    const stopWith = (stop: Stop) => ({ steps, chain, last, report: null as PageRead | null, summary: null as PageRead | null, stop, nameOnly, offSite, search, survey });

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
        return { steps, chain, last, report: last, summary, stop: null as Stop | null, nameOnly, offSite, search, survey };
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

  return {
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
