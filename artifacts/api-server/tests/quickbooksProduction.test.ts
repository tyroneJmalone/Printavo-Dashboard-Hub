/**
 * QuickBooks PRODUCTION connection — synthetic fixtures only. No network beyond a
 * loopback test server, no database, no Intuit credentials: every provider response
 * below is fabricated and every outbound request goes to an injected fake.
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import {
  createProductionService, readProductionConfig, isAllowedProductionRead, PRODUCTION_CONNECTION_REVIEWED,
  PRODUCTION_READINESS_GAPS, QB_PRODUCTION_API_BASE, QB_PRODUCTION_DISCOVERY_URL, DISCOVERY_CACHE_MS, isIntuitEndpoint, resetDiscoveryCacheForTests, cleanIntuitTid, memoryIntuitTidLog, TID_HISTORY_LIMIT, QB_PROD_CALLBACK_PATH, QB_PROD_BINDING_COOKIE, QB_PROD_STORE_PREFIX,
  type ProductionConnection, type ProductionStore,
} from "../src/lib/quickbooks/production";
import {
  createSandboxService, readSandboxConfig, sealSecret, openSecret, QB_SANDBOX_API_BASE, QB_TOKEN_URL, QB_REVOKE_URL,
  QB_BINDING_COOKIE, QB_CALLBACK_PATH, type PendingState,
} from "../src/lib/quickbooks/sandbox";
import { createQuickBooksProductionRouter } from "../src/routes/quickbooksProduction";
import { createQuickBooksSandboxRouter } from "../src/routes/quickbooksSandbox";

const PROD_KEY = "fixture-production-token-key-0123456789abcdef";
const PROD_ENV = {
  REPLIT_DEPLOYMENT: "1",
  QUICKBOOKS_PRODUCTION_ENABLED: "true",
  QUICKBOOKS_PRODUCTION_CLIENT_ID: "fixture-prod-client-id",
  QUICKBOOKS_PRODUCTION_CLIENT_SECRET: "fixture-prod-client-secret",
  QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY: PROD_KEY,
  QUICKBOOKS_PRODUCTION_REDIRECT_URI: "https://hub.example.test/api/auth/quickbooks/callback",
  SESSION_SECRET: "fixture-session-secret",
};
const SANDBOX_ENV = {
  QUICKBOOKS_SANDBOX_DEV_ENABLED: "true", QUICKBOOKS_SANDBOX_CLIENT_ID: "fixture-client-id",
  QUICKBOOKS_SANDBOX_CLIENT_SECRET: "fixture-client-secret", SESSION_SECRET: "fixture-session-secret",
  REPLIT_DEV_DOMAIN: "example-dev.test",
};
/** Synthetic only: reviewed=true is passed explicitly; the real code gate stays false. */
const enabledConfig = () => readProductionConfig(PROD_ENV, true);

function memoryStore<C>() {
  let chain: Promise<unknown> = Promise.resolve();
  const s = {
    conn: null as C | null, state: null as PendingState | null,
    async putState(p: PendingState) { s.state = p; },
    async takeState() { const p = s.state; s.state = null; return p; },
    async read() { return s.conn; },
    withConnectionLock<T>(fn: (c: C | null, tx: { save(n: C): Promise<void>; remove(): Promise<void> }) => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        let pending = s.conn; let touched = false;
        const r = await fn(s.conn, { async save(n) { pending = n; touched = true; }, async remove() { pending = null; touched = true; } });
        if (touched) s.conn = pending;
        return r;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return s;
}
type Call = { url: string; init: RequestInit };
function fakeFetch(handler: (url: string, init: RequestInit) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return handler(url, init); }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenBody = (n: number) => ({ access_token: `fixture-prod-access-${n}`, refresh_token: `fixture-prod-refresh-${n}`, expires_in: 3600, x_refresh_token_expires_in: 8_640_000 });
const REALM = "9341450000000001";
const companyBody = { CompanyInfo: { CompanyName: "Fixture Printworks", LegalName: "Fixture Printworks LLC", Country: "US", Email: { Address: "x@fixture.test" } } };
const accountBody = { QueryResponse: { Account: [
  { Id: "35", Name: "Checking", AccountType: "Bank", AccountSubType: "Checking", Classification: "Asset", Active: true, CurrentBalance: 12345.67, AcctNum: "9999" },
  { Id: "7", Name: "Advertising", AccountType: "Expense", AccountSubType: "AdvertisingPromotional", Classification: "Expense", Active: true, CurrentBalance: 0 },
] } };
const DISCOVERY = { issuer: "https://oauth.platform.intuit.com/op/v1", authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2",
  token_endpoint: QB_TOKEN_URL, revocation_endpoint: QB_REVOKE_URL, userinfo_endpoint: "https://accounts.platform.intuit.com/v1/openid_connect/userinfo" };
function providerHandler(url: string) {
  if (url === QB_PRODUCTION_DISCOVERY_URL) return json(DISCOVERY);
  if (url === QB_TOKEN_URL) return json(tokenBody(1));
  if (url === QB_REVOKE_URL) return new Response(null, { status: 200 });
  if (url.includes("/companyinfo/")) return json(companyBody);
  if (url.includes("/query?")) return json(accountBody);
  return json({}, 404);
}
async function connectedProd() {
  const store = memoryStore<ProductionConnection>();
  const { f, calls } = fakeFetch(providerHandler);
  const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f });
  const { authorizeUrl, binding } = await svc.startAuthorization("7");
  const state = new URL(authorizeUrl).searchParams.get("state")!;
  await svc.completeAuthorization({ state, code: "fixture-code", realmId: REALM, staffId: "7", binding });
  return { store, svc, calls };
}

// ---------------- fail-closed gates ----------------
test("code gate: approved for go-live 2026-12-05; with it off, nothing can enable production", () => {
  assert.equal(PRODUCTION_CONNECTION_REVIEWED, true);
  assert.equal(readProductionConfig(PROD_ENV).enabled, true, "published env with all settings enables");
  const off = readProductionConfig(PROD_ENV, false);
  assert.equal(off.enabled, false);
  assert.ok(off.disabledReasons.some(r => r.includes("not been reviewed")));
});

test("the development workspace stays disabled even with production keys present", () => {
  const dev = readProductionConfig({ ...PROD_ENV, REPLIT_DEPLOYMENT: undefined });
  assert.equal(dev.enabled, false);
  assert.ok(dev.disabledReasons.some(r => r.includes("published Hub")));
});

test("disabled in the development workspace even with every other gate satisfied", () => {
  const { REPLIT_DEPLOYMENT: _ignored, ...devEnv } = PROD_ENV;
  const c = readProductionConfig({ ...devEnv, REPLIT_DEV_DOMAIN: "example-dev.test" }, true);
  assert.equal(c.enabled, false);
  assert.ok(c.disabledReasons.some(r => r.includes("published Hub")));
  assert.equal(readProductionConfig({}, true).enabled, false);
  assert.equal(enabledConfig().enabled, true, "synthetic all-gates config enables");
});

test("each missing or unsafe production setting fails closed, naming settings only", () => {
  const cases: Record<string, string | undefined>[] = [
    { QUICKBOOKS_PRODUCTION_ENABLED: "1" },
    { QUICKBOOKS_PRODUCTION_CLIENT_ID: "" },
    { QUICKBOOKS_PRODUCTION_CLIENT_SECRET: "" },
    { QUICKBOOKS_PRODUCTION_CLIENT_ID: "same", QUICKBOOKS_SANDBOX_CLIENT_ID: "same" },
    { QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY: "" },
    { QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY: "short" },
    { QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY: "fixture-session-secret-padded-to-32-chars!", SESSION_SECRET: "fixture-session-secret-padded-to-32-chars!" },
    { QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY: PROD_KEY, QUICKBOOKS_TOKEN_ENCRYPTION_KEY: PROD_KEY },
    { QUICKBOOKS_PRODUCTION_REDIRECT_URI: "" },
    { QUICKBOOKS_PRODUCTION_REDIRECT_URI: "http://hub.example.test/api/auth/quickbooks/callback" },
    { QUICKBOOKS_PRODUCTION_REDIRECT_URI: "https://hub.example.test/api/auth/quickbooks-sandbox/callback" },
    { QUICKBOOKS_PRODUCTION_REDIRECT_URI: "https://abc-00.picard.replit.dev/api/auth/quickbooks/callback" },
    { QUICKBOOKS_PRODUCTION_REDIRECT_URI: "https://example-dev.test/api/auth/quickbooks/callback", REPLIT_DEV_DOMAIN: "example-dev.test" },
    { QUICKBOOKS_PRODUCTION_REDIRECT_URI: "https://localhost/api/auth/quickbooks/callback" },
  ];
  for (const override of cases) {
    const c = readProductionConfig({ ...PROD_ENV, ...override }, true);
    assert.equal(c.enabled, false, JSON.stringify(Object.keys(override)));
    const text = c.disabledReasons.join(" ");
    for (const secret of ["fixture-prod-client-secret", PROD_KEY, "fixture-session-secret"]) assert.ok(!text.includes(secret));
  }
});

test("disabled service refuses connect, callback and verification without consuming state or calling out", async () => {
  const store = memoryStore<ProductionConnection>();
  store.state = { stateHash: "h", bindingHash: "b", staffId: "7", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const { f, calls } = fakeFetch(providerHandler);
  const svc = createProductionService({ config: readProductionConfig(PROD_ENV, false), store: store as ProductionStore, fetch: f });
  await assert.rejects(svc.startAuthorization("7"), { code: "disabled" });
  await assert.rejects(svc.completeAuthorization({ state: "s", code: "c", realmId: REALM, staffId: "7", binding: "b" }), { code: "disabled" });
  await assert.rejects(svc.verifyIdentity(), { code: "disabled" });
  assert.ok(store.state, "pending state untouched");
  assert.equal(calls.length, 0);
  const st = await svc.status();
  assert.equal(st.enabled, false);
  assert.equal(st.writeCapability, false);
  assert.ok(st.readinessGaps.some(g => g.id === "hosting-region" && g.state === "unknown"));
});

test("readiness gaps never invent policy URLs or region", () => {
  for (const id of ["hosting-region"]) {
    const g = PRODUCTION_READINESS_GAPS.find(x => x.id === id)!;
    assert.equal(g.state, "unknown");
    assert.ok(!/https?:\/\//.test(g.note));
  }
});

// ---------------- separation from the sandbox ----------------
test("production and sandbox use separate routes, cookies, storage, keys and hosts", () => {
  assert.notEqual(QB_PROD_CALLBACK_PATH, QB_CALLBACK_PATH);
  assert.notEqual(QB_PROD_BINDING_COOKIE, QB_BINDING_COOKIE);
  assert.notEqual(QB_PROD_STORE_PREFIX, "quickbooks_sandbox_development");
  assert.notEqual(QB_PRODUCTION_API_BASE, QB_SANDBOX_API_BASE);
  // The sandbox config never accepts the production callback, and vice versa.
  assert.equal(readSandboxConfig({ ...SANDBOX_ENV, QUICKBOOKS_SANDBOX_REDIRECT_URI: "https://h.test/api/auth/quickbooks/callback" }).enabled, false);
  // A sandbox-sealed token cannot be opened as production even with the same secret and label.
  const sealed = sealSecret("shared", "tok", "realm");
  assert.throws(() => openSecret("shared", sealed, "realm", "hub-quickbooks-production"));
  assert.equal(openSecret("shared", sealed, "realm"), "tok");
});

test("a sandbox connection record is never treated as a production connection", async () => {
  const sandboxStore = memoryStore<ProductionConnection>();
  const { f: sf } = fakeFetch(() => json(tokenBody(9)));
  const sandbox = createSandboxService({ config: readSandboxConfig(SANDBOX_ENV), store: sandboxStore as never, fetch: sf });
  const { authorizeUrl, binding } = await sandbox.startAuthorization("7");
  await sandbox.completeAuthorization({ state: new URL(authorizeUrl).searchParams.get("state")!, code: "c", realmId: "123", staffId: "7", binding });
  // Even if a sandbox record were placed in the production store, production refuses it.
  const { f, calls } = fakeFetch(providerHandler);
  const prod = createProductionService({ config: enabledConfig(), store: sandboxStore as ProductionStore, fetch: f });
  await assert.rejects(prod.verifyIdentity(), { code: "not_connected" });
  assert.equal(calls.length, 0);
});

test("production disconnect removes only the production connection", async () => {
  const { store, svc } = await connectedProd();
  const sandboxStore = memoryStore<ProductionConnection>();
  sandboxStore.conn = { environment: "sandbox" } as never;
  const r = await svc.disconnect();
  assert.deepEqual(r, { removed: true, revoked: true });
  assert.equal(store.conn, null);
  assert.ok(sandboxStore.conn, "sandbox record untouched");
});

// ---------------- first live verification is read-only ----------------
test("verification reads only company identity and account metadata with GET on the production host", async () => {
  const { svc, calls } = await connectedProd();
  const before = calls.length;
  const out = await svc.verifyIdentity();
  const reads = calls.slice(before);
  assert.equal(reads.length, 2);
  for (const c of reads) {
    assert.equal(c.init.method, "GET");
    assert.ok(c.url.startsWith(`${QB_PRODUCTION_API_BASE}/v3/company/${REALM}/`));
    assert.equal(c.init.body, undefined);
  }
  assert.ok(reads[0].url.includes(`/companyinfo/${REALM}`));
  assert.ok(decodeURIComponent(reads[1].url).includes("select * from Account"));
  assert.deepEqual(out.company, { name: "Fixture Printworks", legalName: "Fixture Printworks LLC", country: "US" });
  assert.equal(out.accountCount, 2);
  assert.equal(out.writeCapability, false);
  const text = JSON.stringify(out);
  for (const leak of ["12345.67", "CurrentBalance", "9999", "x@fixture.test", "fixture-prod-access", "fixture-prod-refresh"]) assert.ok(!text.includes(leak), leak);
});

test("the request allowlist permits only the two reads; writes, other entities and the sandbox host are refused", () => {
  const base = `${QB_PRODUCTION_API_BASE}/v3/company/${REALM}`;
  assert.equal(isAllowedProductionRead("GET", `${base}/companyinfo/${REALM}?minorversion=75`, REALM), true);
  for (const [m, u] of [
    ["POST", `${base}/companyinfo/${REALM}?minorversion=75`],
    ["POST", `${base}/vendor?minorversion=75`],
    ["POST", `${base}/purchase?minorversion=75`],
    ["GET", `${base}/vendor/1?minorversion=75`],
    ["GET", `${base}/query?query=${encodeURIComponent("select * from Vendor")}&minorversion=75`],
    ["GET", `${QB_SANDBOX_API_BASE}/v3/company/${REALM}/companyinfo/${REALM}?minorversion=75`],
    ["DELETE", `${base}/companyinfo/${REALM}?minorversion=75`],
    ["GET", `${base}/companyinfo/111?minorversion=75`],
  ] as const) assert.equal(isAllowedProductionRead(m, u, REALM), false, `${m} ${u}`);
});

test("the production service exposes no generic request method; the only write door is the gated Chipply checks client", async () => {
  const { svc, calls } = await connectedProd();
  assert.deepEqual(Object.keys(svc).sort(), ["checksAccounting", "completeAuthorization", "disconnect", "startAuthorization", "status", "verifyIdentity"]);
  calls.length = 0;
  const off = svc.checksAccounting({ writesEnabled: false });
  await assert.rejects(off.request("POST", "/vendor?requestid=abcdefgh12", { DisplayName: "X" }), { code: "request_not_allowed" });
  await assert.rejects(off.request("POST", "/invoice?requestid=abcdefgh12", {}), { code: "request_not_allowed" });
  assert.equal(calls.length, 0);
});

test("tokens are sealed at rest and never appear in status", async () => {
  const { store, svc } = await connectedProd();
  const raw = JSON.stringify(store.conn);
  assert.ok(!raw.includes("fixture-prod-access-1") && !raw.includes("fixture-prod-refresh-1"));
  assert.equal(store.conn!.environment, "production");
  const st = JSON.stringify(await svc.status());
  for (const leak of ["fixture-prod-access", "fixture-prod-refresh", "fixture-prod-client-secret", PROD_KEY, REALM]) assert.ok(!st.includes(leak), leak);
  assert.ok(st.includes("••••0001"));
  // Sealed with the production key context: the sandbox context cannot open it.
  assert.throws(() => openSecret(PROD_KEY, store.conn!.sealedTokens, `quickbooks-production:${REALM}`));
});

test("callback state is single-use, browser-bound and admin-bound", async () => {
  const store = memoryStore<ProductionConnection>();
  const { f } = fakeFetch(providerHandler);
  const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f });
  const a = await svc.startAuthorization("7");
  const state = new URL(a.authorizeUrl).searchParams.get("state")!;
  assert.equal(new URL(a.authorizeUrl).searchParams.get("redirect_uri"), PROD_ENV.QUICKBOOKS_PRODUCTION_REDIRECT_URI);
  await assert.rejects(svc.completeAuthorization({ state, code: "c", realmId: REALM, staffId: "8", binding: a.binding }), { code: "state_invalid" });
  await assert.rejects(svc.completeAuthorization({ state, code: "c", realmId: REALM, staffId: "7", binding: a.binding }), { code: "state_invalid" }, "consumed");
  const b = await svc.startAuthorization("7");
  await assert.rejects(svc.completeAuthorization({ state: new URL(b.authorizeUrl).searchParams.get("state")!, code: "c", realmId: REALM, staffId: "7", binding: "wrong" }), { code: "state_invalid" });
  assert.equal(store.conn, null);
});

// ---------------- routes: admin-only, fail-closed, nothing secret in logs ----------------
async function withServer(router: express.Router, fn: (base: string) => Promise<void>) {
  const app = express(); app.use("/api", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { server.close(); }
}
const logs = () => (globalThis as unknown as { __qbLogs: { level: string; args: unknown[] }[] }).__qbLogs;

test("routes are admin-only and fail closed when disabled (default wiring config)", async () => {
  const store = memoryStore<ProductionConnection>();
  const { f, calls } = fakeFetch(providerHandler);
  const router = createQuickBooksProductionRouter(() => createProductionService({ config: readProductionConfig(PROD_ENV, false), store: store as ProductionStore, fetch: f }));
  await withServer(router, async base => {
    for (const [m, p] of [["GET", "status"], ["POST", "connect"], ["GET", "callback"], ["POST", "verify"], ["POST", "disconnect"]]) {
      const r = await fetch(`${base}/api/auth/quickbooks/${p}`, { method: m, redirect: "manual" });
      assert.equal(r.status, 403, `${m} ${p} without admin`);
    }
    const admin = { "x-test-staff": "admin" };
    const st = await fetch(`${base}/api/auth/quickbooks/status`, { headers: admin });
    assert.equal(st.status, 200);
    assert.equal(st.headers.get("cache-control"), "no-store");
    assert.equal((await st.json()).enabled, false);
    const c = await fetch(`${base}/api/auth/quickbooks/connect`, { method: "POST", headers: admin });
    assert.equal(c.status, 409);
    assert.equal(c.headers.get("set-cookie"), null, "no binding cookie when disabled");
    const cb = await fetch(`${base}/api/auth/quickbooks/callback?state=s&code=c&realmId=${REALM}`, { headers: admin, redirect: "manual" });
    assert.equal(cb.status, 303);
    assert.equal(cb.headers.get("location"), "/settings?group=connections&section=quickbooks&quickbooks_production=disabled");
    assert.equal((await fetch(`${base}/api/auth/quickbooks/verify`, { method: "POST", headers: admin })).status, 409);
  });
  assert.equal(calls.length, 0);
});

test("full synthetic connect → callback → verify → disconnect logs no tokens, codes or secrets", async () => {
  logs().length = 0;
  const store = memoryStore<ProductionConnection>();
  const { f } = fakeFetch(providerHandler);
  const router = createQuickBooksProductionRouter(() => createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f }));
  await withServer(router, async base => {
    const admin = { "x-test-staff": "admin" };
    const c = await fetch(`${base}/api/auth/quickbooks/connect`, { method: "POST", headers: admin });
    const { authorizeUrl } = await c.json();
    const cookie = c.headers.get("set-cookie")!;
    assert.ok(cookie.includes("HttpOnly") && cookie.includes("Secure") && cookie.includes(`Path=${QB_PROD_CALLBACK_PATH}`));
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const cb = await fetch(`${base}/api/auth/quickbooks/callback?state=${state}&code=fixture-auth-code&realmId=${REALM}`,
      { headers: { ...admin, cookie: cookie.split(";")[0] }, redirect: "manual" });
    assert.equal(cb.headers.get("location"), "/settings?group=connections&section=quickbooks&quickbooks_production=connected");
    assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
    const v = await (await fetch(`${base}/api/auth/quickbooks/verify`, { method: "POST", headers: admin })).json();
    assert.equal(v.company.name, "Fixture Printworks");
    const d = await (await fetch(`${base}/api/auth/quickbooks/disconnect`, { method: "POST", headers: admin })).json();
    assert.equal(d.removed, true);
  });
  const logged = JSON.stringify(logs());
  assert.ok(logs().length > 0);
  for (const leak of ["fixture-prod-access", "fixture-prod-refresh", "fixture-auth-code", "fixture-prod-client", PROD_KEY, REALM, "state="]) {
    assert.ok(!logged.includes(leak), leak);
  }
});

test("sandbox routes are unchanged and remain separate from production routes", async () => {
  const { f, calls } = fakeFetch(() => json({}));
  const sandboxRouter = createQuickBooksSandboxRouter(() => createSandboxService({ config: readSandboxConfig({}), store: memoryStore() as never, fetch: f }));
  await withServer(sandboxRouter, async base => {
    const admin = { "x-test-staff": "admin" };
    const s = await (await fetch(`${base}/api/auth/quickbooks-sandbox/status`, { headers: admin })).json();
    assert.equal(s.environment, "sandbox");
    assert.equal((await fetch(`${base}/api/auth/quickbooks/status`, { headers: admin })).status, 404);
  });
  assert.equal(calls.length, 0);
});

// ---- Intuit OAuth discovery document ----
test("OAuth endpoints come from Intuit's discovery document, fetched once and cached for 24 hours", async () => {
  resetDiscoveryCacheForTests();
  let t = new Date("2026-12-05T12:00:00Z");
  const custom = { ...DISCOVERY, authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2-next",
    token_endpoint: "https://oauth.platform.intuit.com/oauth2/v2/tokens/bearer", revocation_endpoint: "https://developer.api.intuit.com/v3/oauth2/tokens/revoke" };
  const { f, calls } = fakeFetch((url) => {
    if (url === QB_PRODUCTION_DISCOVERY_URL) return json(custom);
    if (url === custom.token_endpoint) return json(tokenBody(1));
    if (url === custom.revocation_endpoint) return new Response(null, { status: 200 });
    return json({}, 404);
  });
  const store = memoryStore<ProductionConnection>();
  const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f, now: () => t });
  const { authorizeUrl, binding } = await svc.startAuthorization("7");
  assert.ok(authorizeUrl.startsWith("https://appcenter.intuit.com/connect/oauth2-next?"));
  const state = new URL(authorizeUrl).searchParams.get("state")!;
  await svc.completeAuthorization({ state, code: "c", realmId: REALM, staffId: "7", binding });
  assert.ok(calls.some(c => c.url === custom.token_endpoint), "token exchange used the discovered address");
  assert.ok(!calls.some(c => c.url === QB_TOKEN_URL), "never used the old hard-coded token address");
  assert.equal(calls.filter(c => c.url === QB_PRODUCTION_DISCOVERY_URL).length, 1, "cached within 24 hours");
  t = new Date(t.getTime() + DISCOVERY_CACHE_MS + 1);
  const r = await svc.disconnect();
  assert.deepEqual(r, { removed: true, revoked: true });
  assert.equal(calls.filter(c => c.url === QB_PRODUCTION_DISCOVERY_URL).length, 2, "refetched after 24 hours");
  assert.ok(calls.some(c => c.url === custom.revocation_endpoint));
  resetDiscoveryCacheForTests();
});

test("discovery fails closed: unreachable or non-Intuit addresses stop connect before any state is stored", async () => {
  for (const bad of [
    () => json({}, 503),
    () => json({ ...DISCOVERY, token_endpoint: "https://evil.example.com/token" }),
    () => json({ ...DISCOVERY, authorization_endpoint: "http://appcenter.intuit.com/connect/oauth2" }),
    () => json({ ...DISCOVERY, revocation_endpoint: "https://developer.api.intuit.com.evil.test/revoke" }),
    () => json({ authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2" }),
  ]) {
    resetDiscoveryCacheForTests();
    const { f, calls } = fakeFetch((url) => url === QB_PRODUCTION_DISCOVERY_URL ? bad() : json({}, 404));
    const store = memoryStore<ProductionConnection>();
    const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f });
    await assert.rejects(svc.startAuthorization("7"), (e: Error & { code?: string }) => e.code === "discovery_failed");
    assert.equal(await store.takeState(), null, "no pending authorization stored");
    assert.deepEqual(calls.map(c => c.url), [QB_PRODUCTION_DISCOVERY_URL], "nothing but the discovery read was sent");
  }
  resetDiscoveryCacheForTests();
});

test("disconnect still removes the local connection when discovery is unavailable", async () => {
  const { store } = await connectedProd();
  resetDiscoveryCacheForTests();
  const { f, calls } = fakeFetch(() => json({}, 503));
  const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f });
  assert.deepEqual(await svc.disconnect(), { removed: true, revoked: false });
  assert.equal(await store.read(), null);
  assert.ok(calls.every(c => c.url === QB_PRODUCTION_DISCOVERY_URL));
  resetDiscoveryCacheForTests();
});

test("disabled connection never fetches the discovery document", async () => {
  resetDiscoveryCacheForTests();
  const { f, calls } = fakeFetch(() => json(DISCOVERY));
  const store = memoryStore<ProductionConnection>();
  const svc = createProductionService({ config: readProductionConfig(PROD_ENV, false), store: store as ProductionStore, fetch: f });
  await assert.rejects(svc.startAuthorization("7"));
  await svc.status();
  assert.equal(calls.length, 0);
});

test("Intuit endpoint check accepts only HTTPS intuit.com hosts", () => {
  for (const ok of ["https://appcenter.intuit.com/connect/oauth2", "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", "https://developer.api.intuit.com/v2/oauth2/tokens/revoke"]) assert.ok(isIntuitEndpoint(ok), ok);
  for (const bad of ["http://appcenter.intuit.com/x", "https://intuit.com.evil.test/x", "https://evilintuit.com/x", "https://appcenter.intuit.com:8443/x", "https://u:p@appcenter.intuit.com/x", "not a url"]) assert.ok(!isIntuitEndpoint(bad), bad);
});

// ---- intuit_tid capture ----
test("failed Intuit responses record intuit_tid with step and status only; successes record nothing", async () => {
  resetDiscoveryCacheForTests();
  const tidLog = memoryIntuitTidLog();
  const store = memoryStore<ProductionConnection>();
  let failReads = false;
  const { f } = fakeFetch((url) => {
    if (url === QB_PRODUCTION_DISCOVERY_URL) return json(DISCOVERY);
    if (url === QB_TOKEN_URL) return json(tokenBody(1));
    if (failReads && url.includes("/companyinfo/")) return new Response(JSON.stringify({ Fault: { Error: [{ Detail: "fixture-secret-detail" }] } }), { status: 500, headers: { intuit_tid: "1-abc123-def456" } });
    if (url.includes("/companyinfo/")) return json(companyBody);
    if (url.includes("/query?")) return json(accountBody);
    return json({}, 404);
  });
  const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f, tidLog });
  const { authorizeUrl, binding } = await svc.startAuthorization("7");
  await svc.completeAuthorization({ state: new URL(authorizeUrl).searchParams.get("state")!, code: "c", realmId: REALM, staffId: "7", binding });
  await svc.verifyIdentity();
  assert.deepEqual(await tidLog.recent(), [], "successful calls record nothing");
  failReads = true;
  await assert.rejects(svc.verifyIdentity());
  const rec = await tidLog.recent();
  assert.equal(rec.length, 1);
  assert.equal(rec[0].step, "company_info");
  assert.equal(rec[0].httpStatus, 500);
  assert.equal(rec[0].intuitTid, "1-abc123-def456");
  assert.deepEqual(Object.keys(rec[0]).sort(), ["at", "httpStatus", "intuitTid", "step"]);
  const st = await svc.status();
  assert.equal(st.intuitFailures[0].intuitTid, "1-abc123-def456");
  const text = JSON.stringify(st);
  for (const leak of ["fixture-secret-detail", REALM, "fixture-prod-access", "fixture-prod-refresh"]) assert.ok(!text.includes(leak), leak);
  resetDiscoveryCacheForTests();
});

test("token and revoke failures are labeled; a broken log never breaks the action", async () => {
  const { store } = await connectedProd();
  resetDiscoveryCacheForTests();
  const broken = { async record() { throw new Error("db down"); }, async recent() { throw new Error("db down"); } };
  const { f } = fakeFetch((url) => url === QB_PRODUCTION_DISCOVERY_URL ? json(DISCOVERY)
    : url === QB_REVOKE_URL ? new Response(null, { status: 503, headers: { intuit_tid: "rv-1" } }) : json({}, 404));
  const svc = createProductionService({ config: enabledConfig(), store: store as ProductionStore, fetch: f, tidLog: broken });
  assert.deepEqual(await svc.disconnect(), { removed: true, revoked: false });
  assert.deepEqual((await svc.status()).intuitFailures, []);
  const tidLog = memoryIntuitTidLog();
  const { store: s2 } = await connectedProd();
  resetDiscoveryCacheForTests();
  const g = fakeFetch((url) => url === QB_PRODUCTION_DISCOVERY_URL ? json(DISCOVERY)
    : url === QB_REVOKE_URL ? new Response(null, { status: 503, headers: { intuit_tid: "rv-2" } }) : json({}, 404));
  await createProductionService({ config: enabledConfig(), store: s2 as ProductionStore, fetch: g.f, tidLog }).disconnect();
  assert.equal((await tidLog.recent())[0].step, "revoke");
  assert.equal((await tidLog.recent())[0].intuitTid, "rv-2");
  resetDiscoveryCacheForTests();
});

test("intuit_tid values are sanitized and history is capped", async () => {
  assert.equal(cleanIntuitTid("1-6543abcd-ef01"), "1-6543abcd-ef01");
  for (const bad of [null, "", "<script>", "a b", "x".repeat(101), "tid\nInjected"]) assert.equal(cleanIntuitTid(bad as string | null), null);
  const log = memoryIntuitTidLog();
  for (let i = 0; i < TID_HISTORY_LIMIT + 5; i++) await log.record({ at: String(i), step: "token", httpStatus: 500, intuitTid: `t${i}` });
  const r = await log.recent();
  assert.equal(r.length, TID_HISTORY_LIMIT);
  assert.equal(r[0].intuitTid, `t${TID_HISTORY_LIMIT + 4}`);
});
