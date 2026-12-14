import { checkSnapshot } from "../src/lib/finance/reportBrowser/chipplyReportCheck";
// Fake-only tests for the LIVE saved-session Chipply report provider.
// Browserbase and the browser are both fakes: no network, no real browser, no Chipply.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CdpSocket } from "../src/lib/finance/reportBrowser/browserbase";
import { createLiveChipplyReportProvider } from "../src/lib/finance/reportBrowser/chipplyReportLive";
import { parseReport, toSnapshot, reportFilled, checkSelectionDestination, checkStorePageDestination, isStoreOpenScript, storeOpenScript, isMenuOpenScript, fundraisingMenuScript, checkFundraisingDestination, surveyStoreMenu, isResultSelectScript, SELECTABLE_RESULT_CONTROLS, resultSelectScript, selectionAllowedVerdict } from "../src/lib/finance/reportBrowser/chipplyReportPage";
import { describeUrl, FOCUS_SEARCH_SCRIPT, isResultDiagnosticsScript, planHop, resultDiagnosticsScript, resultSelectionVerdict, sanitizeResultDiagnostics, READ_PAGE_SCRIPT, READY_SCRIPT, sanitizeSearchDiagnostics, searchBlocker, type PageRead } from "../src/lib/finance/reportBrowser/chipplyReportPage";
import { createChipplyReportPilot, type PilotRecord } from "../src/lib/finance/reportBrowser/chipplyReportPilot";
import { createSyntheticPilotProvider } from "../src/lib/finance/reportBrowser/chipplyReportProvider";
import { downloadStepOf, isDownloadStepScript } from "../src/lib/finance/reportBrowser/chipplyDownloadPage";

const KEY = "bb_live_FAKEKEY_000000000000000000";
const SID = "123456";
const STORE = "Lincoln Spirit Wear";
const V = "SECRETV9zz";
const M = "https://manage.chipply.com";
const A = "admin-a@mintprintworks.com";

const page = (url: string, p: Partial<PageRead> = {}): PageRead => ({ url, title: "Chipply", lines: [], headings: [], links: [], passwordFields: 0, challenge: false, ...p });

function site(over: { root?: Partial<PageRead>; report?: Partial<PageRead>; reportsLinks?: PageRead["links"] } = {}) {
  const fund = `${M}/ng/fundraising.html?eventid=${SID}&v=${V}`;
  const pages: Record<string, PageRead> = {
    [`${M}/`]: page(`${M}/`, {
      lines: ["Mint Printworks", "Stores"], headings: ["Mint Printworks"],
      links: [
        { href: `${M}/ng/store.html?eventid=${SID}`, text: STORE },
        { href: `${M}/ng/store.html?eventid=999999`, text: `${STORE} 2025` },
        { href: `${M}/ng/storeEdit.html?eventid=${SID}`, text: "Edit" },
        { href: "https://help.example.com/x", text: "Help" },
      ],
      ...over.root,
    }),
    [`${M}/ng/store.html?eventid=${SID}`]: page(`${M}/ng/store.html?eventid=${SID}`, {
      lines: [STORE], links: [{ href: `${M}/ng/reports.html?eventid=${SID}`, text: "Reports" }],
    }),
    [`${M}/ng/reports.html?eventid=${SID}`]: page(`${M}/ng/reports.html?eventid=${SID}`, {
      lines: ["Reports"], links: over.reportsLinks ?? [{ href: fund, text: "Fundraising" }, { href: `${M}/ng/sales.html?eventid=${SID}&v=${V}`, text: "Sales" }],
    }),
    [fund]: page(fund, {
      title: "Fundraising", headings: ["Mint Printworks", STORE, "Fundraising Report"],
      lines: ["Mint Printworks", STORE, `Sales ID: ${SID}`, "Status: Finalized 11/22/2026", "Total Fundraising $1,234.50", "Organization Fees", "$0.00", "PROFIT CHECK", "Make check payable to Lincoln Boosters"],
      ...over.report,
    }),
  };
  return pages;
}

type Field = Record<string, unknown>;
/** fields[url] = what the focus script finds; results[url] = page read after digits are typed there. */
type Select = { value: Field; goTo?: string; download?: { url: string; name: string; state?: "completed" | "canceled" } };
function fakeBrowser(pages: Record<string, PageRead>, fields: Record<string, Field> = {}, results: Record<string, PageRead | ((text: string) => PageRead)> = {}, rows: Record<string, Field> = {}, selects: Record<string, Select> = {}) {
  const sent: Array<{ method: string; params: any }> = [];
  const sockets: Array<{ fail: () => void; closed: boolean }> = [];
  const open = (_url: string): CdpSocket => {
    let onMsg: (d: string) => void = () => {}; let onErr: () => void = () => {};
    let current = "about:blank";
    let typed: string | null = null;
    const s = { fail: () => onErr(), closed: false };
    sockets.push(s);
    return {
      opened: Promise.resolve(),
      send(d) {
        const m = JSON.parse(d); sent.push({ method: m.method, params: m.params });
        let result: any = {};
        if (m.method === "Target.getTargets") result = { targetInfos: [{ type: "page", targetId: "t1" }] };
        else if (m.method === "Target.attachToTarget") result = { sessionId: "tab1" };
        else if (m.method === "Page.navigate") { current = m.params.url; typed = null; }
        else if (m.method === "Input.insertText") typed = m.params.text;
        else if (m.method === "Runtime.evaluate") {
          const res = results[current];
          const p = typed !== null && res ? (typeof res === "function" ? res(typed) : res) : (pages[current] ?? page(current, { lines: ["Not found"] }));
          const ex = m.params.expression;
          if (isDownloadStepScript(ex)) {
            const sel = selects[`${downloadStepOf(ex)}@${current}`] ?? { value: {} };
            result = { result: { value: sel.value } };
            if (sel.value.clicked === true && sel.goTo) { current = sel.goTo; typed = null; }
            queueMicrotask(() => onMsg(JSON.stringify({ id: m.id, result })));
            if (sel.value.clicked === true && sel.download) {
              const guid = `g${sent.length}`; const dl = sel.download;
              queueMicrotask(() => onMsg(JSON.stringify({ method: "Browser.downloadWillBegin", params: { guid, url: dl.url, suggestedFilename: dl.name } })));
              queueMicrotask(() => onMsg(JSON.stringify({ method: "Browser.downloadProgress", params: { guid, state: dl.state ?? "completed" } })));
            }
            return;
          }
          if (isResultSelectScript(ex) || isStoreOpenScript(ex) || isMenuOpenScript(ex)) {
            const sel = (isStoreOpenScript(ex) ? selects[`store:${current}`] : isMenuOpenScript(ex) ? selects[`menu:${current}`] : selects[current]) ?? { value: {} };
            result = { result: { value: sel.value } };
            if (sel.value.clicked === true && sel.goTo) { current = sel.goTo; typed = null; }
            queueMicrotask(() => onMsg(JSON.stringify({ id: m.id, result })));
            return;
          }
          result = { result: { value: ex === READY_SCRIPT ? "complete|100" : ex === FOCUS_SEARCH_SCRIPT ? (fields[current] ?? {}) : isResultDiagnosticsScript(ex) ? (rows[current] ?? {}) : p } };
        }
        queueMicrotask(() => onMsg(JSON.stringify({ id: m.id, result })));
      },
      close() { s.closed = true; }, onMessage(fn) { onMsg = fn; }, onError(fn) { onErr = fn; },
    };
  };
  return { open, sent, sockets };
}

function fakeApi(opts: { contextStillThere?: boolean; zip?: Buffer } = {}) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const contexts = new Set<string>(); let n = 0;
  const sessions = new Map<string, string>();
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const path = input.replace("https://api.browserbase.com", "");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body });
    const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (path === "/v1/projects") return json(200, [{ id: "proj1", concurrency: 3 }]);
    if (path === "/v1/projects/proj1/usage") return json(200, { browserMinutes: 2 });
    if (path === "/v1/contexts" && method === "POST") { const id = `ctx_${++n}abcdef`; contexts.add(id); return json(201, { id }); }
    const c = path.match(/^\/v1\/contexts\/([^/?]+)$/);
    if (c) {
      if (method === "DELETE") { if (!opts.contextStillThere) contexts.delete(c[1]); return new Response(null, { status: 204 }); }
      return contexts.has(c[1]) ? json(200, { id: c[1] }) : json(404, {});
    }
    if (path === "/v1/sessions" && method === "POST") { const id = `sess_${++n}xyz789`; sessions.set(id, "RUNNING"); return json(201, { id, projectId: "proj1", connectUrl: `wss://connect.invalid/?signingKey=SIGNKEY${n}` }); }
    if (/^\/v1\/sessions\/[^/?]+\/downloads$/.test(path)) return opts.zip ? new Response(new Uint8Array(opts.zip), { status: 200 }) : new Response(null, { status: 404 });
    const s = path.match(/^\/v1\/sessions\/([^/?]+)(\/debug)?/);
    if (s) {
      if (s[2]) return json(200, { debuggerFullscreenUrl: `https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=TAKEOVER${s[1]}` });
      if (method === "POST") { sessions.set(s[1], "COMPLETED"); return json(200, {}); }
      return json(200, { status: sessions.get(s[1]) ?? "COMPLETED" });
    }
    return json(404, {});
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, contexts };
}

function setup(o: { pages?: Record<string, PageRead>; api?: ReturnType<typeof fakeApi>; fields?: Record<string, Field>; results?: Record<string, PageRead | ((t: string) => PageRead)>; rows?: Record<string, Field>; selects?: Record<string, Select> } = {}) {
  const api = o.api ?? fakeApi();
  const browser = fakeBrowser(o.pages ?? site(), o.fields, o.results, o.rows, o.selects);
  const live = createLiveChipplyReportProvider({ apiKey: KEY, fetch: api.fetchImpl, openSocket: browser.open, sleep: async () => {} });
  let saved: PilotRecord | null = null;
  const events: string[] = [];
  const t = { now: new Date("2026-12-04T15:00:00Z") };
  const pilot = createChipplyReportPilot({
    provider: createSyntheticPilotProvider({ stores: [] }), live,
    store: { load: async () => (saved ? structuredClone(saved) : null), save: async (r) => { saved = structuredClone(r); } },
    stores: async () => [],
    liveStores: async () => [{ storeId: "st1", salesId: SID, storeName: STORE }],
    now: () => t.now, onEvent: (k) => events.push(k),
  });
  return { api, browser, live, pilot, events, t, saved: () => saved };
}

async function signedIn(env: ReturnType<typeof setup>, o: { allowSearch?: boolean } = {}) {
  await env.pilot.setEnabled(A, true, "live");
  await env.pilot.giveConsent(A, { storeId: "st1", salesId: SID, acknowledged: true });
  if (o.allowSearch !== false) await env.pilot.allowSearchStep(A, { acknowledged: true });
  await env.pilot.createProfile(A);
  const s = await env.pilot.startSignIn(A);
  await env.pilot.finishSignIn(A);
  return s;
}

test("live mode is explicit, off by default and unavailable without a provider", async () => {
  const env = setup();
  const st = await env.pilot.status(A);
  assert.equal(st.enabled, false); assert.equal(st.mode, "synthetic"); assert.equal(st.liveAvailable, true);
  assert.equal(env.api.calls.length, 0, "nothing contacts Browserbase before an admin acts");
  const none = createChipplyReportPilot({ provider: createSyntheticPilotProvider({ stores: [] }), store: { load: async () => null, save: async () => {} }, stores: async () => [] });
  await assert.rejects(none.setEnabled(A, true, "live"), /not available/);
});

test("sign-in session: persisted dedicated profile, Chipply only, Hub only opens the front page; link goes to the starter only", async () => {
  const env = setup();
  const s = await signedIn(env);
  const create = env.api.calls.filter(c => c.path === "/v1/sessions" && c.method === "POST");
  assert.equal(create.length, 1);
  const b = create[0].body;
  assert.equal(b.browserSettings.context.persist, true);
  assert.deepEqual(b.browserSettings.allowedDomains, ["manage.chipply.com"]);
  assert.equal(b.browserSettings.recordSession, false); assert.equal(b.browserSettings.logSession, false); assert.equal(b.browserSettings.solveCaptchas, false);
  assert.equal(b.keepAlive, false); assert.equal(b.proxies, false);
  const navs = env.browser.sent.filter(m => m.method === "Page.navigate");
  assert.deepEqual(navs.map(n => n.params.url), ["https://manage.chipply.com/"]);
  assert.ok(!env.browser.sent.some(m => /^(Input|Network|Storage|Runtime)\./.test(m.method)), "sign-in browser receives no typing, cookie, storage or script command");
  assert.match(String(s.takeover.url), /^https:\/\//);
  await assert.rejects(env.pilot.reissueLink("admin-b@mintprintworks.com"), /not_active|No sign-in/);
  const stored = JSON.stringify(env.saved());
  assert.doesNotMatch(stored, /TAKEOVER|SIGNKEY|bb_live/);
  assert.equal(env.browser.sockets[0].closed, true, "Finish released the sign-in connection");
});

test("inspection follows only site links carrying the exact Sales ID, ignores name-only/off-site/action links and never stores v", async () => {
  const env = setup();
  await signedIn(env);
  await assert.rejects(env.pilot.fetchReport(A, { salesId: SID }), /inspection/, "extraction refused before an approved inspection");
  const out: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(out.inspected, true);
  const ins = out.inspection.result;
  assert.equal(ins.reachedReport, true); assert.equal(ins.stop, null);
  assert.deepEqual(ins.parsed.salesIds, [SID]);
  assert.equal(ins.parsed.status, "finalized"); assert.equal(ins.parsed.fundraisingTotal, "1234.50");
  assert.equal(ins.nameOnlyLinksIgnored, 1); assert.equal(ins.offSiteLinksIgnored, 1);
  const navs = env.browser.sent.filter(m => m.method === "Page.navigate").map(n => n.params.url);
  assert.ok(!navs.some(u => /999999|storeEdit|help\.example|sales\.html/.test(u)), "never followed name-only, action, off-site or other report links");
  assert.equal(navs.filter(u => u.includes("fundraising.html")).length, 1);
  const fetchBody = env.api.calls.filter(c => c.path === "/v1/sessions" && c.method === "POST")[1].body;
  assert.equal(fetchBody.browserSettings.context.persist, false);
  assert.ok(!env.api.calls.some(c => c.path.endsWith("/debug") && c !== env.api.calls.find(x => x.path.endsWith("/debug"))), "no live view for the read session");
  const stored = JSON.stringify(env.saved());
  assert.doesNotMatch(stored, new RegExp(V), "the site's v value is never stored");
  assert.match(stored, /fundraising\.html\?eventid=123456&v=…/);
  const evals = env.browser.sent.filter(m => m.method === "Runtime.evaluate").map(m => m.params.expression);
  assert.ok(evals.every(e => e === READ_PAGE_SCRIPT || e === READY_SCRIPT), "only the read-only scripts run");
  assert.ok(!env.browser.sent.some(m => /^(Input|Network|Storage)\./.test(m.method)));
});

test("approval needs the tick (no dealer/account name: Chipply never shows one); then extraction stages a draft with source path", async () => {
  const env = setup();
  await signedIn(env);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  await assert.rejects(env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: false }), /Tick/);
  await assert.rejects(env.pilot.approveInspection("admin-b@mintprintworks.com", { accountMarker: "Mint Printworks", confirmed: true }), /another admin/);
  await env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true });
  const out: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(out.ok, true, JSON.stringify(out.stop));
  assert.equal(out.draft.report.fundraisingTotal, "1234.50");
  assert.equal(out.draft.source.mode, "live");
  assert.match(out.draft.source.path, /fundraising\.html/);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(V));
  assert.equal(out.draft.closeEmailAmountUsed, false); assert.equal(out.draft.paymentStaged, false);
  assert.match(out.draft.payeeNotes.text, /PROFIT CHECK/);
});

test("wrong account, draft report and ambiguous links stop without staging", async () => {
  // No dealer/account-name check (Tyler, 2026-12-11): another dealer line on a later read does not matter by itself.
  const pages = site();
  const env = setup({ pages });
  await signedIn(env);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  await env.pilot.approveInspection(A, { confirmed: true });
  const fund = Object.keys(pages).find(k => k.includes("fundraising"))!;
  pages[fund] = { ...site()[fund], lines: site()[fund].lines.map(l => l.startsWith("Status") ? "Status: Not finalized" : l) };
  const draft: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(draft.stop.code, "not_finalized");

  const amb = setup({ pages: site({ reportsLinks: [
    { href: `${M}/ng/fundraising.html?eventid=${SID}&v=a1`, text: "Fundraising" },
    { href: `${M}/ng/fundraising.html?eventid=${SID}&v=b2`, text: "Fundraising (old)" },
  ] }) });
  await signedIn(amb);
  const r: any = await amb.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "ambiguous");
  assert.equal(r.inspection.result.reachedReport, false);
});

test("no site link with the Sales ID and no search field: stops without guessing an address or typing", async () => {
  const env = setup({ pages: site({ root: { links: [{ href: `${M}/ng/store.html?eventid=999999`, text: STORE }] } }) });
  await signedIn(env);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "search_not_verified");
  assert.ok(!env.browser.sent.some(m => m.method.startsWith("Input.")), "nothing typed");
  assert.equal(r.inspection.result.nameOnlyLinksIgnored, 1);
  const navs = env.browser.sent.filter(m => m.method === "Page.navigate").map(n => n.params.url);
  assert.ok(!navs.some(u => /fundraising|999999/.test(u)));
});

test("sign-in page or challenge stops, and the saved sign-in is marked as not working", async () => {
  for (const root of [{ passwordFields: 1, lines: ["Sign in"] }, { challenge: true, lines: ["Checking your browser"] }, { lines: ["Enter the verification code we sent"] }]) {
    const env = setup({ pages: site({ root }) });
    await signedIn(env);
    const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
    assert.equal(r.inspection.result.stop.code, "login_challenge");
    assert.equal(env.browser.sent.filter(m => m.method === "Page.navigate").length, 2, "nothing after the front page");
    await assert.rejects(env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" }), /Sign in once/);
  }
});

test("page logic: off-site and http links are never followed; v is redacted in descriptions", () => {
  const p = page(`${M}/`, { links: [
    { href: `http://manage.chipply.com/ng/fundraising.html?eventid=${SID}`, text: "Fundraising" },
    { href: `https://manage.chipply.com.evil.test/ng/fundraising.html?eventid=${SID}`, text: "Fundraising" },
  ] });
  const h = planHop(p, SID, []);
  assert.equal(h.kind, "stop"); assert.equal(h.offSiteIgnored, 2);
  assert.equal(describeUrl(`${M}/ng/fundraising.html?eventid=${SID}&v=${V}`, SID), `manage.chipply.com/ng/fundraising.html?eventid=${SID}&v=…`);
  assert.equal(describeUrl(`${M}/ng/fundraising.html?eventid=777777`, SID), "manage.chipply.com/ng/fundraising.html?eventid=…");
});

test("disconnect deletes the profile at Browserbase and verifies it is gone; unconfirmed deletes stay pending and are retried", async () => {
  const env = setup();
  await signedIn(env);
  const st: any = await env.pilot.disconnect(A);
  assert.equal(env.api.contexts.size, 0);
  assert.deepEqual(st.pendingDeletes, []);
  assert.ok(env.api.calls.some(c => c.method === "DELETE" && c.path.startsWith("/v1/contexts/")));
  assert.ok(env.api.calls.some(c => c.method === "GET" && c.path.startsWith("/v1/contexts/")), "deletion verified with a follow-up read");

  const api = fakeApi({ contextStillThere: true });
  const env2 = setup({ api });
  await signedIn(env2);
  const st2: any = await env2.pilot.disconnect(A);
  assert.equal(st2.pendingDeletes.length, 1);
  assert.match(JSON.stringify(st2.events), /NOT yet confirmed/);
  const before = api.calls.filter(c => c.method === "DELETE").length;
  await env2.pilot.status(A);
  assert.equal(api.calls.filter(c => c.method === "DELETE").length, before, "retry is throttled");
  env2.t.now = new Date(env2.t.now.getTime() + 2 * 60_000);
  await env2.pilot.status(A);
  assert.equal(api.calls.filter(c => c.method === "DELETE").length, before + 1, "retried later");
});

test("a dropped sign-in connection (e.g. Hub restart) deletes the profile", async () => {
  const env = setup();
  await env.pilot.setEnabled(A, true, "live");
  await env.pilot.giveConsent(A, { storeId: "st1", salesId: SID, acknowledged: true });
  await env.pilot.createProfile(A);
  await env.pilot.startSignIn(A);
  env.browser.sockets[0].fail();
  const st: any = await env.pilot.status(A);
  assert.equal(st.profile, null); assert.equal(st.signIn, null);
  assert.equal(env.api.contexts.size, 0);
  assert.match(JSON.stringify(st.events), /connection ended/);
});

test("status and events never contain the key, connect URL, takeover link, page v value or cookies", async () => {
  const env = setup();
  await signedIn(env);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const all = JSON.stringify([await env.pilot.status(A), env.events, env.saved()]);
  assert.doesNotMatch(all, /bb_live|SIGNKEY|TAKEOVERsess|wss:|SECRETV9|set-cookie|cookie=/);
  assert.ok(env.events.every(e => /^chipply_report_[a-z_]+$/.test(e)));
});

test("source: scripts never touch cookies, storage or field values; the only input is one Input.insertText of the Sales ID", () => {
  for (const sc of [READ_PAGE_SCRIPT, FOCUS_SEARCH_SCRIPT, resultDiagnosticsScript(SID)]) {
    assert.doesNotMatch(sc, /cookie|localStorage|sessionStorage|indexedDB|\.value\b|\.click|dispatchEvent|submit|requestSubmit|keydown|keypress|fetch\(|XMLHttpRequest/i);
  }
  const sel = resultSelectScript(SID);
  assert.equal(sel.match(/\.click\(/g)?.length, 1, "the select script has exactly one click");
  assert.doesNotMatch(sel, /cookie|localStorage|sessionStorage|indexedDB|\.value\b|dispatchEvent|submit|requestSubmit|keydown|keypress|fetch\(|XMLHttpRequest|\.focus\(/i);
  const liveSrc = readFileSync("src/lib/finance/reportBrowser/chipplyReportLive.ts", "utf8");
  assert.equal(liveSrc.match(/"Input\./g)?.length, 1, "exactly one input command in the live provider");
  assert.match(liveSrc, /cdp\.call\("Input\.insertText", \{ text: salesId \}, tab\)/);
  assert.match(liveSrc, /if \(!\/\^\\d\{5,7\}\$\/\.test\(salesId\)\)/, "digits checked before typing");
  for (const f of ["src/lib/finance/reportBrowser/chipplyReportLive.ts", "src/lib/finance/reportBrowser/chipplyReportPage.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /getCookies|setCookie|Network\.|Storage\.|Input\.(?!insertText)|dispatchKeyEvent|dispatchMouseEvent|DOM\.|password\s*[:=]/, f);
    assert.doesNotMatch(src, /from\s+"[^"]*(quickbooks|missive|printavo)[^"]*"/i, f);
    assert.doesNotMatch(src, /logger|console\./, `${f} logs nothing`);
    assert.doesNotMatch(src, /api\.browserbase\.com|fetch\(\s*["'`]https/i, `${f} uses the shared client only`);
  }
});


// ── The one approved search step ("Find a store or batch", verified by Tyler) ──
// Addresses below are fixtures only; production code never names a route.
const DASH = `${M}/ng/account-dashboard.html?tok=QVALUE1`;
const ROOT = `${M}/`; // fake browser keys typing by the navigated address
const STORE_URL = `${M}/ng/store.html?eventid=${SID}`;
const OK_FIELD = { headingsFound: 1, containerIsolated: true, foreignHeadingsInContainer: 0, controlTextSeen: true, visibleEligible: 1, labelMatched: 1,
  categories: { "combobox-input": { visible: 1, hidden: 0 } }, labelSources: ["visible-text"], emptyConfirmed: true, focused: true };
function dash(links: PageRead["links"] = [{ href: `${M}/ng/store.html?eventid=999999`, text: STORE }]) {
  const pages = site();
  pages[`${M}/`] = page(DASH, { lines: ["Mint Printworks", "Dashboard"], headings: ["Mint Printworks"], links });
  pages[DASH] = pages[`${M}/`];
  return pages;
}
const resultsPage = (links: PageRead["links"], lines: string[] = []) => page(DASH, { lines: ["Mint Printworks", ...lines], headings: ["Mint Printworks"], links });
const goodResults = (t: string) => resultsPage(t === SID ? [
  { href: STORE_URL, text: `${SID} – ${STORE}` },
  { href: `${M}/ng/store.html?eventid=5534981`, text: `5534981 – Other store` },
] : []);
const navsOf = (env: ReturnType<typeof setup>) => env.browser.sent.filter(m => m.method === "Page.navigate").map(n => n.params.url as string);
const inputs = (env: ReturnType<typeof setup>) => env.browser.sent.filter(m => m.method.startsWith("Input."));

test("search step: needs its own permission from the consenting admin before the next live inspection", async () => {
  const env = setup({ pages: dash(), fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: goodResults } });
  await signedIn(env, { allowSearch: false });
  const sessionsBefore = env.api.calls.filter(c => c.path === "/v1/sessions" && c.method === "POST").length;
  await assert.rejects(env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" }), /search step/);
  assert.equal(env.api.calls.filter(c => c.path === "/v1/sessions" && c.method === "POST").length, sessionsBefore, "no session opened");
  await assert.rejects(env.pilot.allowSearchStep(A, { acknowledged: false }), /Tick/);
  await assert.rejects(env.pilot.allowSearchStep("admin-b@mintprintworks.com", { acknowledged: true }), /another admin|Only the admin/);
  const st: any = await env.pilot.allowSearchStep(A, { acknowledged: true });
  assert.equal(st.searchStep.allowed, true); assert.equal(st.searchStep.label, "Find a store or batch");
  assert.match(st.searchStep.description, /No Enter, no click, no form submit/);
  // A new consent (even same admin) needs the permission again.
  env.t.now = new Date(env.t.now.getTime() + 1000);
  await env.pilot.disconnect(A);
  const after: any = await env.pilot.status(A);
  assert.equal(after.searchStep.allowed, false);
});

test("search step: types only the digits into the one verified field, opens only the single exact-ID result, then store → Reports → Fundraising", async () => {
  const env = setup({ pages: dash(), fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: goodResults } });
  await signedIn(env);
  const out: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = out.inspection.result;
  assert.equal(ins.reachedReport, true, JSON.stringify(ins.stop));
  assert.equal(ins.search.typedSalesId, SID); assert.equal(ins.search.otherResultsIgnored, 1);
  assert.equal(ins.search.diagnostics.labelMatched, 1); assert.deepEqual(ins.search.diagnostics.labelSources, ["visible-text"]);
  assert.deepEqual(inputs(env).map(m => [m.method, m.params.text]), [["Input.insertText", SID]], "exactly one insertText of the Sales ID");
  assert.ok(!env.browser.sent.some(m => /^(DOM|Input\.dispatch)/.test(m.method)), "no clicks, keys or DOM edits");
  const navs = navsOf(env);
  assert.ok(!navs.some(u => /5534981|999999|storeEdit/.test(u)), "never opened other results, name-only or action links");
  assert.equal(navs[2], STORE_URL);
  assert.doesNotMatch(JSON.stringify(env.saved()), /QVALUE1|SECRETV9|5534981|Other store/, "no query values or other stores stored");
  await env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true });
  assert.equal(env.saved()!.approval!.usedSearch, true);
  const ok: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(ok.ok, true, JSON.stringify(ok.stop));
  assert.equal(inputs(env).length, 2, "the approved read repeats the same one search");
});

test("search step: field missing, duplicated, not empty or not focusable → stop without typing", async () => {
  for (const [field, code] of [
    [{}, "search_not_verified"],
    [{ ...OK_FIELD, headingsFound: 0 }, "search_not_verified"],
    [{ ...OK_FIELD, headingsFound: 2 }, "ambiguous"],
    [{ ...OK_FIELD, containerIsolated: false, foreignHeadingsInContainer: 1 }, "search_not_verified"],
    [{ ...OK_FIELD, labelMatched: 0 }, "search_not_verified"],
    [{ ...OK_FIELD, labelMatched: 2 }, "ambiguous"],
    [{ ...OK_FIELD, emptyConfirmed: false }, "search_not_verified"],
    [{ ...OK_FIELD, focused: false }, "search_not_verified"],
    [{ ...OK_FIELD, headingsFound: "1", focused: "true", leaked: "<input value=secret>" }, "search_not_verified"],
  ] as const) {
    const env = setup({ pages: dash(), fields: { [ROOT]: field }, results: { [ROOT]: goodResults } });
    await signedIn(env);
    const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
    assert.equal(r.inspection.result.stop.code, code);
    assert.equal(inputs(env).length, 0, `nothing typed (${JSON.stringify(field)})`);
    assert.equal(navsOf(env).length, 2, "only the front page was opened");
    const diag = r.inspection.result.search?.diagnostics;
    assert.ok(diag, "sanitized diagnostics returned"); assert.equal(r.inspection.result.search.typedSalesId, null);
    assert.doesNotMatch(JSON.stringify(env.saved()), /leaked|<input|secret/i, "only fixed diagnostic fields are kept");
  }
});

test("search step: ambiguous, name-only, other-ID, non-link or off-site results stop", async () => {
  const cases: Array<[PageRead, string]> = [
    [resultsPage([{ href: STORE_URL, text: STORE }, { href: `${STORE_URL}&row=2`, text: `${STORE} (2)` }]), "ambiguous"],
    [resultsPage([{ href: `${M}/ng/store.html?eventid=999999`, text: STORE }, { href: `${M}/ng/store.html?name=x`, text: `${SID} ${STORE}` }]), "search_not_verified"],
    [resultsPage([], [`${SID} – ${STORE}`]), "search_not_verified"],
    [page("https://evil.example/landing", { lines: ["x"] }), "unapproved_redirect"],
    [resultsPage([], ["Sign in", "Enter the verification code we sent"]), "login_challenge"],
  ];
  for (const [res, code] of cases) {
    const env = setup({ pages: dash(), fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: res } });
    await signedIn(env);
    const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
    assert.equal(r.inspection.result.stop.code, code, JSON.stringify(r.inspection.result.steps));
    assert.equal(r.inspection.result.reachedReport, false);
    assert.equal(navsOf(env).length, 2, `no result opened (${code})`);
    assert.equal(inputs(env).length, 1);
    await assert.rejects(env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true }), /cannot be approved/);
  }
});

test("search step: a result that lands on another store, or a report for another ID, stops", async () => {
  const pages = dash();
  pages[STORE_URL] = page(`${M}/ng/store.html?eventid=777777`, { lines: ["Other"] });
  const env = setup({ pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: goodResults } });
  await signedIn(env);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "changed_store");

  const p2 = dash();
  const fund = Object.keys(p2).find(k => k.includes("fundraising"))!;
  p2[fund] = { ...p2[fund], lines: p2[fund].lines.map(l => l.startsWith("Sales ID") ? "Sales ID: 777777" : l) };
  const env2 = setup({ pages: p2, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: goodResults } });
  await signedIn(env2);
  const r2: any = await env2.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.deepEqual(r2.inspection.result.parsed.salesIds, ["777777"]);
  await assert.rejects(env2.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true }), /exactly this Sales ID/);
});

test("search step: an approved path without search never types during the read", async () => {
  const pages = site();
  const env = setup({ pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: goodResults } });
  await signedIn(env);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  await env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true });
  assert.equal(env.saved()!.approval!.usedSearch, false);
  Object.assign(pages, dash());
  const r: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(r.ok, false); assert.equal(r.stop.code, "path_not_verified");
  assert.equal(inputs(env).length, 0);
});

// ── The focus script itself, run against mock dashboards (jsdom; no browser, no network) ──
import { JSDOM } from "jsdom";
function runFocus(body: string) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { const z = this.hasAttribute("data-zero"); return { width: z ? 0 : 120, height: z ? 0 : 24, top: 0, left: 0, right: 0, bottom: 0 }; };
  const before = w.document.activeElement;
  const d = w.eval(FOCUS_SEARCH_SCRIPT);
  const active = w.document.activeElement;
  return { d: JSON.parse(JSON.stringify(d)), active, moved: active !== before, doc: w.document };
}
const orderCard = `<div class="card" id="c1"><h3>Find An Order</h3><input id="order" type="text" placeholder="Order Number or Name"></div>`;
const accountCard = `<div class="card" id="c3"><h3>Edit Your Account</h3><input id="acct" type="text" placeholder="Company"><button>Save</button></div>`;
const storeCard = (inner: string) => `<div class="card" id="c2"><h3>Find A Store Or Batch</h3>${inner}</div>`;
const dropdown = `<div class="ng-select"><div class="ng-placeholder">Name or Sale Order Number</div><input id="store" type="text" role="combobox" autocomplete="off"><span class="caret"></span></div>`;
const row = (mid: string) => `<div class="row">${orderCard}${storeCard(mid)}${accountCard}</div>`;

test("focus script: three-card dashboard → focuses only the store/batch dropdown field, never Find An Order", () => {
  const r = runFocus(row(dropdown));
  assert.equal(r.d.headingsFound, 1); assert.equal(r.d.containerIsolated, true);
  assert.equal(r.d.labelMatched, 1); assert.deepEqual(r.d.labelSources, ["visible-text"]);
  assert.equal(r.d.emptyConfirmed, true); assert.equal(r.d.focused, true);
  assert.equal(r.active.id, "store");
  assert.doesNotMatch(JSON.stringify(r.d), /Order Number or Name|Company|card|ng-|<|id=/, "diagnostics carry no markup or other cards' text");
});

test("focus script: plain input with the exact placeholder is recognized; prefilled value is not typed into", () => {
  const r = runFocus(row(`<input id="store" type="search" placeholder="Name or Sale Order Number">`));
  assert.equal(r.d.labelMatched, 1); assert.deepEqual(r.d.labelSources, ["placeholder"]); assert.equal(r.active.id, "store");
  const dom = new JSDOM(`<!doctype html><body>${row(`<input id="store" type="text" placeholder="Name or Sale Order Number" value="999999">`)}</body>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 120, height: 24 });
  const d = w.eval(FOCUS_SEARCH_SCRIPT);
  assert.equal(d.emptyConfirmed, false); assert.equal(d.focused, false); assert.notEqual(w.document.activeElement.id, "store");
});

test("focus script: wrong, hidden, disabled, ambiguous or un-isolated controls are never focused", () => {
  const cases: Array<[string, string, (d: any) => void]> = [
    ["only Find An Order has a field", row(`<div class="ng-placeholder">Name or Sale Order Number</div><span class="caret"></span>`), d => { assert.equal(d.containerIsolated, false); }],
    ["native select", row(`<select id="store"><option>Name or Sale Order Number</option></select>`), d => { assert.equal(d.labelMatched, 0); assert.deepEqual(d.categories.select, { visible: 1, hidden: 0 }); }],
    ["input hidden until clicked", row(`<div class="ng-select"><div class="ng-placeholder">Name or Sale Order Number</div><input id="store" type="text" style="display:none"><span class="caret"></span></div>`), d => { assert.equal(d.labelMatched, 0); assert.equal(d.controlTextSeen, true); assert.deepEqual(d.categories["text-input"], { visible: 0, hidden: 1 }); }],
    ["zero-size input", row(`<input id="store" type="text" data-zero placeholder="Name or Sale Order Number">`), d => { assert.equal(d.visibleEligible, 0); }],
    ["disabled", row(`<input id="store" type="text" disabled placeholder="Name or Sale Order Number">`), d => { assert.equal(d.visibleEligible, 0); }],
    ["readonly", row(`<input id="store" type="text" readonly placeholder="Name or Sale Order Number">`), d => { assert.equal(d.visibleEligible, 0); }],
    ["wrong label", row(`<input id="store" type="text" placeholder="Order Number or Name">`), d => { assert.equal(d.labelMatched, 0); assert.equal(d.visibleEligible, 1); }],
    ["two matching fields", row(`<input type="text" placeholder="Name or Sale Order Number"><input type="text" placeholder="Name or Sale Order Number">`), d => { assert.equal(d.labelMatched, 2); }],
    ["duplicate heading", row(dropdown) + storeCard(dropdown), d => { assert.equal(d.headingsFound, 2); }],
    ["flat layout (no per-card container)", `<div><h3>Find An Order</h3><input placeholder="Order Number or Name"><h3>Find A Store Or Batch</h3><input placeholder="Name or Sale Order Number"><h3>Edit Your Account</h3></div>`, d => { assert.equal(d.containerIsolated, false); assert.ok(d.foreignHeadingsInContainer >= 1); }],
    ["heading missing", `<div class="row">${orderCard}${accountCard}</div>`, d => { assert.equal(d.headingsFound, 0); }],
    ["password field labeled the same", row(`<input id="store" type="password" placeholder="Name or Sale Order Number">`), d => { assert.equal(d.visibleEligible, 0); assert.deepEqual(d.categories["other-input"], { visible: 1, hidden: 0 }); }],
  ];
  for (const [name, html, check] of cases) {
    const r = runFocus(html);
    assert.equal(r.d.focused, false, name);
    assert.equal(r.moved, false, `${name}: focus never moved`);
    check(r.d);
    assert.ok(searchBlocker(sanitizeSearchDiagnostics(r.d)), `${name}: blocked`);
  }
});


// ── Search result shown as text (not a link): no-click row diagnostic ──
const OK_ROW = { rowsWithId: 1, hiddenRowsWithId: 0, otherIdsInRow: 0, otherRowsInList: 0, rowKind: "listbox-option", container: "listbox",
  linkedToSearchControl: true, insideSearchCard: false, insideForeignCard: false, actionableCount: 1, controlKinds: ["role-option"] };
const textResult = () => resultsPage([], [`${SID} – ${STORE}`]);

test("result row: Sales ID shown as text → row structure is reported, nothing is clicked or opened, and the stop stays unapprovable", async () => {
  const env = setup({ pages: dash(), fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: { ...OK_ROW, leakedText: "Other store 777777", href: "https://manage.chipply.com/x?v=SECRETV9zz" } } });
  await signedIn(env);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r.inspection.result;
  assert.equal(ins.stop.code, "search_not_verified");
  assert.match(ins.stop.message, /Row check \(no click\): One row, one control \(role option\)/);
  assert.equal(ins.search.resultRow.verdict.candidate, true);
  assert.equal(ins.search.resultRow.rowKind, "listbox-option");
  assert.deepEqual(inputs(env).map(m => m.params.text), [SID], "still only the one insertText");
  assert.ok(!env.browser.sent.some(m => /^(DOM|Input\.dispatch)/.test(m.method)), "no clicks, keys or DOM edits");
  assert.equal(navsOf(env).length, 2, "no result opened");
  assert.equal(env.browser.sent.filter(m => m.method === "Runtime.evaluate" && isResultDiagnosticsScript(m.params.expression)).length, 1);
  assert.doesNotMatch(JSON.stringify(env.saved()), /leakedText|777777|SECRETV9|Other store/);
  await assert.rejects(env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true }), /cannot be approved/);
});

test("result row: ambiguous rows, wrong IDs and unverified controls are never candidates", async () => {
  const cases: Array<[Record<string, unknown>, RegExp, string]> = [
    [{ ...OK_ROW, rowsWithId: 2 }, /2 visible rows/, "ambiguous"],
    [{ ...OK_ROW, rowsWithId: 0 }, /No visible row/, "search_not_verified"],
    [{ ...OK_ROW, otherIdsInRow: 1 }, /another 5–7 digit/, "search_not_verified"],
    [{ ...OK_ROW, insideForeignCard: true }, /Find An Order/, "search_not_verified"],
    [{ ...OK_ROW, linkedToSearchControl: false }, /could not be tied/, "search_not_verified"],
    [{ ...OK_ROW, actionableCount: 0, controlKinds: [] }, /plain text/, "search_not_verified"],
    [{ ...OK_ROW, actionableCount: 2, controlKinds: ["role-option", "button"] }, /2 actionable/, "search_not_verified"],
    [{ ...OK_ROW, controlKinds: ["link-off-site"] }, /unsupported/, "search_not_verified"],
    [{ ...OK_ROW, controlKinds: ["link-same-site-other-id"] }, /unsupported/, "search_not_verified"],
    [{ ...OK_ROW, controlKinds: ["made-up-kind"] }, /not recognized/, "search_not_verified"],
    [{}, /No visible row/, "search_not_verified"],
  ];
  for (const [row, reason, code] of cases) {
    const v = resultSelectionVerdict(sanitizeResultDiagnostics(row));
    assert.equal(v.candidate, false, JSON.stringify(row)); assert.match(v.reason, reason);
    const env = setup({ pages: dash(), fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: row } });
    await signedIn(env);
    const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
    assert.equal(r.inspection.result.stop.code, code);
    assert.equal(navsOf(env).length, 2); assert.equal(inputs(env).length, 1);
  }
  assert.throws(() => resultDiagnosticsScript("55349"+"8; alert(1)"), /5–7 digits/);
});

// jsdom: the real row script against mock result dropdowns. Click/focus listeners prove nothing is activated.
function runRows(body: string, id = "553498") {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://manage.chipply.com/ng/account-dashboard.html" });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { const z = this.hasAttribute("data-zero"); return { width: z ? 0 : 120, height: z ? 0 : 24 }; };
  let events = 0;
  for (const t of ["click", "mousedown", "pointerdown", "focusin", "keydown", "change", "input"]) w.document.addEventListener(t, () => events++, true);
  const before = w.document.activeElement;
  const d = JSON.parse(JSON.stringify(w.eval(resultDiagnosticsScript(id))));
  assert.equal(events, 0, "no click, focus, key or change events"); assert.equal(w.document.activeElement, before, "focus unchanged");
  return d;
}
const combo = (list: string) => `<div class="row">${orderCard}${storeCard(`<div class="ng-select"><input id="store" type="text" role="combobox" aria-controls="lb1" aria-label="Name or Sale Order Number"></div>`)}${accountCard}</div>${list}`;
const opt = (text: string, extra = "") => `<div role="option" ${extra}>${text}</div>`;

test("row script: one exact option in the search's own list is uniquely actionable; reports no text or ids", () => {
  const d = runRows(combo(`<div id="lb1" role="listbox">${opt("553498 – Fuel Summer")}${opt("5534981 – Other store")}</div>`));
  assert.equal(d.rowsWithId, 1); assert.equal(d.rowKind, "listbox-option"); assert.equal(d.container, "listbox");
  assert.equal(d.linkedToSearchControl, true); assert.equal(d.otherRowsInList, 1);
  assert.equal(d.actionableCount, 1); assert.deepEqual(d.controlKinds, ["role-option"]);
  assert.equal(resultSelectionVerdict(sanitizeResultDiagnostics(d)).candidate, true);
  assert.doesNotMatch(JSON.stringify(d), /Fuel|Other store|553498|lb1|<|href|chipply/);
});

test("row script: wrong IDs, ambiguous rows and unverified controls are rejected", () => {
  const cases: Array<[string, string, (d: any) => void]> = [
    ["only a longer ID", combo(`<div id="lb1" role="listbox">${opt("5534981 – Other store")}</div>`), d => assert.equal(d.rowsWithId, 0)],
    ["ID embedded in a longer number", combo(`<div id="lb1" role="listbox">${opt("Batch 15534989")}</div>`), d => assert.equal(d.rowsWithId, 0)],
    ["two rows with the ID", combo(`<div id="lb1" role="listbox">${opt("553498 – Fuel Summer")}${opt("553498 – Fuel Summer (copy)")}</div>`), d => assert.equal(d.rowsWithId, 2)],
    ["another ID in the same row", combo(`<div id="lb1" role="listbox">${opt("553498 / 777777 combined")}</div>`), d => assert.equal(d.otherIdsInRow, 1)],
    ["plain text, nothing actionable", combo(`<div id="lb1"><p>553498 – Fuel Summer</p></div>`), d => { assert.equal(d.rowKind, "plain-text"); assert.equal(d.actionableCount, 0); }],
    ["row with a second control", combo(`<div id="lb1" role="listbox">${opt('553498 – Fuel Summer <button>Edit</button>')}</div>`), d => assert.equal(d.actionableCount, 2)],
    ["off-site link", combo(`<ul id="lb1"><li><a href="https://evil.example/s?eventid=553498">553498 Fuel Summer</a></li></ul>`), d => assert.deepEqual(d.controlKinds, ["link-off-site"])],
    ["script/hash link", combo(`<ul id="lb1"><li><a href="#" ng-click="pick()">553498 Fuel Summer</a></li></ul>`), d => assert.ok(d.controlKinds.includes("link-script-or-hash"))],
    ["list not tied to the search", combo(`<div id="other" role="listbox">${opt("553498 – Fuel Summer")}</div>`), d => { assert.equal(d.linkedToSearchControl, false); assert.equal(d.insideSearchCard, false); }],
    ["row inside Find An Order", `<div class="row"><div class="card"><h3>Find An Order</h3><input placeholder="Order Number or Name"><div role="listbox">${opt("553498 – Fuel Summer")}</div></div>${storeCard(`<input role="combobox">`)}</div>`, d => assert.equal(d.insideForeignCard, true)],
    ["hidden row only", combo(`<div id="lb1" role="listbox">${opt("553498 – Fuel Summer", 'style="display:none"')}</div>`), d => { assert.equal(d.rowsWithId, 0); assert.equal(d.hiddenRowsWithId, 1); }],
  ];
  for (const [name, html, check] of cases) {
    const d = runRows(html);
    check(d);
    assert.equal(resultSelectionVerdict(sanitizeResultDiagnostics(d)).candidate, false, name);
  }
});

// ── Separately approved result-selection step (synthetic browser only) ──
const STORE_PAGE = `${M}/ng/store.html?eventid=${SID}`;
const selectEnv = (sel: Select, row: Record<string, unknown> = OK_ROW, extraPages: Record<string, PageRead> = {}) =>
  setup({ pages: { ...dash(), ...extraPages }, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: row }, selects: { [ROOT]: sel } });
async function allowedSelect(env: ReturnType<typeof setup>) {
  await signedIn(env);
  await env.pilot.allowResultSelection(A, { acknowledged: true });
}
const selectCalls = (env: ReturnType<typeof setup>) => env.browser.sent.filter(m => m.method === "Runtime.evaluate" && isResultSelectScript(m.params.expression));

test("selection step: needs its own single-use permission from the consenting admin, after the search permission", async () => {
  const env = selectEnv({ value: { ...OK_ROW, clicked: true }, goTo: STORE_PAGE });
  await signedIn(env, { allowSearch: false });
  await assert.rejects(env.pilot.allowResultSelection(A, { acknowledged: true }), /store-search step first/);
  await env.pilot.allowSearchStep(A, { acknowledged: true });
  await assert.rejects(env.pilot.allowResultSelection(A, { acknowledged: false }), /Tick/);
  await assert.rejects(env.pilot.allowResultSelection("admin-b@mintprintworks.com", { acknowledged: true }), /another admin|Only the admin/);
  // Without it, the row is only described; nothing is clicked.
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(selectCalls(env).length, 0);
  const st: any = await env.pilot.allowResultSelection(A, { acknowledged: true });
  assert.equal(st.selectStep.allowed, true);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(selectCalls(env).length, 1);
  const after: any = await env.pilot.status(A);
  assert.equal(after.selectStep.allowed, false, "used up by that inspection");
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(selectCalls(env).length, 1, "no second selection without a new permission");
});

test("selection step: re-checks fresh, selects the one option once, verifies the Sales ID on the destination and stops for review", async () => {
  const env = selectEnv({ value: { ...OK_ROW, clicked: true }, goTo: STORE_PAGE }, OK_ROW, { [STORE_PAGE]: page(STORE_PAGE, { title: `${SID} ${STORE}`, lines: [`Store ${SID} – ${STORE}`] }) });
  await allowedSelect(env);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r.inspection.result;
  assert.equal(ins.stop.code, "selection_review_required", JSON.stringify(ins.stop));
  assert.equal(ins.reachedReport, false, "the report is not opened");
  assert.equal(ins.search.selection.clicked, true); assert.equal(ins.search.selection.destinationVerified, true);
  assert.deepEqual(ins.search.selection.recheck.controlKinds, ["role-option"]);
  assert.equal(selectCalls(env).length, 1, "exactly one select call");
  assert.deepEqual(inputs(env).map(m => m.params.text), [SID], "still only the one insertText");
  assert.ok(!env.browser.sent.some(m => /^(DOM|Input\.dispatch)/.test(m.method)), "no synthetic mouse/keyboard or DOM edits");
  const navs = navsOf(env);
  assert.equal(navs.length, 2, "no navigation after the selection: Reports/Fundraising never opened");
  assert.ok(!navs.some(u => /reports\.html|fundraising/.test(u)));
  // The order of operations: diagnostics → fresh read → select script.
  const evals = env.browser.sent.filter(m => m.method === "Runtime.evaluate").map(m => isResultDiagnosticsScript(m.params.expression) ? "diag" : isResultSelectScript(m.params.expression) ? "select" : m.params.expression === READ_PAGE_SCRIPT ? "read" : "other");
  const di = evals.indexOf("diag"), si = evals.indexOf("select");
  assert.ok(di >= 0 && si > di && evals.slice(di + 1, si).includes("read"), evals.join(","));
  await assert.rejects(env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true }), /cannot be approved/);
});

test("selection step: ambiguity or a failed fresh re-check never clicks", async () => {
  const cases: Array<[Record<string, unknown>, Field, string]> = [
    [{ ...OK_ROW, rowsWithId: 2 }, { ...OK_ROW, clicked: true }, "ambiguous"],
    [{ ...OK_ROW, hiddenRowsWithId: 1 }, { ...OK_ROW, clicked: true }, "ambiguous"],
    [{ ...OK_ROW, controlKinds: ["focusable-tabindex"] }, { ...OK_ROW, clicked: true }, "search_not_verified"],
    [{ ...OK_ROW, controlKinds: ["link-same-site-no-id"] }, { ...OK_ROW, clicked: true }, "search_not_verified"],
    [{ ...OK_ROW, controlKinds: ["link-script-or-hash"] }, { ...OK_ROW, clicked: true }, "search_not_verified"],
  ];
  for (const [row, sel, code] of cases) {
    const env = selectEnv({ value: sel, goTo: STORE_PAGE }, row);
    await allowedSelect(env);
    const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
    assert.equal(r.inspection.result.stop.code, code, JSON.stringify(row));
    assert.equal(selectCalls(env).length, 0, "select script never sent");
    assert.equal(r.inspection.result.search.selection.attempted, false);
  }
  // The page's own re-check refuses (a second matching row appeared): nothing clicked, no navigation.
  const env = selectEnv({ value: { ...OK_ROW, rowsWithId: 2, clicked: false } });
  await allowedSelect(env);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "ambiguous");
  assert.equal(r.inspection.result.search.selection.clicked, false);
  assert.equal(navsOf(env).length, 2);
});

test("selection step: off-site, other-ID, sign-in and unverified destinations stop", async () => {
  const other = `${M}/ng/store.html?eventid=5534981`;
  const login = `${M}/account/login`;
  const noId = `${M}/ng/account-dashboard.html?tab=2`;
  const labeledOther = `${M}/ng/store.html?eventid=${SID}&x=1`;
  const cases: Array<[string, Record<string, PageRead>, string]> = [
    ["https://evil.example/s?v=SECRETV9zz&eventid=" + SID, { ["https://evil.example/s?v=SECRETV9zz&eventid=" + SID]: page("https://evil.example/s", { lines: ["EVILBODY"] }) }, "unapproved_redirect"],
    [other, { [other]: page(other, { lines: ["5534981 Other store"] }) }, "changed_store"],
    [login, { [login]: page(login, { passwordFields: 1, lines: ["Sign in"] }) }, "login_challenge"],
    [STORE_PAGE, { [STORE_PAGE]: page(STORE_PAGE, { lines: ["Verify you are human"] }) }, "login_challenge"],
    [noId, { [noId]: page(noId, { lines: ["Dashboard"] }) }, "search_not_verified"],
    [labeledOther, { [labeledOther]: page(labeledOther, { lines: [`Sales ID: 777777`, SID] }) }, "changed_store"],
    [STORE_PAGE, { [STORE_PAGE]: page(STORE_PAGE, { lines: ["Store"] }) }, "search_not_verified"],
  ];
  for (const [goTo, extra, code] of cases) {
    const env = selectEnv({ value: { ...OK_ROW, clicked: true }, goTo }, OK_ROW, extra);
    await allowedSelect(env);
    const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
    const ins = r.inspection.result;
    assert.equal(ins.stop.code, code, goTo);
    assert.equal(ins.search.selection.destinationVerified, false);
    assert.equal(selectCalls(env).length, 1); assert.equal(navsOf(env).length, 2, "nothing opened after the selection");
    assert.doesNotMatch(JSON.stringify(env.saved()), /SECRETV9|EVILBODY|Sign in|Verify you are human/);
  }
});

test("selection step: never used by an approved read (extract)", async () => {
  const env = selectEnv({ value: { ...OK_ROW, clicked: true }, goTo: STORE_PAGE });
  await allowedSelect(env);
  await assert.rejects(env.pilot.fetchReport(A, { salesId: SID }), /inspection/);
  assert.equal(selectCalls(env).length, 0);
});

test("destination check: pure rules", () => {
  const ok = page(STORE_PAGE, { lines: [`${SID} – ${STORE}`] });
  assert.equal(checkSelectionDestination(ok, SID).kind, "verified");
  assert.equal(checkSelectionDestination({ ...ok, url: `http://manage.chipply.com/ng/store.html?eventid=${SID}` }, SID).kind, "stop");
  assert.equal(checkSelectionDestination({ ...ok, lines: [`${SID}1 – x`] }, SID).kind, "wait", "a longer number is not the ID");
  assert.equal(selectionAllowedVerdict(sanitizeResultDiagnostics(OK_ROW)).ok, true);
});

// jsdom: the real select script clicks exactly the one verified option once, and nothing otherwise.
function runSelect(body: string, id = "553498") {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://manage.chipply.com/ng/account-dashboard.html" });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { const z = this.hasAttribute("data-zero"); return { width: z ? 0 : 120, height: z ? 0 : 24 }; };
  const clicks: string[] = []; let other = 0;
  w.document.addEventListener("click", (e: any) => clicks.push(e.target.textContent), true);
  for (const t of ["mousedown", "pointerdown", "keydown", "change", "input", "submit"]) w.document.addEventListener(t, () => other++, true);
  const d = JSON.parse(JSON.stringify(w.eval(resultSelectScript(id))));
  return { d, clicks, other };
}

test("select script: clicks only the single exact option, once; reports no text or ids", () => {
  const { d, clicks, other } = runSelect(combo(`<div id="lb1" role="listbox">${opt("553498 – Fuel Summer")}${opt("5534981 – Other store")}</div>`));
  assert.equal(d.clicked, true); assert.deepEqual(clicks, ["553498 – Fuel Summer"]); assert.equal(other, 0);
  assert.doesNotMatch(JSON.stringify(d), /Fuel|Other store|553498|lb1|<|href|chipply/);
  assert.throws(() => resultSelectScript("55349"+"8; alert(1)"), /5–7 digits/);
});

test("select script: ambiguous, hidden-duplicate, foreign, untied, multi-control and unsafe-link rows are never clicked", () => {
  const cases: Array<[string, string]> = [
    ["two rows", combo(`<div id="lb1" role="listbox">${opt("553498 – Fuel Summer")}${opt("553498 – copy")}</div>`)],
    ["hidden duplicate", combo(`<div id="lb1" role="listbox">${opt("553498 – Fuel Summer")}${opt("553498 – old", 'style="display:none"')}</div>`)],
    ["longer ID only", combo(`<div id="lb1" role="listbox">${opt("5534981 – Other store")}</div>`)],
    ["other ID in row", combo(`<div id="lb1" role="listbox">${opt("553498 / 777777")}</div>`)],
    ["second control", combo(`<div id="lb1" role="listbox">${opt('553498 – Fuel Summer <button>Edit</button>')}</div>`)],
    ["off-site link", combo(`<ul id="lb1"><li><a href="https://evil.example/s?eventid=553498">553498 Fuel Summer</a></li></ul>`)],
    ["hash link", combo(`<ul id="lb1"><li><a href="#" ng-click="pick()">553498 Fuel Summer</a></li></ul>`)],
    ["other-ID link", combo(`<ul id="lb1"><li><a href="https://manage.chipply.com/ng/store.html?eventid=999999">553498 Fuel Summer</a></li></ul>`)],
    ["untied list", combo(`<div id="other" role="listbox">${opt("553498 – Fuel Summer")}</div>`)],
    ["Find An Order", `<div class="row"><div class="card"><h3>Find An Order</h3><input placeholder="Order Number or Name"><div role="listbox">${opt("553498 – Fuel Summer")}</div></div>${storeCard(`<input role="combobox">`)}</div>`],
    ["plain text", combo(`<div id="lb1"><p>553498 – Fuel Summer</p></div>`)],
  ];
  for (const [name, html] of cases) {
    const { d, clicks, other } = runSelect(html);
    assert.equal(d.clicked ?? false, false, name); assert.deepEqual(clicks, [], name); assert.equal(other, 0, name);
  }
});

// ── Opening the report after the selection (approved by Tyler 2026-12-11) ──

const FUND = `${M}/ng/fundraising.html?eventid=${SID}&v=${V}`;
const openEnv = (over: { storePage?: Partial<PageRead>; report?: Partial<PageRead> } = {}) => {
  const pages = { ...site({ report: over.report }), ...dash() };
  pages[STORE_PAGE] = page(STORE_PAGE, {
    title: `${SID} ${STORE}`, lines: [`Store ${SID} – ${STORE}`],
    links: [{ href: `${M}/ng/reports.html?eventid=${SID}`, text: "Reports" }, { href: `${M}/ng/storeEdit.html?eventid=${SID}`, text: "Edit" }],
    ...over.storePage,
  });
  return setup({ pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: OK_ROW }, selects: { [ROOT]: { value: { ...OK_ROW, clicked: true }, goTo: STORE_PAGE } } });
};

test("open after selection: only when ticked; follows site links with the exact Sales ID to the Fundraising page, no extra clicks", async () => {
  const env = openEnv();
  await signedIn(env);
  const st: any = await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  assert.equal(st.selectStep.openReport, true);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r.inspection.result;
  assert.equal(ins.stop, null, JSON.stringify(ins.stop));
  assert.equal(ins.reachedReport, true);
  assert.equal(ins.search.selection.destinationVerified, true);
  assert.equal(selectCalls(env).length, 1);
  assert.deepEqual(inputs(env).map(m => m.params.text), [SID]);
  const navs = navsOf(env);
  assert.ok(!navs.includes(STORE_PAGE), "the selected page is read in place, never re-opened by address");
  assert.ok(navs.some(u => u.includes("reports.html")) && navs.includes(FUND), navs.join(" | "));
  assert.ok(!navs.some(u => /storeEdit|sales\.html/.test(u)), "action and Sales links are never followed");
  // Look-ahead counts the Sales report link (path only, never v).
  assert.equal(ins.salesReportSurvey.salesLinks, 1);
  assert.deepEqual(ins.salesReportSurvey.salesLinkPaths, ["/ng/sales.html"]);
  assert.doesNotMatch(JSON.stringify(env.saved()), /SECRETV9/);
  // Approvable, and the approved read repeats search + selection + open.
  await env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true });
  const st2: any = await env.pilot.status(A);
  assert.equal(st2.approval.usedSelect, true);
  const out: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.draft.report.fundraisingTotal, "1234.50");
  assert.equal(out.draft.paymentStaged, false);
  assert.equal(selectCalls(env).length, 2, "one selection per read");
});

test("open after selection: unticked still stops for review; a store page linking another ID's report stops", async () => {
  const env = openEnv();
  await signedIn(env);
  await env.pilot.allowResultSelection(A, { acknowledged: true });
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "selection_review_required");
  assert.equal(navsOf(env).length, 2);

  const env2 = openEnv({ storePage: { links: [{ href: `${M}/ng/reports.html?eventid=777777`, text: "Reports" }] } });
  await signedIn(env2);
  await env2.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  const r2: any = await env2.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r2.inspection.result.stop.code, "path_not_verified");
  assert.ok(!navsOf(env2).some(u => u.includes("777777")));
  await assert.rejects(env2.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true }), /cannot be approved/);
});

test("open after selection: an approved path that did not use selection never selects during a read", async () => {
  const env = setup();
  await signedIn(env);
  await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  // The front page links straight to the store: no search, so the selection permission is never exercised.
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.reachedReport, true);
  await env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true });
  const st: any = await env.pilot.status(A);
  assert.equal(st.approval.usedSelect, false);
  const out: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(selectCalls(env).length, 0);
  assert.equal(inputs(env).length, 0);
});

// ── Real destination seen live (2026-12-11): the Online Stores list, no eventid in the address ──
const LIST = `${M}/ng/store-and-catalog-batch.html?state=x1&s=y2&v=${V}`;
const listPage = (over: Partial<PageRead> = {}) => page(LIST, {
  lines: ["Online Stores", `${STORE} (${SID})`, "Sale Order", "Status", `${SID} Complete 6/16/2026 7/5/2026 7/15/2026 7/21/2026`],
  links: [{ href: `${M}/ng/store.html?eventid=${SID}`, text: STORE }], ...over,
});
const listEnv = (lp: PageRead, row?: Record<string, unknown>) => {
  const pages = { ...site(), ...dash() };
  pages[STORE_PAGE] = page(STORE_PAGE, { title: `${SID} ${STORE}`, lines: [`Store ${SID} – ${STORE}`], links: [{ href: `${M}/ng/reports.html?eventid=${SID}`, text: "Reports" }] });
  pages[LIST] = lp;
  return setup({ pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: OK_ROW, ...(row ? { [LIST]: row } : {}) }, selects: { [ROOT]: { value: { ...OK_ROW, clicked: true }, goTo: LIST } } });
};

test("list destination: the filtered Online Stores page is verified and the walk follows its exact-ID link to the report", async () => {
  const env = listEnv(listPage());
  await signedIn(env);
  await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r.inspection.result;
  assert.equal(ins.stop, null, JSON.stringify(ins.stop));
  assert.equal(ins.search.selection.destinationVerified, true);
  assert.equal(ins.reachedReport, true);
  assert.equal(selectCalls(env).length, 1);
  assert.doesNotMatch(JSON.stringify(env.saved()), /SECRETV9/);
});

test("list destination: another store's row stops; no exact-ID link describes the row without clicking", async () => {
  const other = listEnv(listPage({ lines: ["Online Stores", `${STORE} (${SID})`, `${SID} Complete`, "5534981 Open"] }));
  await signedIn(other);
  await other.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  const r1: any = await other.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r1.inspection.result.stop.code, "changed_store");

  const nolink = listEnv(listPage({ links: [] }), { ...OK_ROW, rowKind: "table-row", controlKinds: ["role-option"] });
  await signedIn(nolink);
  await nolink.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  const r2: any = await nolink.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r2.inspection.result;
  assert.equal(ins.stop.code, "path_not_verified");
  assert.equal(ins.search.selection.destinationVerified, true);
  assert.ok(ins.search.landedRow, "row structure recorded");
  assert.equal(selectCalls(nolink).length, 1, "the landed row is never clicked");
});

test("list destination: pure rules", () => {
  const from = `${M}/ng/account-dashboard.html?v=${V}`;
  assert.equal(checkSelectionDestination(listPage(), SID, from).kind, "verified");
  assert.equal(checkSelectionDestination(listPage(), SID).kind, "wait", "needs proof the page changed");
  assert.equal(checkSelectionDestination({ ...listPage(), url: from }, SID, from).kind, "wait", "still the search page");
  assert.equal(checkSelectionDestination(listPage({ lines: [`${STORE} (${SID})`] }), SID, from).kind, "wait", "no store row yet");
  assert.equal(checkSelectionDestination(listPage({ lines: [`Other (777777)`, `${SID} Complete`, `${STORE} (${SID})`] }), SID, from).kind, "stop");
});

test("list-row diagnostics: read-only, ignores the Name (ID) label, never usable for selection", () => {
  const s = resultDiagnosticsScript(SID, { listRow: true });
  assert.ok(isResultDiagnosticsScript(s));
  assert.doesNotMatch(s, /\.click\(|dispatchEvent|\.focus\(|\.submit\(/);
  assert.match(s, /const LISTROW = true/);
  assert.match(resultDiagnosticsScript(SID), /const LISTROW = false/);
  new Function(`return ${s.replace(/^\/\*[^*]*\*\//, "")}`);
  assert.ok(!SELECTABLE_RESULT_CONTROLS.has("pointer-cursor"));
  assert.equal(selectionAllowedVerdict({ ...sanitizeResultDiagnostics(OK_ROW), controlKinds: ["pointer-cursor"] } as any).ok, false);
});


// ── Separately approved store-open step: click the store's name on the filtered Online Stores list ──
const SETTINGS = `${M}/ng/store-settings.html?state=z9&v=${V}`;
const settingsPage = (over: Partial<PageRead> = {}) => page(SETTINGS, {
  title: "Group Store Settings", headings: ["Group Store Settings"],
  lines: ["Online Stores", `${STORE}`, "Basic Settings", `Sales ID: ${SID}`, "Reports", "Account Summary", "Fundraising", "Data Export"],
  links: [{ href: `${M}/ng/data-export.html?state=q1&v=${V}`, text: "Data Export" }], ...over,
});
const storeEnv = (sp: PageRead, open: Select = { value: { labels: 1, rowsWithId: 1, nameMatches: 1, clicked: true }, goTo: SETTINGS }) => {
  const pages = { ...site(), ...dash() };
  pages[LIST] = listPage({ links: [] });
  pages[SETTINGS] = sp;
  return setup({ pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: OK_ROW, [LIST]: OK_ROW },
    selects: { [ROOT]: { value: { ...OK_ROW, clicked: true }, goTo: LIST }, [`store:${LIST}`]: open } });
};
const storeCalls = (env: ReturnType<typeof setup>) => env.browser.sent.filter(m => m.method === "Runtime.evaluate" && isStoreOpenScript(m.params.expression));

test("store-open step: needs its own tick (and Also open the report); without it the name is never clicked", async () => {
  const env = storeEnv(settingsPage());
  await signedIn(env);
  await assert.rejects(env.pilot.allowResultSelection(A, { acknowledged: true, openStore: true }), /Also open the report/);
  await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true });
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "path_not_verified");
  assert.equal(storeCalls(env).length, 0);
});

test("store-open step: clicks the name once, verifies the labeled store page and surveys its Reports menu", async () => {
  const env = storeEnv(settingsPage());
  await signedIn(env);
  const st: any = await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true });
  assert.equal(st.selectStep.openStore, true);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r.inspection.result;
  assert.equal(storeCalls(env).length, 1);
  assert.equal(ins.search.storeOpen.destinationVerified, true, JSON.stringify(ins.search.storeOpen));
  assert.equal(ins.stop.code, "path_not_verified", "no link onward carries the Sales ID; nothing guessed");
  const de = ins.search.storeMenu.links.find((l: any) => l.text === "Data Export");
  assert.deepEqual(de, { text: "Data Export", path: "/ng/data-export.html", carriesThisId: false, carriesOtherId: false });
  assert.ok(ins.search.storeMenu.textOnly.includes("Fundraising"));
  assert.equal(env.browser.sent.filter(m => m.method === "Runtime.evaluate" && isResultDiagnosticsScript(m.params.expression)).length, 2, "row diagnostics only on the search page and the list page, not again on the store page");
  assert.doesNotMatch(JSON.stringify(env.saved()), /SECRETV9|q1|z9/);
  const after: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(storeCalls(env).length, 1, "permission used up");
  void after;
});

test("store-open step: blocked script, another store's page, or no label never continue", async () => {
  const blocked = storeEnv(settingsPage(), { value: { labels: 1, rowsWithId: 1, nameMatches: 2, blocked: "name-ambiguous", clicked: false } });
  await signedIn(blocked);
  await blocked.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true });
  const r1: any = await blocked.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r1.inspection.result.stop.code, "path_not_verified");
  assert.equal(r1.inspection.result.search.storeOpen.clicked, false);

  const other = storeEnv(settingsPage({ lines: ["Basic Settings", "Sales ID: 777777"] }));
  await signedIn(other);
  await other.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true });
  const r2: any = await other.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r2.inspection.result.stop.code, "changed_store");

  const nolabel = storeEnv(settingsPage({ lines: ["Basic Settings"] }));
  await signedIn(nolabel);
  await nolabel.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true });
  const r3: any = await nolabel.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r3.inspection.result.stop.code, "search_not_verified");
});

test("store-open: pure rules and script safety", () => {
  assert.equal(checkStorePageDestination(settingsPage(), SID, LIST).kind, "verified");
  assert.equal(checkStorePageDestination({ ...settingsPage(), url: LIST }, SID, LIST).kind, "wait");
  assert.equal(checkStorePageDestination({ ...settingsPage(), url: "https://evil.example/x" }, SID, LIST).kind, "stop");
  assert.equal(checkStorePageDestination({ ...settingsPage(), url: `${M}/ng/store.html?eventid=777777` }, SID, LIST).kind, "stop");
  const s = storeOpenScript(SID);
  assert.equal((s.match(/\.click\(/g) ?? []).length, 1, "exactly one click call");
  assert.doesNotMatch(s, /dispatchEvent|\.focus\(|\.submit\(|insertText|\.value\s*=/);
  new Function(`return ${s.replace(/^\/\*[^*]*\*\//, "")}`);
  assert.throws(() => storeOpenScript("1; alert(1)"), /5–7 digits/);
  assert.deepEqual(surveyStoreMenu(page(LIST, { lines: [], links: [{ href: `${M}/ng/fundraising.html?eventid=777777`, text: "Fundraising" }] }), SID).links[0].carriesOtherId, true);
});

// jsdom: the real store-open script against a list row shaped like Chipply's Online Stores table
// (live run 2026-12-11: adjacent date cells merged into fake 6-digit "IDs" like 202610 and blocked the click).
function runStoreOpen(body: string, id = "643571") {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://manage.chipply.com/ng/store-and-catalog-batch.html" });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 120, height: 24 }; };
  const clicks: string[] = [];
  w.document.addEventListener("click", (e: any) => clicks.push(e.target.className || e.target.tagName), true);
  const d = JSON.parse(JSON.stringify(w.eval(storeOpenScript(id))));
  const diag = JSON.parse(JSON.stringify(w.eval(resultDiagnosticsScript(id, { listRow: true }))));
  return { d, diag, clicks };
}
const storeRow = (id: string, name: string) => `<tr><td><input type="checkbox"></td><td>${id}</td><td><span>Complete</span></td><td>9/21/2026</td><td>10/25/2026</td><td>11/5/2026</td><td>11/12/2026</td><td><span class="name">${name}</span></td><td>Group</td><td>Elizabeth Thomson</td><td>Tommy Flaherty</td><td></td><td>32</td><td>$2,025.89</td><td>7</td><td>6</td><td><button>Preview</button><button>Production</button><button>Copy</button></td></tr>`;
const storeList = (rows: string, label = "GCCSA Fall '26 (643571)") => `<input class="filter" value="${label}"><table><thead><tr><th>Sale Order</th><th>Name</th></tr></thead><tbody>${rows}</tbody></table>`;

test("store-open script: real-shaped row (adjacent date cells) clicks only the store name, once", () => {
  const r = runStoreOpen(storeList(storeRow("643571", "GCCSA Fall '26")));
  assert.equal(r.d.otherIdsInRow, 0, "dates in neighbouring cells are not store numbers");
  assert.equal(r.d.rowsWithId, 1); assert.equal(r.d.nameMatches, 1);
  assert.equal(r.d.clicked, true); assert.deepEqual(r.clicks, ["name"]);
  assert.equal(r.diag.otherIdsInRow, 0); assert.equal(r.diag.rowsWithId, 1);
});

test("store-open script: another store number in the row, or a second row, still blocks", () => {
  const other = runStoreOpen(storeList(storeRow("643571", "GCCSA Fall '26").replace("<td>Group</td>", "<td>777777</td>")));
  assert.equal(other.d.blocked, "other-id-in-row"); assert.deepEqual(other.clicks, []);
  const two = runStoreOpen(storeList(storeRow("643571", "GCCSA Fall '26") + storeRow("643571", "GCCSA Fall '26")));
  assert.equal(two.d.blocked, "rows-ambiguous"); assert.deepEqual(two.clicks, []);
});


// ── Separately approved Fundraising-menu step: click the store page's "Fundraising" item once ──
const fundPage = (over: Partial<PageRead> = {}) => page(FUND, { title: "Fundraising", headings: ["Fundraising"], lines: ["Fundraising", `Sales ID: ${SID}`, "Total Fundraising $123.45"], links: [], ...over });
const menuCalls = (env: ReturnType<typeof setup>) => env.browser.sent.filter(m => m.method === "Runtime.evaluate" && isMenuOpenScript(m.params.expression));
function menuSetup(fp: PageRead | null, menu: Select = { value: { salesIdLabels: 1, matches: 1, clicked: true }, goTo: FUND }) {
  const pages = { ...site(), ...dash() };
  pages[LIST] = listPage({ links: [] });
  pages[SETTINGS] = settingsPage({ links: [] });
  if (fp) pages[fp.url] = fp;
  return setup({ pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: OK_ROW, [LIST]: OK_ROW },
    selects: { [ROOT]: { value: { ...OK_ROW, clicked: true }, goTo: LIST }, [`store:${LIST}`]: { value: { labels: 1, rowsWithId: 1, nameMatches: 1, clicked: true }, goTo: SETTINGS }, [`menu:${SETTINGS}`]: menu } });
}

test("menu step: needs its own tick (after Also open the store); without it Fundraising is never clicked", async () => {
  const env = menuSetup(fundPage());
  await signedIn(env);
  await assert.rejects(env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openMenu: true }), /Also open the store/);
  await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true });
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "path_not_verified");
  assert.equal(menuCalls(env).length, 0);
});

test("menu step: clicks Fundraising once, reaches the Fundraising page and reads it; permission used up", async () => {
  const env = menuSetup(fundPage());
  await signedIn(env);
  const st: any = await env.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true, openMenu: true });
  assert.equal(st.selectStep.openMenu, true);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  const ins = r.inspection.result;
  assert.equal(menuCalls(env).length, 1);
  assert.equal(ins.search.menuOpen.destinationVerified, true, JSON.stringify(ins.search.menuOpen));
  assert.equal(ins.reachedReport, true, JSON.stringify(ins.stop));
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(menuCalls(env).length, 1, "permission used up");
});

test("menu step: blocked script or a different page never continues", async () => {
  const blocked = menuSetup(fundPage(), { value: { salesIdLabels: 1, matches: 2, blocked: "items-ambiguous", clicked: false } });
  await signedIn(blocked);
  await blocked.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true, openMenu: true });
  const r1: any = await blocked.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r1.inspection.result.stop.code, "path_not_verified");
  assert.equal(r1.inspection.result.reachedReport, false);

  const OTHER = `${M}/ng/deposits.html?eventid=${SID}&v=${V}`;
  const wrong = menuSetup(page(OTHER, { title: "Deposits", headings: ["Deposits"], lines: [`Sales ID: ${SID}`], links: [] }), { value: { salesIdLabels: 1, matches: 1, clicked: true }, goTo: OTHER });
  await signedIn(wrong);
  await wrong.pilot.allowResultSelection(A, { acknowledged: true, openReport: true, openStore: true, openMenu: true });
  const r2: any = await wrong.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r2.inspection.result.stop.code, "path_not_verified");
  assert.equal(r2.inspection.result.reachedReport, false);
});

test("menu step: pure destination rules", () => {
  assert.equal(checkFundraisingDestination(fundPage(), SID, SETTINGS).kind, "verified");
  assert.equal(checkFundraisingDestination({ ...fundPage(), url: SETTINGS }, SID, SETTINGS).kind, "wait");
  assert.equal(checkFundraisingDestination({ ...fundPage(), url: `${M}/ng/fundraising.html?eventid=777777` }, SID, SETTINGS).kind, "stop");
  assert.equal(checkFundraisingDestination(fundPage({ lines: ["Sales ID: 777777"] }), SID, SETTINGS).kind, "stop");
  assert.equal(checkFundraisingDestination({ ...fundPage(), url: "https://evil.example/ng/fundraising.html" }, SID, SETTINGS).kind, "stop");
});

// jsdom: the real menu script against a store page shaped like Chipply's (live run 2026-12-11).
function runMenu(body: string, id = SID) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: "outside-only", pretendToBeVisual: true, url: SETTINGS });
  const w = dom.window as any;
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 120, height: 24 }; };
  const clicks: string[] = []; let other = 0;
  w.document.addEventListener("click", (e: any) => clicks.push(e.target.className || e.target.tagName), true);
  for (const t of ["mousedown", "pointerdown", "keydown", "change", "input", "submit"]) w.document.addEventListener(t, () => other++, true);
  const d = JSON.parse(JSON.stringify(w.eval(fundraisingMenuScript(id))));
  return { d, clicks, other };
}
const storeMenuPage = (extra = "", label = `Sales ID: ${SID}`) => `<nav><div>Account Summary</div><div>Sales Order Summary</div><div class="fund"><span class="item">Fundraising</span></div><div>Deposits</div><div>Data Export</div></nav>
<main><p>${label}</p><label><input type="checkbox"> Hide Fundraising on Organization Dashboard</label>${extra}</main>`;

test("menu script: clicks only the one Fundraising item, once; checkbox label ignored", () => {
  const r = runMenu(storeMenuPage());
  assert.equal(r.d.clicked, true, JSON.stringify(r.d)); assert.deepEqual(r.clicks, ["item"]); assert.equal(r.other, 0);
  const s = fundraisingMenuScript(SID);
  assert.equal((s.match(/\.click\(/g) ?? []).length, 1);
  assert.doesNotMatch(s, /dispatchEvent|\.focus\(|\.submit\(|insertText|\.value\s*=/);
  assert.throws(() => fundraisingMenuScript("1; alert(1)"), /5–7 digits/);
});

test("menu script: another store's label, two Fundraising items, or a form control all block", () => {
  assert.equal(runMenu(storeMenuPage("", "Sales ID: 777777")).d.blocked, "page-not-this-store");
  assert.equal(runMenu(storeMenuPage(`<p>Sales ID: 777777</p>`)).d.blocked, "page-not-this-store");
  assert.equal(runMenu(storeMenuPage("", "")).d.blocked, "page-not-this-store");
  const two = runMenu(storeMenuPage(`<div>Fundraising</div>`));
  assert.equal(two.d.blocked, "items-ambiguous"); assert.deepEqual(two.clicks, []);
  const ctl = runMenu(`<p>Sales ID: ${SID}</p><select><option>Fundraising</option></select>`);
  assert.equal(ctl.d.blocked, "item-is-form-control"); assert.deepEqual(ctl.clicks, []);
  const off = runMenu(`<p>Sales ID: ${SID}</p><a href="https://evil.example/x">Fundraising</a>`);
  assert.equal(off.d.blocked, "link-off-site");
});

// Real layout from the live run (2026-12-11): labels and amounts on separate lines; Sales ID as "Sale Order" / digits.
const LIVE_FUND = `${M}/ng/fundraising.html?eventid=553498&v=${V}`;
test("parseReport: reads Chipply's separate-line layout and cross-checks the fee arithmetic", () => {
  const lines = ["Online Stores", "Fuel Summer", "Complete", "Fundraising Report", "Reports", "Account Summary", "Fundraising", "Data Export", "Include CC Processing Fees on Fundraising", "Fundraising Report for", "Fuel Summer",
    "Sale Order", "553498", "Organization", "Fuel Personal Training", "Fundraising", "Fundraising", "$668.85", "Organization Fees", "$0.00",
    "CC Processing Fees on Fundraising", "$16.92", "Fundraising less Fees", "$651.93", "Product ReportVendor Name Style Product Name Total Purchased Total Sale Total Cost Total Fundraising",
    "SanMar DT153 District ® Women's Perfect Tri ® Muscle Tank 13 $325.00 $195.00 $130.00"];
  const p = page(LIVE_FUND, { title: "", headings: [], lines, links: [] });
  const r = parseReport(p, null, { storeName: "Fuel Summer", accountMarker: null });
  assert.deepEqual(r.salesIds, ["553498"]);
  assert.equal(r.fundraisingTotal, "668.85");
  assert.deepEqual(r.figures, { orgFees: "0.00", ccFees: "16.92", lessFees: "651.93", consistent: true });
  assert.equal(r.status, "finalized", "\"Complete\" under this store's name counts as final");
  assert.equal(r.finalizedAt, null, "no date shown, none invented");
  const snap = toSnapshot([LIVE_FUND], p, r);
  assert.equal(snap.kind, "fundraising_report");
  const chk = checkSnapshot(snap, { salesId: "553498", storeName: "Fuel Summer" });
  assert.equal(chk.ok, true, JSON.stringify(chk));
  const open = parseReport(page(LIVE_FUND, { title: "", headings: [], lines: lines.map(l => l === "Complete" ? "Open" : l), links: [] }), null, { storeName: "Fuel Summer", accountMarker: null });
  assert.equal(open.status, null);
  const elsewhere = parseReport(page(LIVE_FUND, { title: "", headings: [], lines: ["Other Store", "Complete", ...lines.filter(l => l !== "Complete")], links: [] }), null, { storeName: "Fuel Summer", accountMarker: null });
  assert.equal(elsewhere.status, null, "Complete next to another store's name does not count");
  const bad = parseReport(page(LIVE_FUND, { title: "", headings: [], lines: lines.map(l => l === "$651.93" ? "$650.00" : l), links: [] }), null, { storeName: "Fuel Summer", accountMarker: null });
  assert.equal(bad.fundraisingTotal, null, "figures that do not add up are not trusted");
  const two = parseReport(page(LIVE_FUND, { title: "", headings: [], lines: [...lines, "Sale Order", "777777"], links: [] }), null, { storeName: "Fuel Summer", accountMarker: null });
  assert.equal(two.salesIds.length, 2, "a second store number is kept so the check stops as ambiguous");
});

test("reportFilled: the empty first draw ($0.00 placeholders, no store number) does not count", () => {
  const empty = page(LIVE_FUND, { title: "", headings: [], lines: ["Fundraising Report for", "Sale Order", "Organization", "Fundraising", "$0.00"], links: [] });
  assert.equal(reportFilled(empty, "553498"), false);
  const filled = page(LIVE_FUND, { title: "", headings: [], lines: ["Fundraising Report for", "Fuel Summer", "Sale Order", "553498", "Fundraising", "$668.85"], links: [] });
  assert.equal(reportFilled(filled, "553498"), true);
  assert.equal(reportFilled(filled, "777777"), false);
});


// ── Report downloads (Tyler, 2026-12-14): store page → Data Export "All Results" CSV, then Account Summary PDF ──
import { crc32 } from "node:zlib";
function makeZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name); const crc = crc32(f.data);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt32LE(crc, 14); l.writeUInt32LE(f.data.length, 18); l.writeUInt32LE(f.data.length, 22); l.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(crc, 16); c.writeUInt32LE(f.data.length, 20); c.writeUInt32LE(f.data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, name, f.data); centrals.push(c, name); off += 30 + name.length + f.data.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
const DE = `${M}/ng/data-export.html?eventid=${SID}&v=${V}`;
const ASUM = `${M}/ng/account-summary.html?state=a1&v=${V}`;
const CSV = Buffer.from("Sales Order,Name\n123456,Lincoln\n");
const PDF = Buffer.from("%PDF-1.7 fake");
function downloadSetup(o: { zip?: Buffer | null; selects?: Record<string, Select>; dePage?: PageRead; asPage?: PageRead } = {}) {
  const pages = { ...site(), ...dash() };
  pages[LIST] = listPage({ links: [] });
  pages[SETTINGS] = settingsPage({ links: [] });
  pages[DE] = o.dePage ?? page(DE, { title: "Data Export", headings: ["Data Export"], lines: ["Data Export", "Export"] });
  pages[ASUM] = o.asPage ?? page(ASUM, { title: "Account Summary", headings: ["Full Store Account Summary"], lines: ["Account Summary", `Sales ID: ${SID}`] });
  const api = fakeApi({ zip: o.zip === null ? undefined : (o.zip ?? makeZip([{ name: "downloads/Data-Export-All-Results.csv", data: CSV }, { name: "downloads/Account Summary.pdf", data: PDF }])) });
  return setup({ api, pages, fields: { [ROOT]: OK_FIELD }, results: { [ROOT]: textResult() }, rows: { [ROOT]: OK_ROW, [LIST]: OK_ROW },
    selects: {
      [ROOT]: { value: { ...OK_ROW, clicked: true }, goTo: LIST },
      [`store:${LIST}`]: { value: { labels: 1, rowsWithId: 1, nameMatches: 1, clicked: true }, goTo: SETTINGS },
      [`menu:data_export@${SETTINGS}`]: { value: { matches: 1, clicked: true }, goTo: DE },
      [`export_control@${DE}`]: { value: { matches: 1, clicked: true } },
      [`all_results@${DE}`]: { value: { matches: 1, clicked: true }, download: { url: `${M}/api/export?x=SECRET`, name: "Data-Export-All-Results.csv" } },
      [`menu:account_summary@${SETTINGS}`]: { value: { matches: 1, clicked: true }, goTo: ASUM },
      [`summary_download@${ASUM}`]: { value: { matches: 1, clicked: true } },
      [`summary_pdf@${ASUM}`]: { value: { matches: 1, clicked: true }, download: { url: "blob:https://manage.chipply.com/abc", name: "Account Summary.pdf" } },
      ...o.selects,
    } });
}
const stepCalls = (env: ReturnType<typeof setup>, step: string) => env.browser.sent.filter(m => m.method === "Runtime.evaluate" && downloadStepOf(m.params.expression) === step).length;

test("downloads: walks to the store page, downloads both reports once each and returns both files", async () => {
  const env = downloadSetup();
  const r = await env.live.downloadReports("ctx_1", { salesId: SID, storeName: STORE });
  assert.equal(r.stop, null, JSON.stringify(r.stop) + JSON.stringify(r.steps));
  assert.equal(r.dataExport?.name, "Data-Export-All-Results.csv"); assert.deepEqual(r.dataExport?.data, CSV);
  assert.equal(r.accountSummary?.name, "Account Summary.pdf"); assert.deepEqual(r.accountSummary?.data, PDF);
  for (const s of ["menu:data_export", "export_control", "all_results", "menu:account_summary", "summary_download", "summary_pdf"]) assert.equal(stepCalls(env, s), 1, s);
  assert.deepEqual(r.downloadHosts.sort(), ["blob (made in the page)", "manage.chipply.com"]);
  const navs = navsOf(env);
  assert.equal(navs.filter(u => u === SETTINGS).length, 1, "returns once to the already-verified store page");
  assert.ok(!navs.some(u => u === DE || u === ASUM), "report addresses are never constructed or opened directly");
  const sess = env.api.calls.find(c => c.path === "/v1/sessions" && c.method === "POST")!.body;
  assert.equal(sess.browserSettings.context.persist, false); assert.deepEqual(sess.browserSettings.allowedDomains, ["manage.chipply.com"]);
  assert.equal(sess.browserSettings.recordSession, false);
  assert.ok(env.browser.sent.some(m => m.method === "Browser.setDownloadBehavior" && m.params.behavior === "allow"));
  assert.ok(env.api.calls.some(c => c.method === "POST" && /^\/v1\/sessions\/sess_/.test(c.path) && c.body?.status === "REQUEST_RELEASE"), "browser released");
  assert.doesNotMatch(JSON.stringify(r.steps), /SECRET|v=SECRETV/);
});

test("downloads: an ambiguous Export control stops before anything else is clicked", async () => {
  const env = downloadSetup({ selects: { [`export_control@${DE}`]: { value: { matches: 2, blocked: "controls-ambiguous", clicked: false, controls: ["export", "export"] } } } });
  const r = await env.live.downloadReports("ctx_1", { salesId: SID, storeName: STORE });
  assert.equal(r.stop?.code, "path_not_verified"); assert.match(r.stop!.message, /controls ambiguous/);
  assert.equal(stepCalls(env, "all_results"), 0); assert.equal(stepCalls(env, "menu:account_summary"), 0);
  assert.deepEqual(r.diagnostics[0], { step: "export_control", blocked: "controls-ambiguous", matches: 2, controls: ["export"], page: null });
  assert.equal(r.dataExport, null);
});

test("downloads: a canceled download (e.g. blocked domain) stops and names only the host", async () => {
  const env = downloadSetup({ selects: { [`summary_pdf@${ASUM}`]: { value: { matches: 1, clicked: true }, download: { url: "https://files.example-cdn.com/x/y.pdf?sig=SECRET", name: "a.pdf", state: "canceled" } } } });
  const r = await env.live.downloadReports("ctx_1", { salesId: SID, storeName: STORE });
  assert.equal(r.stop?.code, "provider_policy"); assert.match(r.stop!.message, /files\.example-cdn\.com/);
  assert.doesNotMatch(JSON.stringify(r), /SECRET|\/x\/y\.pdf/);
});

test("downloads: a summary click that starts no download stops, says what was clicked, and only looks (never clicks again)", async () => {
  const env = downloadSetup({ selects: { [`summary_download@${ASUM}`]: { value: { matches: 1, clicked: true, controls: ["icon mdi-download", "at y60 x2500"] } }, [`summary_pdf@${ASUM}`]: { value: { matches: 1, clicked: true } } } });
  const r = await env.live.downloadReports("ctx_1", { salesId: SID, storeName: STORE });
  assert.equal(r.stop?.code, "missing_report");
  assert.equal(stepCalls(env, "summary_download"), 1, "the download arrow is clicked exactly once");
  assert.equal(stepCalls(env, "summary_pdf"), 1, "Generate PDF is chosen exactly once");
  assert.ok(r.steps.some(s => /Clicked the Account Summary's download arrow, once \(icon mdi-download, at y60 x2500\)/.test(s.note)), JSON.stringify(r.steps));
  assert.ok(r.steps.some(s => /No Account Summary download started within 60 seconds/.test(s.note)));
  assert.ok(r.diagnostics.some(d => d.step === "after_summary_click"));
  assert.ok(env.browser.sent.some(m => m.method === "Target.setDiscoverTargets"));
});

test("downloads: a Data Export page for another store stops", async () => {
  const env = downloadSetup({ dePage: page(DE, { lines: ["Data Export", "Sales ID: 777777"] }) });
  const r = await env.live.downloadReports("ctx_1", { salesId: SID, storeName: STORE });
  assert.equal(r.stop?.code, "changed_store");
  assert.equal(stepCalls(env, "export_control"), 0);
});

test("downloads: two PDFs in the session cannot be told apart, so nothing is returned", async () => {
  const env = downloadSetup({ zip: makeZip([{ name: "a.csv", data: CSV }, { name: "a.pdf", data: PDF }, { name: "b.pdf", data: PDF }]) });
  const r = await env.live.downloadReports("ctx_1", { salesId: SID, storeName: STORE });
  assert.equal(r.stop?.code, "ambiguous"); assert.equal(r.accountSummary, null);
});

test("downloads: refused in the published Hub unless the automatic-download feature allows it", async () => {
  const api = fakeApi(); const browser = fakeBrowser(site());
  const pub = createLiveChipplyReportProvider({ apiKey: KEY, fetch: api.fetchImpl, openSocket: browser.open, isDeployment: true, sleep: async () => {} });
  await assert.rejects(pub.downloadReports("ctx_1", { salesId: SID, storeName: STORE }), /outside development/);
  await assert.rejects(pub.createContext(), /outside development/);
  assert.equal(api.calls.length, 0);
});
