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
import { chipplyAllowedDomains, chipplySignInPlan, chipplySignInSessionBody } from "../src/lib/finance/reportBrowser/chipplySignInPlan";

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

test("stops before creating a browser when the free plan cannot be confirmed", async () => {
  for (const opts of [{ concurrency: 25 }, { minutes: 55 }, { noUsage: true }]) {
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

test("Chipply sign-in is prepared but cannot start, and its config stays safe", () => {
  const plan = chipplySignInPlan({});
  assert.equal(plan.startable, false); assert.equal(plan.chipplyOpened, false); assert.equal(plan.domainsConfirmed, false);
  assert.ok(plan.needs.some(n => /consent/i.test(n)));
  assert.equal(chipplyAllowedDomains({ CHIPPLY_BROWSER_ALLOWED_DOMAINS: "evil.com" }).confirmed, false);
  const body = chipplySignInSessionBody("ctx1", ["admin.chipply.com"]);
  assert.equal(body.browserSettings.context?.persist, false);
  assert.equal(body.browserSettings.recordSession, false); assert.equal(body.browserSettings.logSession, false);
  assert.equal(body.browserSettings.solveCaptchas, false); assert.equal(body.timeout, 900);
});

test("isolated from QuickBooks and never logs or returns secrets", () => {
  for (const f of ["src/lib/finance/reportBrowser/browserbase.ts", "src/lib/finance/reportBrowser/chipplySignInPlan.ts",
    "src/lib/finance/reportBrowser/store.ts", "src/routes/financeReportBrowser.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /from\s+"[^"]*quickbooks[^"]*"/i, f);
    assert.doesNotMatch(src, /console\.log/, f);
    assert.doesNotMatch(src, /\/debug\b/, `${f} must not request live-view links`);
    assert.doesNotMatch(src, /\/v1\/contexts/, `${f} must not create contexts yet`);
  }
});
