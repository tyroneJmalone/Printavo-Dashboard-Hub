// Fake-only tests for the LIVE saved-session Chipply report provider.
// Browserbase and the browser are both fakes: no network, no real browser, no Chipply.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CdpSocket } from "../src/lib/finance/reportBrowser/browserbase";
import { createLiveChipplyReportProvider } from "../src/lib/finance/reportBrowser/chipplyReportLive";
import { describeUrl, planHop, READ_PAGE_SCRIPT, READY_SCRIPT, type PageRead } from "../src/lib/finance/reportBrowser/chipplyReportPage";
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

function fakeBrowser(pages: Record<string, PageRead>) {
  const sent: Array<{ method: string; params: any }> = [];
  const sockets: Array<{ fail: () => void; closed: boolean }> = [];
  const open = (_url: string): CdpSocket => {
    let onMsg: (d: string) => void = () => {}; let onErr: () => void = () => {};
    let current = "about:blank";
    const s = { fail: () => onErr(), closed: false };
    sockets.push(s);
    return {
      opened: Promise.resolve(),
      send(d) {
        const m = JSON.parse(d); sent.push({ method: m.method, params: m.params });
        let result: any = {};
        if (m.method === "Target.getTargets") result = { targetInfos: [{ type: "page", targetId: "t1" }] };
        else if (m.method === "Target.attachToTarget") result = { sessionId: "tab1" };
        else if (m.method === "Page.navigate") current = m.params.url;
        else if (m.method === "Runtime.evaluate") {
          const p = pages[current] ?? page(current, { lines: ["Not found"] });
          result = { result: { value: m.params.expression === READY_SCRIPT ? "complete|100" : p } };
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

function setup(o: { pages?: Record<string, PageRead>; api?: ReturnType<typeof fakeApi> } = {}) {
  const api = o.api ?? fakeApi();
  const browser = fakeBrowser(o.pages ?? site());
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

async function signedIn(env: ReturnType<typeof setup>) {
  await env.pilot.setEnabled(A, true, "live");
  await env.pilot.giveConsent(A, { storeId: "st1", salesId: SID, acknowledged: true });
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

test("no site link with the Sales ID: stops without guessing an address", async () => {
  const env = setup({ pages: site({ root: { links: [{ href: `${M}/ng/store.html?eventid=999999`, text: STORE }] } }) });
  await signedIn(env);
  const r: any = await env.pilot.fetchReport(A, { salesId: SID, mode: "inspect" });
  assert.equal(r.inspection.result.stop.code, "path_not_verified");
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

test("source: read script never touches cookies, storage or field values, and the live provider never types or clicks", () => {
  assert.doesNotMatch(READ_PAGE_SCRIPT, /cookie|localStorage|sessionStorage|indexedDB|\.value\b|\.click|dispatchEvent|submit|fetch\(|XMLHttpRequest/i);
  for (const f of ["src/lib/finance/reportBrowser/chipplyReportLive.ts", "src/lib/finance/reportBrowser/chipplyReportPage.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /getCookies|setCookie|Network\.|Storage\.|Input\.|DOM\.setAttribute|password\s*[:=]/, f);
    assert.doesNotMatch(src, /from\s+"[^"]*(quickbooks|missive|printavo)[^"]*"/i, f);
    assert.doesNotMatch(src, /logger|console\./, `${f} logs nothing`);
    assert.doesNotMatch(src, /api\.browserbase\.com|fetch\(\s*["'`]https/i, `${f} uses the shared client only`);
  }
});
