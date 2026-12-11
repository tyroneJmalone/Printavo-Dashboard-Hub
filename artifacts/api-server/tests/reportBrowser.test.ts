/**
 * Report browser (Browserbase pilot) — fakes only. No network, no database,
 * no Browserbase account is touched by these tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertSafeSessionBody, createBrowserbaseClient, scrub, smokeSessionBody, type CdpSocket, type SmokeResult,
} from "../src/lib/finance/reportBrowser/browserbase";
import { CHIPPLY_START_URL, chipplySignInSessionBody, createChipplySignIn, type SignInRecord } from "../src/lib/finance/reportBrowser/chipplySignIn";

const FAKE_KEY = "bb_test_FAKEKEY0123456789abcdefghijklmnop";
const CONNECT = "wss://connect.example.invalid/?signingKey=SECRET_SIGNING_VALUE_0123456789abcdef";

type Call = { method: string; path: string; body: any; key: string | null };
function fakeApi(opts: { concurrency?: number; minutes?: number; createStatus?: number; releaseFails?: boolean; noUsage?: boolean } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const path = input.replace("https://api.browserbase.com", "");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init.method ?? "GET", path, body, key: (init.headers as Record<string, string>)["X-BB-API-Key"] ?? null });
    const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (path === "/v1/projects") return json(200, [{ id: "proj1", concurrency: opts.concurrency ?? 3 }]);
    if (path === "/v1/projects/proj1/usage") return json(200, opts.noUsage ? {} : { browserMinutes: opts.minutes ?? 0, proxyBytes: 0 });
    if (path === "/v1/sessions" && init.method === "POST") {
      if (opts.createStatus) return json(opts.createStatus, { message: `nope ${CONNECT}` });
      return json(201, { id: "sess_abcdef123456", status: "RUNNING", projectId: "proj1", connectUrl: CONNECT, signingKey: "SIGNING" });
    }
    if (path === "/v1/sessions/sess_abcdef123456" && init.method === "POST") return opts.releaseFails ? json(500, {}) : json(200, { status: "COMPLETED" });
    if (path === "/v1/sessions/sess_abcdef123456") return json(200, { status: "COMPLETED" });
    return json(404, {});
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
function fakeSocket(reply: "ok" | "silent" = "ok") {
  const opened: string[] = []; const sent: any[] = []; let closed = 0;
  const open = (url: string): CdpSocket => {
    opened.push(url); let onMsg: (d: string) => void = () => {};
    return {
      opened: Promise.resolve(),
      send(d) { sent.push(JSON.parse(d)); if (reply === "ok") queueMicrotask(() => onMsg(JSON.stringify({ id: 1, result: { product: "Chrome/140.0" } }))); },
      close() { closed++; }, onMessage(fn) { onMsg = fn; }, onError() {},
    };
  };
  return { open, opened, sent, get closed() { return closed; } };
}
const client = (api: ReturnType<typeof fakeApi>, sock: ReturnType<typeof fakeSocket>, extra: { apiKey?: string | undefined; isDeployment?: boolean } = {}) =>
  createBrowserbaseClient({ apiKey: "apiKey" in extra ? extra.apiKey : FAKE_KEY, fetch: api.fetchImpl, openSocket: sock.open, sleep: async () => {}, isDeployment: extra.isDeployment });

const leaks = (r: SmokeResult) => JSON.stringify(r).match(/SECRET_SIGNING|FAKEKEY|wss:|connect\.example|SIGNING"/g);

test("smoke body keeps every confidentiality and free-tier setting", () => {
  const b = smokeSessionBody();
  assertSafeSessionBody(b);
  assert.deepEqual(b.browserSettings, { recordSession: false, logSession: false, solveCaptchas: false, blockAds: false });
  assert.equal(b.proxies, false); assert.equal(b.keepAlive, false); assert.equal(b.timeout, 60);
  assert.ok(!("projectId" in b), "project id is inferred from the key");
});

test("unsafe bodies are refused", () => {
  const bad = [
    { ...smokeSessionBody(), browserSettings: { ...smokeSessionBody().browserSettings, recordSession: true } },
    { ...smokeSessionBody(), browserSettings: { ...smokeSessionBody().browserSettings, logSession: undefined } },
    { ...smokeSessionBody(), browserSettings: { ...smokeSessionBody().browserSettings, solveCaptchas: true } },
    { ...smokeSessionBody(), browserSettings: { ...smokeSessionBody().browserSettings, advancedStealth: true } },
    { ...smokeSessionBody(), browserSettings: { ...smokeSessionBody().browserSettings, verified: true } },
    { ...smokeSessionBody(), proxies: true },
    { ...smokeSessionBody(), keepAlive: true },
    { ...smokeSessionBody(), timeout: 3600 },
    { ...smokeSessionBody(), projectId: "x" },
    { ...smokeSessionBody(), browserSettings: { ...smokeSessionBody().browserSettings, size: "large" } },
  ];
  for (const b of bad) assert.throws(() => assertSafeSessionBody(b), /Refused/);
});

test("successful smoke: free plan checked first, one blank browser, no navigation, released, nothing secret returned", async () => {
  const api = fakeApi(); const sock = fakeSocket();
  const r = await client(api, sock).smokeTest();
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.deepEqual(api.calls.map(c => `${c.method} ${c.path}`).slice(0, 4),
    ["GET /v1/projects", "GET /v1/projects/proj1/usage", "POST /v1/sessions", "POST /v1/sessions/sess_abcdef123456"]);
  assert.equal(api.calls.filter(c => c.method === "POST" && c.path === "/v1/sessions").length, 1, "exactly one browser");
  assert.ok(api.calls.every(c => c.key === FAKE_KEY), "key only sent as header");
  assert.deepEqual(api.calls[3].body, { status: "REQUEST_RELEASE" });
  assert.deepEqual(sock.sent.map(m => m.method), ["Browser.getVersion"], "no Page.navigate or any other command");
  assert.equal(sock.closed, 1);
  assert.equal(r.released, true); assert.equal(r.finalStatus, "COMPLETED"); assert.equal(r.sessionRef, "123456");
  assert.equal(leaks(r), null);
});

test("stops before creating a browser when the plan cannot be confirmed or its included time is nearly used", async () => {
  for (const opts of [{ concurrency: 7 }, { minutes: 55 }, { concurrency: 25, minutes: 5800 }, { noUsage: true }]) {
    const api = fakeApi(opts); const sock = fakeSocket();
    const r = await client(api, sock).smokeTest();
    assert.equal(r.ok, false); assert.equal(r.stoppedBeforeBrowser, true);
    assert.ok(!api.calls.some(c => c.path === "/v1/sessions"), JSON.stringify(opts));
    assert.equal(sock.opened.length, 0);
  }
});

test("no key, or a published deployment, makes no network call", async () => {
  for (const extra of [{ apiKey: undefined }, { isDeployment: true }]) {
    const api = fakeApi(); const sock = fakeSocket();
    const r = await client(api, sock, extra).smokeTest();
    assert.equal(r.ok, false); assert.equal(api.calls.length, 0);
  }
});

test("browser is still released when the connection fails, and errors are scrubbed", async () => {
  const api = fakeApi(); const sock = fakeSocket("silent");
  const r = await createBrowserbaseClient({ apiKey: FAKE_KEY, fetch: api.fetchImpl, openSocket: sock.open, sleep: async () => {} }).smokeTest()
    .catch(e => { throw e; });
  assert.equal(r.ok, false); assert.equal(r.released, true); assert.equal(sock.closed, 1);
  const api2 = fakeApi({ createStatus: 400 });
  const r2 = await client(api2, fakeSocket()).smokeTest();
  assert.equal(r2.ok, false); assert.equal(leaks(r2), null);
});

test("scrub removes URLs and long tokens", () => {
  assert.equal(scrub(`x ${CONNECT} ${FAKE_KEY}`).includes("SECRET"), false);
  assert.equal(scrub(FAKE_KEY).includes("FAKEKEY"), false);
});

test("isolated from QuickBooks and never logs or returns secrets", () => {
  for (const f of ["src/lib/finance/reportBrowser/browserbase.ts", 
    "src/lib/finance/reportBrowser/store.ts", "src/routes/financeReportBrowser.ts", "src/lib/finance/reportBrowser/chipplySignIn.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /from\s+"[^"]*quickbooks[^"]*"/i, f);
    assert.doesNotMatch(src, /console\.log/, f);
    assert.doesNotMatch(src, /logger\.\w+\([^)]*(url|takeover|connectUrl)/i, `${f} must not log links`);
  }
});

// ---- Consented Chipply sign-in ----
const LIVE = "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=TAKEOVER_SECRET_0123456789abcdefghij";
function signInApi(opts: { minutes?: number; failDebug?: boolean; concurrency?: number } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const path = input.replace("https://api.browserbase.com", "");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init.method ?? "GET", path, body, key: (init.headers as Record<string, string>)["X-BB-API-Key"] ?? null });
    const json = (status: number, v: unknown) => new Response(status === 204 ? null : JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (path === "/v1/projects") return json(200, [{ id: "proj1", concurrency: opts.concurrency ?? 3 }]);
    if (path === "/v1/projects/proj1/usage") return json(200, { browserMinutes: opts.minutes ?? 1, proxyBytes: 0 });
    if (path === "/v1/contexts" && init.method === "POST") return json(201, { id: "ctx_1" });
    if (path === "/v1/contexts/ctx_1" && init.method === "DELETE") return json(204, null);
    if (path === "/v1/sessions" && init.method === "POST") return json(201, { id: "sess_zz9999", status: "RUNNING", projectId: "proj1", connectUrl: CONNECT });
    if (path.startsWith("/v1/sessions/sess_zz9999/debug")) return opts.failDebug ? json(500, {}) : json(200, { debuggerFullscreenUrl: LIVE });
    if (path === "/v1/sessions/sess_zz9999" && init.method === "POST") return json(200, { status: "COMPLETED" });
    return json(404, {});
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
function cdpSocket() {
  const sent: any[] = []; let closed = 0; let onErr = () => {};
  const open = (_url: string): CdpSocket => {
    let onMsg: (d: string) => void = () => {};
    return {
      opened: Promise.resolve(),
      send(d) {
        const m = JSON.parse(d); sent.push(m);
        const result = m.method === "Target.getTargets" ? { targetInfos: [{ type: "page", targetId: "T1" }] }
          : m.method === "Target.attachToTarget" ? { sessionId: "S1" } : {};
        queueMicrotask(() => onMsg(JSON.stringify({ id: m.id, result })));
      },
      close() { closed++; }, onMessage(fn) { onMsg = fn; }, onError(fn) { onErr = fn; },
    };
  };
  return { open, sent, get closed() { return closed; }, drop: () => onErr() };
}
function memStore() {
  let rec: SignInRecord | null = null;
  return { get rec() { return rec; }, set(r: SignInRecord | null) { rec = r; },
    async load() { return rec; }, async save(r: SignInRecord) { rec = structuredClone(r); }, async clear() { rec = null; } };
}
function mgr(api: ReturnType<typeof signInApi>, sock: ReturnType<typeof cdpSocket>, store = memStore()) {
  const timers: Array<() => void> = [];
  const m = createChipplySignIn({ apiKey: FAKE_KEY, fetch: api.fetchImpl, openSocket: sock.open, store,
    setTimer: (fn) => { timers.push(fn); return { cancel() {} }; } });
  return { m, store, timers };
}

test("sign-in session body: dedicated non-persisted profile, manage.chipply.com only, safe settings", () => {
  const b = chipplySignInSessionBody("ctx1");
  assert.deepEqual(b.browserSettings.context, { id: "ctx1", persist: false });
  assert.deepEqual(b.browserSettings.allowedDomains, ["manage.chipply.com"]);
  assert.equal(b.browserSettings.recordSession, false); assert.equal(b.browserSettings.logSession, false);
  assert.equal(b.browserSettings.solveCaptchas, false); assert.equal(b.proxies, false); assert.equal(b.keepAlive, false);
  assert.equal(b.timeout, 900);
});

test("start opens only the Chipply sign-in page, then sends nothing else; link goes only to the starter", async () => {
  const api = signInApi(); const sock = cdpSocket(); const { m, store } = mgr(api, sock);
  const r = await m.start("tyler@x");
  assert.equal(r.takeover.url, LIVE);
  assert.deepEqual(sock.sent.map(x => x.method), ["Target.getTargets", "Target.attachToTarget", "Page.navigate"]);
  assert.equal(sock.sent[2].params.url, CHIPPLY_START_URL); assert.equal(sock.sent[2].sessionId, "S1");
  assert.ok(!sock.sent.some(x => /Input\.|Runtime\.|DOM\.|Network\.getCookies|Storage\./.test(x.method)), "no typing, reading or cookie access");
  assert.ok(api.calls.some(c => c.path === "/v1/sessions/sess_zz9999/debug?expiresIn=600"));
  assert.equal(sock.closed, 0, "connection held open (closing would end the session)");
  assert.ok(store.rec && !JSON.stringify(store.rec).match(/TAKEOVER|wss|FAKEKEY/), "stored record holds ids only");
  const st = await m.status("tyler@x");
  assert.equal(st.active, true); assert.equal(st.startedByYou, true);
  assert.ok(!JSON.stringify(st).includes("TAKEOVER"), "status never contains the link");
  assert.equal((await m.status("other@x")).startedByYou, false);
  await assert.rejects(m.reissue("other@x"), /Only the admin who started/);
  assert.equal((await m.reissue("tyler@x")).url, LIVE);
  await assert.rejects(m.start("tyler@x"), /already open/);
});

test("disconnect closes the connection, releases the browser and deletes the profile", async () => {
  const api = signInApi(); const sock = cdpSocket(); const { m, store } = mgr(api, sock);
  await m.start("tyler@x");
  const st = await m.disconnect("someone-else@x");
  assert.equal(st.active, false); assert.equal(sock.closed, 1); assert.equal(store.rec, null);
  assert.ok(api.calls.some(c => c.path === "/v1/sessions/sess_zz9999" && c.body?.status === "REQUEST_RELEASE"));
  assert.ok(api.calls.some(c => c.method === "DELETE" && c.path === "/v1/contexts/ctx_1"));
  await assert.rejects(m.reissue("tyler@x"), /No Chipply sign-in/);
});

test("auto-ends at 15 minutes and when the connection drops", async () => {
  const api = signInApi(); const sock = cdpSocket(); const { m, timers } = mgr(api, sock);
  await m.start("tyler@x");
  timers[0](); await new Promise(r => setTimeout(r, 0));
  const st = await m.status("tyler@x");
  assert.equal(st.active, false); assert.match(st.lastEnded!.reason, /15 minutes/);
  await m.start("tyler@x"); sock.drop(); await new Promise(r => setTimeout(r, 0));
  assert.match((await m.status("tyler@x")).lastEnded!.reason, /dropped/);
});

test("a sign-in left over from a restart is cleaned up before anything else", async () => {
  const api = signInApi(); const sock = cdpSocket(); const store = memStore();
  store.set({ sessionId: "sess_zz9999", contextId: "ctx_1", startedBy: "t", startedAt: "x", expiresAt: "y" });
  const { m } = mgr(api, sock, store);
  const st = await m.status("t");
  assert.equal(st.active, false); assert.match(st.lastEnded!.reason, /restarted/); assert.equal(store.rec, null);
  assert.ok(api.calls.some(c => c.method === "DELETE" && c.path === "/v1/contexts/ctx_1"));
});

test("start refuses without enough free time and cleans up when anything fails", async () => {
  const low = signInApi({ minutes: 41 });
  await assert.rejects(mgr(low, cdpSocket()).m.start("t"), /Not enough browser time/);
  assert.ok(!low.calls.some(c => c.path === "/v1/contexts" || c.path === "/v1/sessions"));
  const bad = signInApi({ failDebug: true }); const sock = cdpSocket(); const { m, store } = mgr(bad, sock);
  await assert.rejects(m.start("t"));
  assert.equal(sock.closed, 1); assert.equal(store.rec, null);
  assert.ok(bad.calls.some(c => c.body?.status === "REQUEST_RELEASE"));
  assert.ok(bad.calls.some(c => c.method === "DELETE" && c.path === "/v1/contexts/ctx_1"));
  assert.equal((await m.status("t")).active, false);
});

test("no key or a published deployment never reaches Browserbase", async () => {
  for (const extra of [{ apiKey: undefined }, { isDeployment: true }]) {
    const api = signInApi();
    const m = createChipplySignIn({ apiKey: FAKE_KEY, ...extra, fetch: api.fetchImpl, openSocket: cdpSocket().open, store: memStore() });
    await assert.rejects(m.start("t")); assert.equal(api.calls.length, 0);
  }
});

test("paid plans: Developer concurrency is recognised and uses its included time (no overage)", async () => {
  const api = fakeApi({ concurrency: 25, minutes: 120 }); const sock = fakeSocket();
  const r = await client(api, sock).smokeTest();
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.equal(r.plan.planName, "Developer"); assert.equal(r.plan.includedMinutes, 6000);
  // The sign-in that the Free cap refused at 41 minutes is allowed on Developer.
  const dev = signInApi({ minutes: 41, concurrency: 25 });
  const { m } = mgr(dev, cdpSocket());
  const out = await m.start("t");
  assert.ok(out.takeover.url);
  await m.disconnect("t").catch(() => undefined);
});
