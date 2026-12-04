/**
 * QuickBooks sandbox connection — synthetic fixtures only. No network, no
 * database, no Intuit credentials: every provider response below is fabricated.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  createSandboxService, readSandboxConfig, sealSecret, openSecret, QB_SANDBOX_API_BASE, QB_TOKEN_URL,
  QB_REVOKE_URL, QB_AUTHORIZE_URL, type SandboxStore, type StoredConnection, type PendingState,
} from "../src/lib/quickbooks/sandbox";
import { readCookie } from "../src/routes/quickbooksSandbox";

const ENV = {
  QUICKBOOKS_SANDBOX_DEV_ENABLED: "true",
  QUICKBOOKS_SANDBOX_CLIENT_ID: "fixture-client-id",
  QUICKBOOKS_SANDBOX_CLIENT_SECRET: "fixture-client-secret",
  SESSION_SECRET: "fixture-session-secret",
  REPLIT_DEV_DOMAIN: "example-dev.test",
};

function memoryStore(): SandboxStore & { conn: StoredConnection | null; state: PendingState | null; maxConcurrent: number } {
  let chain: Promise<unknown> = Promise.resolve();
  let active = 0;
  const s = {
    conn: null as StoredConnection | null, state: null as PendingState | null, maxConcurrent: 0,
    async putState(p: PendingState) { s.state = p; },
    async takeState() { const p = s.state; s.state = null; return p; },
    async read() { return s.conn; },
    withConnectionLock<T>(fn: Parameters<SandboxStore["withConnectionLock"]>[0]): Promise<T> {
      const run = chain.then(async () => {
        active++; s.maxConcurrent = Math.max(s.maxConcurrent, active);
        let pending = s.conn; let touched = false;
        try {
          const r = await fn(s.conn, { async save(n) { pending = n; touched = true; }, async remove() { pending = null; touched = true; } });
          if (touched) s.conn = pending; // commit
          return r as T;
        } finally { active--; }
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return s;
}

type Call = { url: string; init: RequestInit };
function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return handler(url, init); }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenBody = (n: number) => ({ access_token: `fixture-access-${n}`, refresh_token: `fixture-refresh-${n}`, expires_in: 3600, x_refresh_token_expires_in: 8_640_000, token_type: "bearer" });

async function connected(clock: { t: number }, handler: Parameters<typeof fakeFetch>[0]) {
  const store = memoryStore();
  const { f, calls } = fakeFetch(handler);
  const svc = createSandboxService({ config: readSandboxConfig(ENV), store, fetch: f, now: () => new Date(clock.t) });
  const { authorizeUrl, binding } = await svc.startAuthorization("7");
  const state = new URL(authorizeUrl).searchParams.get("state")!;
  await svc.completeAuthorization({ state, code: "fixture-code", realmId: "9130000000000001", staffId: "7", binding });
  return { store, svc, calls };
}

test("disabled by default, in published deployments, and without app credentials", () => {
  assert.equal(readSandboxConfig({}).enabled, false);
  assert.equal(readSandboxConfig({ ...ENV, QUICKBOOKS_SANDBOX_DEV_ENABLED: "1" }).enabled, false);
  const published = readSandboxConfig({ ...ENV, REPLIT_DEPLOYMENT: "1" });
  assert.equal(published.enabled, false);
  assert.ok(published.disabledReasons.some(r => r.includes("published")));
  assert.equal(readSandboxConfig({ ...ENV, QUICKBOOKS_SANDBOX_CLIENT_SECRET: "" }).enabled, false);
  assert.equal(readSandboxConfig({ ...ENV, QUICKBOOKS_SANDBOX_REDIRECT_URI: "http://x.test/api/auth/quickbooks-sandbox/callback" }).enabled, false);
  const ok = readSandboxConfig(ENV);
  assert.equal(ok.enabled, true);
  assert.equal(ok.redirectUri, "https://example-dev.test/api/auth/quickbooks-sandbox/callback");
  // Reasons name settings, never their values.
  const reasons = readSandboxConfig({ ...ENV, QUICKBOOKS_SANDBOX_DEV_ENABLED: "no" }).disabledReasons.join(" ");
  assert.ok(!reasons.includes("fixture-client"));
});

test("disabled service refuses to start authorization and makes no requests", async () => {
  const { f, calls } = fakeFetch(() => json({}));
  const svc = createSandboxService({ config: readSandboxConfig({}), store: memoryStore(), fetch: f });
  await assert.rejects(svc.startAuthorization("7"), { code: "disabled" });
  await assert.rejects(svc.verifyCompany(), { code: "disabled" });
  assert.equal(calls.length, 0);
});

test("sealed tokens are encrypted, realm-bound and tamper-evident", () => {
  const sealed = sealSecret("k", "secret-token", "realm-a");
  assert.ok(!sealed.includes("secret-token"));
  assert.equal(openSecret("k", sealed, "realm-a"), "secret-token");
  assert.throws(() => openSecret("k", sealed, "realm-b"));
  assert.throws(() => openSecret("other", sealed, "realm-a"));
  const parts = sealed.split("."); parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith("A") ? "BA" : "AA");
  assert.throws(() => openSecret("k", parts.join("."), "realm-a"));
});

test("authorization URL targets Intuit with accounting scope and a hashed, single-use state", async () => {
  const store = memoryStore();
  const { f } = fakeFetch(() => json(tokenBody(1)));
  const svc = createSandboxService({ config: readSandboxConfig(ENV), store, fetch: f });
  const { authorizeUrl, binding } = await svc.startAuthorization("7");
  const url = new URL(authorizeUrl);
  assert.equal(url.origin + url.pathname, QB_AUTHORIZE_URL);
  assert.equal(url.searchParams.get("scope"), "com.intuit.quickbooks.accounting");
  const state = url.searchParams.get("state")!;
  assert.ok(state.length >= 40);
  assert.notEqual(store.state!.stateHash, state); // only a hash is stored
  assert.ok(!JSON.stringify(store.state).includes(binding));
  await svc.completeAuthorization({ state, code: "c", realmId: "123", staffId: "7", binding });
  assert.ok(store.conn);
  assert.ok(!JSON.stringify(store.conn).includes("fixture-access-1"));
  assert.ok(!JSON.stringify(store.conn).includes("fixture-refresh-1"));
  // Replay of the same state is rejected.
  await assert.rejects(svc.completeAuthorization({ state, code: "c", realmId: "123", staffId: "7", binding }), { code: "state_invalid" });
});

test("callback rejects wrong state, wrong browser binding, other admin, expiry; state is consumed even on failure", async () => {
  const clock = { t: Date.parse("2026-12-04T15:00:00Z") };
  const store = memoryStore();
  const { f, calls } = fakeFetch(() => json(tokenBody(1)));
  const svc = createSandboxService({ config: readSandboxConfig(ENV), store, fetch: f, now: () => new Date(clock.t) });
  const cases: Array<(s: string, b: string) => Parameters<typeof svc.completeAuthorization>[0]> = [
    (_s, b) => ({ state: "forged", code: "c", realmId: "1", staffId: "7", binding: b }),
    (s) => ({ state: s, code: "c", realmId: "1", staffId: "7", binding: "other-browser" }),
    (s, b) => ({ state: s, code: "c", realmId: "1", staffId: "8", binding: b }),
    (s) => ({ state: s, code: "c", realmId: "1", staffId: "7" }),
  ];
  for (const make of cases) {
    const { authorizeUrl, binding } = await svc.startAuthorization("7");
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await assert.rejects(svc.completeAuthorization(make(state, binding)), { code: "state_invalid" });
    assert.equal(store.state, null);
  }
  const { authorizeUrl, binding } = await svc.startAuthorization("7");
  clock.t += 11 * 60_000;
  await assert.rejects(svc.completeAuthorization({ state: new URL(authorizeUrl).searchParams.get("state")!, code: "c", realmId: "1", staffId: "7", binding }), { code: "state_invalid" });
  assert.equal(calls.length, 0, "no token exchange for rejected callbacks");
  assert.equal(store.conn, null);
});

test("denied or malformed callbacks save nothing", async () => {
  const store = memoryStore();
  const { f, calls } = fakeFetch(() => json(tokenBody(1)));
  const svc = createSandboxService({ config: readSandboxConfig(ENV), store, fetch: f });
  let { authorizeUrl, binding } = await svc.startAuthorization("7");
  await assert.rejects(svc.completeAuthorization({ state: new URL(authorizeUrl).searchParams.get("state")!, error: "access_denied", staffId: "7", binding }), { code: "denied" });
  ({ authorizeUrl, binding } = await svc.startAuthorization("7"));
  await assert.rejects(svc.completeAuthorization({ state: new URL(authorizeUrl).searchParams.get("state")!, code: "c", realmId: "../x", staffId: "7", binding }), { code: "exchange_failed" });
  assert.equal(calls.length, 0);
  assert.equal(store.conn, null);
});

test("verification reads only CompanyInfo on the sandbox host with GET", async () => {
  const clock = { t: Date.parse("2026-12-04T15:00:00Z") };
  const { svc, calls } = await connected(clock, (url) => url === QB_TOKEN_URL ? json(tokenBody(1))
    : json({ CompanyInfo: { CompanyName: "Sandbox Company_US_1", Email: { Address: "x@example.test" } } }));
  const result = await svc.verifyCompany();
  assert.deepEqual({ ...result, checkedAt: undefined }, { companyName: "Sandbox Company_US_1", environment: "sandbox", hubEnvironment: "development", checkedAt: undefined });
  const reads = calls.filter(c => c.url !== QB_TOKEN_URL);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].init.method, "GET");
  assert.ok(reads[0].url.startsWith(`${QB_SANDBOX_API_BASE}/v3/company/9130000000000001/companyinfo/9130000000000001`));
  assert.equal(new Headers(reads[0].init.headers).get("authorization"), "Bearer fixture-access-1");
  for (const c of calls) assert.ok(!c.url.includes("quickbooks.api.intuit.com") || c.url.startsWith(QB_SANDBOX_API_BASE), "never the production API host");
});

test("concurrent requests with an expiring token perform exactly one serialized renewal", async () => {
  const clock = { t: Date.parse("2026-12-04T15:00:00Z") };
  let exchanges = 0;
  const { svc, calls, store } = await connected(clock, async (url) => {
    if (url === QB_TOKEN_URL) { exchanges++; await new Promise(r => setTimeout(r, 20)); return json(tokenBody(exchanges)); }
    return json({ CompanyInfo: { CompanyName: "Sandbox Co" } });
  });
  assert.equal(exchanges, 1); // the authorization-code exchange
  clock.t += 58 * 60_000; // within the renewal margin
  const results = await Promise.all(Array.from({ length: 5 }, () => svc.verifyCompany()));
  assert.equal(results.length, 5);
  assert.equal(exchanges, 2, "only one refresh for five concurrent reads");
  assert.equal(store.maxConcurrent, 1);
  const refresh = calls.filter(c => c.url === QB_TOKEN_URL)[1];
  assert.equal(new URLSearchParams(String(refresh.init.body)).get("refresh_token"), "fixture-refresh-1");
  const reads = calls.filter(c => c.url !== QB_TOKEN_URL);
  assert.ok(reads.every(c => new Headers(c.init.headers).get("authorization") === "Bearer fixture-access-2"));
  assert.ok(store.conn!.renewedAt);
});

test("rejected refresh token marks reconnect-required and commits; transient failure keeps tokens", async () => {
  const clock = { t: Date.parse("2026-12-04T15:00:00Z") };
  let mode: "ok" | "transient" | "invalid" = "ok";
  const { svc, store } = await connected(clock, (url) => {
    if (url !== QB_TOKEN_URL) return json({ CompanyInfo: { CompanyName: "Sandbox Co" } });
    if (mode === "transient") return json({ error: "server_error" }, 503);
    if (mode === "invalid") return json({ error: "invalid_grant" }, 400);
    return json(tokenBody(1));
  });
  const before = store.conn!.sealedTokens;
  clock.t += 2 * 3600_000;
  mode = "transient";
  await assert.rejects(svc.verifyCompany(), { code: "renewal_failed" });
  assert.equal(store.conn!.sealedTokens, before);
  assert.equal(store.conn!.reauthorizationRequired, false);
  mode = "invalid";
  await assert.rejects(svc.verifyCompany(), { code: "reauthorization_required" });
  assert.equal(store.conn!.reauthorizationRequired, true);
  await assert.rejects(svc.verifyCompany(), { code: "reauthorization_required" });
  assert.equal((await svc.status()).reauthorizationRequired, true);
});

test("status never exposes tokens and masks the company id", async () => {
  const clock = { t: Date.now() };
  const { svc } = await connected(clock, () => json(tokenBody(1)));
  const s = await svc.status();
  const text = JSON.stringify(s);
  assert.ok(!text.includes("fixture-access") && !text.includes("fixture-refresh") && !text.includes("fixture-client"));
  assert.equal(s.realm, "••••0001");
  assert.equal(s.environment, "sandbox");
  assert.equal(s.connected, true);
});

test("disconnect revokes the refresh token and always removes the local connection", async () => {
  const clock = { t: Date.now() };
  let revokeStatus = 200;
  const { svc, store, calls } = await connected(clock, (url) => url === QB_REVOKE_URL ? new Response(null, { status: revokeStatus }) : json(tokenBody(1)));
  assert.deepEqual(await svc.disconnect(), { removed: true, revoked: true });
  const revoke = calls.find(c => c.url === QB_REVOKE_URL)!;
  assert.equal(revoke.init.method, "POST");
  assert.deepEqual(JSON.parse(String(revoke.init.body)), { token: "fixture-refresh-1" });
  assert.equal(store.conn, null);
  assert.deepEqual(await svc.disconnect(), { removed: false, revoked: false });

  const second = await connected(clock, (url) => url === QB_REVOKE_URL ? new Response(null, { status: 500 }) : json(tokenBody(1)));
  revokeStatus = 500;
  assert.deepEqual(await second.svc.disconnect(), { removed: true, revoked: false });
  assert.equal(second.store.conn, null);
});

test("every provider request is limited to Intuit OAuth endpoints or sandbox CompanyInfo GET", async () => {
  const clock = { t: Date.parse("2026-12-04T15:00:00Z") };
  const { svc, calls } = await connected(clock, (url) => url === QB_TOKEN_URL ? json(tokenBody(1))
    : url === QB_REVOKE_URL ? new Response(null, { status: 200 }) : json({ CompanyInfo: { CompanyName: "x" } }));
  await svc.verifyCompany(); await svc.disconnect();
  for (const c of calls) {
    const allowed = c.url === QB_TOKEN_URL || c.url === QB_REVOKE_URL ||
      (c.init.method === "GET" && /^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/\d+\/companyinfo\/\d+\?/.test(c.url));
    assert.ok(allowed, `unexpected request ${c.init.method} ${c.url}`);
  }
});

test("binding cookie parser reads only the named cookie", () => {
  assert.equal(readCookie("a=1; hub_qb_sandbox_bind=abc%3D; b=2", "hub_qb_sandbox_bind"), "abc=");
  assert.equal(readCookie("xhub_qb_sandbox_bind=zzz", "hub_qb_sandbox_bind"), undefined);
  assert.equal(readCookie(undefined, "hub_qb_sandbox_bind"), undefined);
});
