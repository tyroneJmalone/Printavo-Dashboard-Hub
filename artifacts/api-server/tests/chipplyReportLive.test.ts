// Fake-only tests for the LIVE saved-session Chipply report provider.
// Browserbase and the browser are both fakes: no network, no real browser, no Chipply.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CdpSocket } from "../src/lib/finance/reportBrowser/browserbase";
import { createLiveChipplyReportProvider } from "../src/lib/finance/reportBrowser/chipplyReportLive";
import { describeUrl, FOCUS_SEARCH_SCRIPT, planHop, READ_PAGE_SCRIPT, READY_SCRIPT, sanitizeSearchDiagnostics, searchBlocker, type PageRead } from "../src/lib/finance/reportBrowser/chipplyReportPage";
import { createChipplyReportPilot, type PilotRecord } from "../src/lib/finance/reportBrowser/chipplyReportPilot";
import { createSyntheticPilotProvider } from "../src/lib/finance/reportBrowser/chipplyReportProvider";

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
      lines: ["Mint Printworks", STORE, `Sales ID: ${SID}`, "Status: Finalized 11/22/2026", "Total Fundraising $1,234.50", "PROFIT CHECK", "Make check payable to Lincoln Boosters"],
      ...over.report,
    }),
  };
  return pages;
}

type Field = Record<string, unknown>;
/** fields[url] = what the focus script finds; results[url] = page read after digits are typed there. */
function fakeBrowser(pages: Record<string, PageRead>, fields: Record<string, Field> = {}, results: Record<string, PageRead | ((text: string) => PageRead)> = {}) {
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
          result = { result: { value: m.params.expression === READY_SCRIPT ? "complete|100" : m.params.expression === FOCUS_SEARCH_SCRIPT ? (fields[current] ?? {}) : p } };
        }
        queueMicrotask(() => onMsg(JSON.stringify({ id: m.id, result })));
      },
      close() { s.closed = true; }, onMessage(fn) { onMsg = fn; }, onError(fn) { onErr = fn; },
    };
  };
  return { open, sent, sockets };
}

function fakeApi(opts: { contextStillThere?: boolean } = {}) {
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

function setup(o: { pages?: Record<string, PageRead>; api?: ReturnType<typeof fakeApi>; fields?: Record<string, Field>; results?: Record<string, PageRead | ((t: string) => PageRead)> } = {}) {
  const api = o.api ?? fakeApi();
  const browser = fakeBrowser(o.pages ?? site(), o.fields, o.results);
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

test("approval needs the dealer/account text the inspection saw; then extraction stages a draft with source path", async () => {
  const env = setup();
  await signedIn(env);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  await assert.rejects(env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: false }), /Tick/);
  await assert.rejects(env.pilot.approveInspection(A, { accountMarker: "Some Other Dealer", confirmed: true }), /does not appear/);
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
  // Account marker missing on a later read
  const pages = site();
  const env = setup({ pages });
  await signedIn(env);
  await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  await env.pilot.approveInspection(A, { accountMarker: "Mint Printworks", confirmed: true });
  const fund = Object.keys(pages).find(k => k.includes("fundraising"))!;
  pages[fund] = { ...pages[fund], headings: ["Other Dealer", STORE, "Fundraising Report"], lines: pages[fund].lines.map(l => l === "Mint Printworks" ? "Other Dealer" : l) };
  const wrong: any = await env.pilot.fetchReport(A, { salesId: SID });
  assert.equal(wrong.ok, false); assert.equal(wrong.stop.code, "wrong_account");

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
  for (const sc of [READ_PAGE_SCRIPT, FOCUS_SEARCH_SCRIPT]) {
    assert.doesNotMatch(sc, /cookie|localStorage|sessionStorage|indexedDB|\.value\b|\.click|dispatchEvent|submit|requestSubmit|keydown|keypress|fetch\(|XMLHttpRequest/i);
  }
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
