import "./chipplyBulkFetch.test";
/**
 * Finance → Chipply Checks on the LIVE QuickBooks company — synthetic fixtures only.
 * No network, no database, no Intuit credentials: QuickBooks is an in-memory fake
 * reached through the real production connection code via an injected fetch.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  createProductionService, readProductionConfig, isAllowedProductionChecksRequest,
  type ProductionConnection, type ProductionStore,
} from "../src/lib/quickbooks/production";
import { QB_TOKEN_URL, QB_REVOKE_URL, type PendingState } from "../src/lib/quickbooks/sandbox";
import { QB_PRODUCTION_DISCOVERY_URL, resetDiscoveryCacheForTests } from "../src/lib/quickbooks/production";
import { priorChecksFor, candidateFromStore, parseCheckNotes, parseMailTo, type HubStoreRow } from "../src/lib/finance/chipplyChecks/hubSource";
import { buildDraft } from "../src/lib/finance/chipplyChecks/engine";
import { createChecksService, paymentMarker, type ProviderAccess } from "../src/lib/finance/chipplyChecks/service";
import { productionBatchesEnabled, productionCeiling, productionWritesSwitch, type ProductionCheckSettings, type SettingsStore } from "../src/lib/finance/chipplyChecks/productionSettings";
import { productionChecksService, productionSettingsApi } from "../src/routes/financeChipplyChecks";
import type { ChecksProvider, ChecksStore, Intent, Review } from "../src/lib/finance/chipplyChecks/types";
import type { CheckBatch } from "../src/lib/finance/chipplyChecks/batch";

const PROD_KEY = "fixture-production-token-key-0123456789abcdef";
const PROD_ENV: Record<string, string | undefined> = {
  REPLIT_DEPLOYMENT: "1",
  QUICKBOOKS_PRODUCTION_ENABLED: "true",
  QUICKBOOKS_PRODUCTION_CLIENT_ID: "fixture-prod-client-id",
  QUICKBOOKS_PRODUCTION_CLIENT_SECRET: "fixture-prod-client-secret",
  QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY: PROD_KEY,
  QUICKBOOKS_PRODUCTION_REDIRECT_URI: "https://hub.example.test/api/auth/quickbooks/callback",
  SESSION_SECRET: "fixture-session-secret",
};
const WRITES_ENV = { ...PROD_ENV, CHIPPLY_CHECKS_PRODUCTION_WRITES: "true" };
const REALM = "9341450000000001";
const NOW = new Date("2026-12-05T15:00:00Z");

// ---------------- fakes ----------------
function connStore() {
  let chain: Promise<unknown> = Promise.resolve();
  const s = {
    conn: null as ProductionConnection | null, state: null as PendingState | null,
    async putState(p: PendingState) { s.state = p; },
    async takeState() { const p = s.state; s.state = null; return p; },
    async read() { return s.conn; },
    withConnectionLock<T>(fn: (c: ProductionConnection | null, tx: { save(n: ProductionConnection): Promise<void>; remove(): Promise<void> }) => Promise<T>): Promise<T> {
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
/** Mimics PostgreSQL JSONB: object keys come back sorted by length, then bytes (and undefined keys drop). */
function jsonbRoundTrip<T>(v: T): T {
  const re = (x: any): any => Array.isArray(x) ? x.map(re) : x && typeof x === "object"
    ? Object.fromEntries(Object.keys(x).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)).map(k => [k, re(x[k])]))
    : x;
  return re(JSON.parse(JSON.stringify(v)));
}
/** Pass the maps of an earlier store to simulate a restart: same saved data, no held locks. */
function checksStore(shared?: { reviews: Map<string, Review>; intents: Map<string, Intent> }): ChecksStore & { reviews: Map<string, Review>; intents: Map<string, Intent> } {
  const reviews = shared?.reviews ?? new Map<string, Review>(); const intents = shared?.intents ?? new Map<string, Intent>(); const batches = new Map<string, CheckBatch>();
  const confirmations = new Map<string, any>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    reviews, intents,
    async claimBatch(b) { if (batches.has(b.id)) return { claimed: false, batch: structuredClone(batches.get(b.id)!) }; batches.set(b.id, structuredClone(b)); return { claimed: true, batch: b }; },
    async saveBatch(b) { batches.set(b.id, structuredClone(b)); },
    async saveBatchConfirmation(c) { confirmations.set(c.id, structuredClone(c)); },
    async takeBatchConfirmation(id) { const c = confirmations.get(id) ?? null; confirmations.delete(id); return c; },
    async getBatch(id) { return structuredClone(batches.get(id) ?? null); },
    async listBatches() { return [...batches.values()]; },
    async getReview(id) { return structuredClone(reviews.get(id) ?? null); },
    async listReviews() { return [...reviews.values()].map(r => structuredClone(r)); },
    async saveReview(r) { reviews.set(r.storeId, jsonbRoundTrip(r)); },
    async claimIntent(i) { if (intents.has(i.id)) return { claimed: false, intent: structuredClone(intents.get(i.id)!) }; intents.set(i.id, structuredClone(i)); return { claimed: true, intent: i }; },
    async saveIntent(i) { intents.set(i.id, structuredClone(i)); },
    async getIntent(id) { return structuredClone(intents.get(id) ?? null); },
    async listIntentsForStore(storeId) { return [...intents.values()].filter(i => i.storeId === storeId).map(i => structuredClone(i)); },
    withStoreLock(_id, fn) { const run = chain.then(fn); chain = run.catch(() => undefined); return run; },
  };
}
const json = (body: unknown, status = 200, tid = "fixture-tid-1") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", intuit_tid: tid } });

/** In-memory live company reached through production.ts. */
function fakeQbo() {
  const q = {
    wrongDestination: false, includeActiveList: false, vendors: [] as any[], purchases: [] as any[], posts: [] as Array<{ url: string; body: any }>, calls: [] as string[],
    accounts: [
      { Id: "35", Name: "Checking", AccountType: "Bank", Classification: "Asset", Active: true, CurrentBalance: 999 },
      { Id: "60", Name: "Miscellaneous", AccountType: "Expense", Classification: "Expense", Active: true },
      { Id: "61", Name: "Advertising", AccountType: "Expense", Classification: "Expense", Active: true },
    ],
    failNextPost: null as null | "500" | "network" | "500_but_created" | "crash_after_create",
    bills: [] as any[], billPayments: [] as any[], extraPurchases: [] as any[],
    /** Entities whose query returns a 200 with a broken body: "truncated" (unparseable) or "shape" (wrong type). */
    malformed: new Map<string, "truncated" | "shape" | "no_envelope">(),
    next: 500, tid: 0,
  };
  const handler = (url: string, init: RequestInit): Response => {
    q.calls.push(`${init.method ?? "GET"} ${url}`);
    if (url === QB_PRODUCTION_DISCOVERY_URL) return json({ issuer: "https://oauth.platform.intuit.com/op/v1", authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2",
      token_endpoint: QB_TOKEN_URL, revocation_endpoint: QB_REVOKE_URL, userinfo_endpoint: "https://accounts.platform.intuit.com/v1/openid_connect/userinfo" });
    if (url === QB_TOKEN_URL) return json({ access_token: "fixture-prod-access-1", refresh_token: "fixture-prod-refresh-1", expires_in: 3600, x_refresh_token_expires_in: 8_640_000 });
    if (url.includes("/companyinfo/")) return json({ CompanyInfo: { CompanyName: "Fixture Printworks", LegalName: "Fixture Printworks LLC", Country: "US" } });
    const u = new URL(url);
    const path = u.pathname.replace(`/v3/company/${REALM}`, "");
    if ((init.method ?? "GET") === "POST") {
      const body = JSON.parse(String(init.body));
      q.posts.push({ url, body });
      const mode = q.failNextPost; q.failNextPost = null;
      if (mode === "network") throw new Error("socket hang up (fixture)");
      if (mode === "500") return json({}, 500, `fixture-tid-${++q.tid}`);
      const id = String(q.next++);
      if (path === "/vendor") q.vendors.push({ Id: id, ...body, Active: true });
      else q.purchases.push({ Id: id, ...body, TotalAmt: body.Line[0].Amount, TxnDate: "2026-12-05" });
      if (mode === "500_but_created") return json({}, 500, `fixture-tid-${++q.tid}`);
      if (mode === "crash_after_create") return new Promise<Response>(() => undefined) as unknown as Response; // process "dies" mid-call
      return json(path === "/vendor" ? { Vendor: { Id: id } } : { Purchase: { Id: id } }, 200, `fixture-tid-${++q.tid}`);
    }
    if (path === "/query") {
      const sql = u.searchParams.get("query")!;
      const entity = /from (\w+)/i.exec(sql)?.[1] ?? "";
      const bad = q.malformed.get(entity);
      if (bad === "truncated") return new Response('{"QueryResponse":{"Bi', { status: 200, headers: { "content-type": "application/json" } });
      if (bad === "shape") return json({ QueryResponse: { [entity]: { Id: "1" } } });
      if (bad === "no_envelope") return json({ time: "2026-12-05" });
      const eq = /= '((?:[^'\\]|\\.)*)'/.exec(sql)?.[1]?.replace(/\\'/g, "'");
      if (/from Vendor/i.test(sql)) return json({ QueryResponse: { Vendor: q.includeActiveList && eq === undefined ? q.vendors.filter(v=>v.Active) : q.vendors.filter(v => v.DisplayName === eq) } });
      if (/from Account/i.test(sql)) return json({ QueryResponse: { Account: eq === undefined ? q.accounts : q.accounts.filter(a => a.Name === eq) } });
      if (/from Bill /i.test(sql)) return json({ QueryResponse: q.bills.length ? { Bill: q.bills } : {} });
      if (/from BillPayment/i.test(sql)) return json({ QueryResponse: q.billPayments.length ? { BillPayment: q.billPayments } : {} });
      if (/from Purchase/i.test(sql)) return json({ QueryResponse: { Purchase: [...q.purchases, ...q.extraPurchases] } });
    }
    const vm = /^\/vendor\/(\d+)$/.exec(path);
    if (vm) { const v = q.vendors.find(x => x.Id === vm[1]); return v ? json({ Vendor: v }) : json({}, 404); }
    const pm = /^\/purchase\/(\d+)$/.exec(path);
    if (pm) { const p = q.purchases.find(x => x.Id === pm[1]); if (p && q.wrongDestination) return json({Purchase:{...p,RemitToAddr:{...p.RemitToAddr,PostalCode:"90210"}}}); return p ? json({ Purchase: p }) : json({}, 404); }
    return json({}, 404);
  };
  const f = ((url: string, init: RequestInit) => Promise.resolve(handler(url, init))) as unknown as typeof fetch;
  return { q, f };
}

async function connectedQb(env = PROD_ENV) {
  resetDiscoveryCacheForTests();
  const store = connStore();
  const { q, f } = fakeQbo();
  const qb = createProductionService({ config: readProductionConfig(env, true), store: store as ProductionStore, fetch: f, now: () => NOW });
  const { authorizeUrl, binding } = await qb.startAuthorization("7");
  const state = new URL(authorizeUrl).searchParams.get("state")!;
  await qb.completeAuthorization({ state, code: "fixture-code", realmId: REALM, staffId: "7", binding });
  q.calls.length = 0;
  return { qb, q };
}

const ROW: HubStoreRow = {
  id: "8b1e2c1a-0000-4000-8000-000000000001", event_id: "123456", store_name: "Lincoln Spirit Wear", organization_name: "Lincoln PTO", org_contact: null,
  closed_at: "2026-11-30", fundraising: "1000.00", org_fee: "50.00", cc_processing_fee: "30.00", order_total: "5000.00", pv_customer_id: "c-1",
  notes: ["Check status: ready", "Check payee: Lincoln PTO", "Mail check to: 1 Main St, Concord, NH 03301", "Report finalized: 2026-12-01", "Org fee verified: $50.00"].join("\n"),
};
const SETTINGS: ProductionCheckSettings = { bankAccountId: "35", bankAccountName: "Checking", expenseAccountId: "60", expenseAccountName: "Miscellaneous", setBy: "admin@x", setAt: NOW.toISOString() };
const memSettings = (s: ProductionCheckSettings | null = SETTINGS): SettingsStore & { s: ProductionCheckSettings | null } => {
  const m = { s, async read() { return m.s; }, async save(n: ProductionCheckSettings) { m.s = n; } };
  return m;
};

async function prodService(opts: { env?: Record<string, string | undefined>; rows?: HubStoreRow[]; settings?: ProductionCheckSettings | null } = {}) {
  const env = opts.env ?? WRITES_ENV;
  const { qb, q } = await connectedQb(env);
  const store = checksStore();
  const svc = await productionChecksService(env, { qb, settings: memSettings(opts.settings === undefined ? SETTINGS : opts.settings), store,
    rows: async () => structuredClone(opts.rows ?? [ROW]), hubStores: async (ids) => ids.map(id => ({ id, storeName: ROW.store_name })) as any });
  return { svc, q, store, qb, env };
}
/** A fresh service over the same saved data and the same fake company, as after an API restart. */
async function restarted(prev: Awaited<ReturnType<typeof prodService>>, rows: HubStoreRow[] = [ROW]) {
  const store = checksStore(prev.store);
  const svc = await productionChecksService(prev.env, { qb: prev.qb, settings: memSettings(SETTINGS), store,
    rows: async () => structuredClone(rows), hubStores: async (ids) => ids.map(id => ({ id, storeName: ROW.store_name })) as any });
  return { ...prev, svc, store };
}
async function toApproved(svc: Awaited<ReturnType<typeof prodService>>["svc"], id = ROW.id) {
  const staged = await svc.stage(id, "admin@x");
  assert.deepEqual(staged.holds, [], JSON.stringify(staged.holds));
  return svc.approve(id, staged.draftHash!, "admin@x");
}

// ---------------- source ----------------
test("hub source: labeled Notes lines are read exactly; conflicts and bad addresses become missing", () => {
  const n = parseCheckNotes("Check payee: A\ncheck  PAYEE : B\nPrint on check: Lincoln Parent Teacher Org");
  assert.equal(n.payee, undefined, "two different payee lines → missing");
  assert.equal(n.printOn, "Lincoln Parent Teacher Org");
  assert.deepEqual(parseMailTo("1 Main St, Suite 2, Concord, nh 03301"), { line1: "1 Main St", line2: "Suite 2", city: "Concord", state: "NH", postalCode: "03301" });
  assert.equal(parseMailTo("1 Main St Concord NH 03301"), null);
  assert.equal(parseMailTo("1 Main St, Concord, New Hampshire"), null);
});

test("hub source: email-only store (no sales report) holds; close-email amount is never a payout", () => {
  const c = candidateFromStore({ ...ROW, order_total: null }, []);
  assert.equal(c.report, null);
  assert.ok(buildDraft(c, { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" }).holds.some(h => h.code === "report_missing"));
  assert.equal(c.chipplyStoreId, ROW.id, "linked by exact Hub store id");
});

test("hub source: org fee is verified only when the Notes line matches the report exactly; card fees never deducted", () => {
  const ok = candidateFromStore(ROW, []);
  const { draft, holds } = buildDraft(ok, { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" });
  assert.deepEqual(holds, []);
  assert.equal(draft!.amount, "950.00");
  assert.equal(draft!.cardFeesNotDeducted, "30.00");
  const wrong = candidateFromStore({ ...ROW, notes: ROW.notes!.replace("$50.00", "45.00") }, []);
  assert.ok(buildDraft(wrong, { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" }).holds.some(h => h.code === "org_fee_unverified"));
  const unlabeled = candidateFromStore({ ...ROW, notes: ROW.notes!.replace("Check status: ready", "") }, []);
  assert.equal(unlabeled.label, null);
  const complete = candidateFromStore({ ...ROW, notes: ROW.notes!.replace("Report finalized: 2026-12-01", "Report finalized: Complete") }, []);
  assert.equal(complete.report?.status, "finalized"); assert.equal(complete.report?.finalizedAt, null, "no Complete date is invented");
  assert.ok(!buildDraft(complete, { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" }).holds.some(h => h.code === "report_not_finalized"), "Complete alone is ready to run");
  const draftReport = candidateFromStore({ ...ROW, notes: ROW.notes!.replace("Report finalized: 2026-12-01", "") }, []);
  assert.ok(buildDraft(draftReport, { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" }).holds.some(h => h.code === "report_not_finalized"));
});

// ---------------- switches & environment ----------------
test("switches: writes only in the published Hub with their own flag; ceiling and batches default safe", () => {
  assert.equal(productionWritesSwitch({}).enabled, false);
  assert.equal(productionWritesSwitch({ CHIPPLY_CHECKS_PRODUCTION_WRITES: "true" }).enabled, false, "development never");
  assert.equal(productionWritesSwitch({ REPLIT_DEPLOYMENT: "1" }).enabled, false, "off by default");
  assert.equal(productionWritesSwitch({ REPLIT_DEPLOYMENT: "1", CHIPPLY_CHECKS_PRODUCTION_WRITES: "1" }).enabled, false);
  assert.equal(productionWritesSwitch({ REPLIT_DEPLOYMENT: "1", CHIPPLY_CHECKS_PRODUCTION_WRITES: "true" }).enabled, true);
  assert.equal(productionCeiling({}), "2500.00");
  assert.equal(productionCeiling({ CHIPPLY_CHECKS_PRODUCTION_MAX_CHECK: "abc" }), "2500.00");
  assert.equal(productionCeiling({ CHIPPLY_CHECKS_PRODUCTION_MAX_CHECK: "$1,000" }), "1000.00");
  assert.equal(productionBatchesEnabled({}), false);
});

test("development never gets the production provider or service", async () => {
  const { REPLIT_DEPLOYMENT: _d, ...devEnv } = WRITES_ENV;
  await assert.rejects(productionChecksService(devEnv), { code: "live_unavailable" });
  // Even an injected live connection reports disabled outside the published Hub.
  assert.equal(readProductionConfig(devEnv, true).enabled, false);
  // A production-mode service refuses a sandbox provider, and vice versa.
  const sandboxLike = { mode: "sandbox" } as ChecksProvider;
  const access: ProviderAccess = { writesEnabled: true, writesDisabledReason: null,
    sandbox: { enabled: true, connected: false, reauthorizationRequired: false, disabledReasons: [] }, async provider() { return sandboxLike; } };
  const svc = createChecksService({ environment: "production", source: { describe: () => ({ kind: "hub_chipply_stores", label: "", connected: true, accounts: { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" } }),
    listCandidates: async () => [candidateFromStore(ROW, [])] }, store: checksStore(), access, now: () => NOW });
  const staged = await svc.stage(ROW.id, "a");
  await assert.rejects(svc.approve(ROW.id, staged.draftHash!, "a"), { code: "live_unavailable" });
  const devSettings = productionSettingsApi(devEnv);
  await assert.rejects(devSettings.save({ bankAccountId: "35", expenseAccountId: "60" }, "a"), { code: "not_in_development" });
});

test("writes switch off: drafts stay visible, nothing is written, no POST leaves the Hub", async () => {
  const { svc, q } = await prodService({ env: PROD_ENV });
  const ov = await svc.overview();
  assert.equal(ov.environment, "production");
  assert.equal(ov.writesEnabled, false);
  assert.equal(ov.candidates.length, 1);
  assert.equal(ov.candidates[0].amount, "950.00");
  const staged = await svc.stage(ROW.id, "admin@x");
  await assert.rejects(svc.approve(ROW.id, staged.draftHash!, "admin@x"), { code: "writes_disabled" });
  assert.equal(q.posts.length, 0);
});

test("missing account settings keep writes off", async () => {
  const { svc } = await prodService({ settings: null });
  const ov = await svc.overview();
  assert.equal(ov.writesEnabled, false);
  assert.match(String(ov.writesDisabledReason), /accounts/);
});

test("allowlist: production refuses every POST with writes off and anything outside create vendor / Print Later check", () => {
  const body = { DisplayName: "X" };
  assert.equal(isAllowedProductionChecksRequest("POST", "/vendor?requestid=abcdefgh12", body, false), false);
  assert.equal(isAllowedProductionChecksRequest("POST", "/vendor?requestid=abcdefgh12", body, true), true);
  assert.equal(isAllowedProductionChecksRequest("POST", "/vendor?requestid=abcdefgh12", { ...body, Id: "1", SyncToken: "0" }, true), false, "no updates");
  assert.equal(isAllowedProductionChecksRequest("POST", "/purchase?requestid=abcdefgh12", { PaymentType: "Check", PrintStatus: "PrintComplete" }, true), false);
  assert.equal(isAllowedProductionChecksRequest("POST", "/purchase?requestid=abcdefgh12", { PaymentType: "CreditCard", PrintStatus: "NeedToPrint" }, true), false);
  assert.equal(isAllowedProductionChecksRequest("POST", "/billpayment?requestid=abcdefgh12", {}, true), false);
  assert.equal(isAllowedProductionChecksRequest("POST", "/purchase?operation=delete", { Id: "1" }, true), false);
  assert.equal(isAllowedProductionChecksRequest("DELETE", "/vendor/1", undefined, true), false);
  assert.equal(isAllowedProductionChecksRequest("GET", `/query?query=${encodeURIComponent("select * from Customer")}`, undefined, true), false);
  assert.equal(isAllowedProductionChecksRequest("GET", `/query?query=${encodeURIComponent("select * from Vendor where DisplayName = 'x'")}`, undefined, false), true);
});

test("production client: refused requests never reach QuickBooks; intuit_tid is captured", async () => {
  const { qb, q } = await connectedQb();
  const off = qb.checksAccounting({ writesEnabled: false });
  await assert.rejects(off.request("POST", "/vendor?requestid=abcdefgh12", { DisplayName: "X" }), { code: "request_not_allowed" });
  await assert.rejects(off.request("GET", "/companyinfo/1"), { code: "request_not_allowed" });
  assert.equal(q.calls.length, 0);
  const on = qb.checksAccounting({ writesEnabled: true });
  const r = await on.request("POST", "/vendor?requestid=abcdefgh12", { DisplayName: "X", BillAddr: {} });
  assert.equal(r.status, 200);
  assert.match(String(r.intuitTid), /^fixture-tid-/);
  q.failNextPost = "network";
  await assert.rejects(on.request("POST", "/vendor?requestid=abcdefgh13", { DisplayName: "Y" }), { code: "write_uncertain" });
  q.failNextPost = "500";
  await assert.rejects(on.request("POST", "/vendor?requestid=abcdefgh14", { DisplayName: "Z" }), (e: any) => e.code === "write_uncertain" && /^fixture-tid-/.test(e.intuitTid));
  assert.equal(q.posts.length, 3, "each POST sent once; no automatic resend");
});

// ---------------- end-to-end on the fake live company ----------------
test("full flow: second confirmation names company, payee, amount, accounts; records confirmer, intuit_tid and ids", async () => {
  const { svc, q, store } = await prodService();
  const approved = await toApproved(svc);
  assert.equal(approved.vendorPlan.kind, "create");
  await assert.rejects(svc.createVendor(ROW.id, approved.approvedHash!, "admin@x"), { code: "confirmation_required" });
  assert.equal(q.posts.length, 0);
  const { confirmation: cv } = await svc.confirmWrite(ROW.id, "vendor", approved.approvedHash!, "admin@x");
  assert.deepEqual(cv.summary, { companyName: "Fixture Printworks", payeeName: "Lincoln PTO", printOnCheckName: "Lincoln PTO", amount: "950.00",
    bankAccountName: "Checking", expenseAccountName: "Miscellaneous" });
  const v = await svc.createVendor(ROW.id, approved.approvedHash!, "confirmer@x", cv.id);
  assert.equal(v.state, "vendor_created");
  assert.match(String(v.vendor!.intuitTid), /^fixture-tid-/);
  // A used confirmation cannot be replayed for the check stage.
  await assert.rejects(svc.createCheck(ROW.id, approved.approvedHash!, "confirmer@x", cv.id), { code: "confirmation_required" });
  const { confirmation: cc } = await svc.confirmWrite(ROW.id, "check", approved.approvedHash!, "admin@x");
  const c = await svc.createCheck(ROW.id, approved.approvedHash!, "confirmer@x", cc.id);
  assert.equal(c.state, "check_created");
  assert.equal(c.check!.amount, "950.00");
  assert.equal(c.check!.printStatus, "NeedToPrint");
  assert.equal(q.posts.length, 2);
  const purchase = q.posts[1].body;
  assert.equal(purchase.AccountRef.value, "35");
  assert.equal(purchase.Line[0].AccountBasedExpenseLineDetail.AccountRef.value, "60");
  assert.equal(purchase.PrivateNote, "Merch Fundraiser Proceeds - Nice Work!");
  assert.equal(purchase.Line[0].Description, paymentMarker(ROW.id));
  const log = store.reviews.get(ROW.id)!.writeLog!;
  assert.deepEqual(log.map(l => [l.stage, l.outcome, l.approvedBy, l.confirmedBy, l.companyName]),
    [["vendor", "created", "admin@x", "confirmer@x", "Fixture Printworks"], ["check", "created", "admin@x", "confirmer@x", "Fixture Printworks"]]);
  assert.ok(log.every(l => l.intuitTid && l.resultId));
});

test("confirmation expires quickly and is bound to the approved hash", async () => {
  const { qb } = await connectedQb(WRITES_ENV);
  let clock = NOW.getTime();
  const store = checksStore();
  const base = await productionChecksService(WRITES_ENV, { qb, settings: memSettings(), store, rows: async () => [structuredClone(ROW)] });
  void base;
  // Rebuild with a movable clock through the generic service (same policy as production).
  const access: ProviderAccess = { writesEnabled: true, writesDisabledReason: null, sandbox: { enabled: true, connected: true, reauthorizationRequired: false, disabledReasons: [] },
    async provider() { const { createQuickBooksProductionProvider } = await import("../src/lib/finance/chipplyChecks/productionProvider"); return createQuickBooksProductionProvider(qb, { writesEnabled: true }); } };
  const { createHubChipplySource } = await import("../src/lib/finance/chipplyChecks/hubSource");
  const svc = createChecksService({ environment: "production", store, access, now: () => new Date(clock),
    source: createHubChipplySource({ accounts: () => ({ bankAccountName: "Checking", expenseAccountName: "Miscellaneous" }), reviews: () => store.listReviews(), rows: async () => [structuredClone(ROW)] }),
    policy: { amountCeiling: "2500.00", batchesEnabled: false, requireWriteConfirmation: true, pinnedAccounts: () => ({ bankAccountId: "35", expenseAccountId: "60" }) } });
  const staged = await svc.stage(ROW.id, "a"); const ap = await svc.approve(ROW.id, staged.draftHash!, "a");
  const { confirmation } = await svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  await assert.rejects(svc.createVendor(ROW.id, "f".repeat(64), "a", confirmation.id), { code: "approval_mismatch" });
  clock += 2 * 60_000 + 1;
  await assert.rejects(svc.createVendor(ROW.id, ap.approvedHash!, "a", confirmation.id), { code: "confirmation_expired" });
  await assert.rejects(svc.createVendor(ROW.id, ap.approvedHash!, "a", confirmation.id), { code: "confirmation_required" }, "single use even when expired");
});

test("ceiling: a check above the limit is held and cannot be approved", async () => {
  const { svc } = await prodService({ rows: [{ ...ROW, fundraising: "2600.00" }] });
  const staged = await svc.stage(ROW.id, "a");
  assert.ok(staged.holds.some(h => h.code === "over_ceiling"));
  await assert.rejects(svc.approve(ROW.id, staged.draftHash!, "a"), { code: "not_approvable" });
});

test("accounts are pinned by id: a different account with the chosen name holds the draft", async () => {
  const { svc, q } = await prodService();
  q.accounts[0].Id = "99"; // "Checking" now resolves to a different account
  const staged = await svc.stage(ROW.id, "a");
  assert.ok(staged.holds.some(h => h.code === "account_changed"));
});

test("batches are disabled in production by default", async () => {
  const { svc } = await prodService();
  const ov = await svc.overview();
  assert.equal(ov.policy.batchesEnabled, false);
  await assert.rejects(svc.submitBatch({ requestId: "batch-request-0001", items: [] } as any, "a"), (e: any) => ["batches_disabled", "bad_request", "bad_batch"].includes(e.code));
});

test("concurrent approvals produce exactly one check", async () => {
  const { svc, q } = await prodService();
  const ap = await toApproved(svc);
  const { confirmation: cv } = await svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  await svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id);
  const { confirmation: cc } = await svc.confirmWrite(ROW.id, "check", ap.approvedHash!, "a");
  const results = await Promise.allSettled([1, 2, 3, 4].map(() => svc.createCheck(ROW.id, ap.approvedHash!, "a", cc.id)));
  assert.ok(results.some(r => r.status === "fulfilled"));
  assert.equal(q.posts.filter(p => p.url.includes("/purchase")).length, 1);
  assert.equal(q.purchases.length, 1);
});

test("a Hub-marked check already in QuickBooks blocks a new check before any write", async () => {
  const { svc, q } = await prodService();
  const ap = await toApproved(svc);
  const { confirmation: cv } = await svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  await svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id);
  const vendorId = q.vendors[0].Id;
  q.purchases.push({ Id: "777", PaymentType: "Check", EntityRef: { value: vendorId }, TotalAmt: 950, TxnDate: "2026-12-05", PrivateNote: `x ${paymentMarker(ROW.id)}` });
  const before = q.posts.length;
  await assert.rejects(svc.confirmWrite(ROW.id, "check", ap.approvedHash!, "a"));
  await assert.rejects(svc.createCheck(ROW.id, ap.approvedHash!, "a", null));
  assert.equal(q.posts.length, before);
});

test("uncertain check result locks the workflow; it is cleared only by reading, never by resending", async () => {
  const { svc, q, store } = await prodService();
  const ap = await toApproved(svc);
  const { confirmation: cv } = await svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  await svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id);
  const { confirmation: cc } = await svc.confirmWrite(ROW.id, "check", ap.approvedHash!, "a");
  q.failNextPost = "500_but_created";
  await assert.rejects(svc.createCheck(ROW.id, ap.approvedHash!, "a", cc.id), { code: "write_uncertain" });
  assert.equal(store.reviews.get(ROW.id)!.state, "uncertain");
  const posts = q.posts.length;
  await assert.rejects(svc.confirmWrite(ROW.id, "check", ap.approvedHash!, "a"));
  await assert.rejects(svc.createCheck(ROW.id, ap.approvedHash!, "a", cc.id));
  assert.equal(q.posts.length, posts, "no resend");
  const r = await svc.reconcile(ROW.id, "a");
  assert.equal(r.state, "check_created");
  assert.equal(q.posts.length, posts, "reconcile only reads");
  assert.equal(q.purchases.length, 1);
  const unconfirmed = store.reviews.get(ROW.id)!.writeLog!.find(l => l.outcome === "unconfirmed")!;
  assert.match(String(unconfirmed.intuitTid), /^fixture-tid-/);
});

test("settings: accounts must come from the live list; non-bank / inactive / unknown ids are refused", async () => {
  const { qb } = await connectedQb();
  const settings = memSettings(null);
  const api = productionSettingsApi(PROD_ENV, { qb, settings, now: () => NOW });
  const view = await api.read() as any;
  assert.deepEqual(view.bankAccounts.map((a: any) => a.id), ["35"]);
  assert.deepEqual(view.expenseAccounts.map((a: any) => a.id).sort(), ["60", "61"]);
  assert.ok(!JSON.stringify(view).includes("999"), "balances never returned");
  await assert.rejects(api.save({ bankAccountId: "60", expenseAccountId: "35" }, "a"), { code: "accounts_not_found" });
  await assert.rejects(api.save({ bankAccountId: "12345", expenseAccountId: "60" }, "a"), { code: "accounts_not_found" });
  await assert.rejects(api.save({ bankAccountId: "Checking", expenseAccountId: "60" }, "a"), { code: "bad_accounts" });
  await api.save({ bankAccountId: "35", expenseAccountId: "61" }, "a");
  assert.equal(settings.s!.expenseAccountName, "Advertising");
});

test("no credentials, tokens or bank details appear in logs", async () => {
  const { svc, q } = await prodService();
  const ap = await toApproved(svc);
  const { confirmation: cv } = await svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  q.failNextPost = "500";
  await assert.rejects(svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id));
  const logs = JSON.stringify((globalThis as any).__qbLogs ?? []);
  for (const s of ["fixture-prod-client-secret", PROD_KEY, "fixture-prod-access-1", "fixture-prod-refresh-1", "fixture-session-secret", "1 Main St", "CurrentBalance"]) {
    assert.ok(!logs.includes(s), s);
  }
});

// ---------------- fail-closed financial data ----------------
test("missing, unreadable or negative organization fees hold the draft; only an explicit 0 means no fee", () => {
  const A = { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" };
  for (const fee of [null, "", "abc", "-5.00"]) {
    const { draft, holds } = buildDraft(candidateFromStore({ ...ROW, org_fee: fee }, []), A);
    assert.ok(holds.some(h => h.code === "org_fee_invalid"), String(fee));
    assert.notEqual(draft?.amount, "1000.00", "never the gross amount silently");
  }
  const zero = buildDraft(candidateFromStore({ ...ROW, org_fee: "0.00", notes: ROW.notes!.replace("Org fee verified: $50.00", "") }, []), A);
  assert.deepEqual(zero.holds, []);
  assert.equal(zero.draft!.amount, "1000.00");
});

test("a null organization fee can never be approved for the gross amount", async () => {
  const { svc, q } = await prodService({ rows: [{ ...ROW, org_fee: null }] });
  const staged = await svc.stage(ROW.id, "a");
  assert.ok(staged.holds.some(h => h.code === "org_fee_invalid"));
  await assert.rejects(svc.approve(ROW.id, staged.draftHash!, "a"), { code: "not_approvable" });
  assert.equal(q.posts.length, 0);
});

for (const entity of ["Bill", "Purchase", "BillPayment"]) {
  for (const kind of ["truncated", "shape", "no_envelope"] as const) {
    test(`malformed 200 (${kind}) during the ${entity} safety lookup blocks the check with no POST`, async () => {
      const { svc, q } = await prodService();
      const ap = await toApproved(svc);
      const { confirmation: cv } = await svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
      await svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id);
      const before = q.posts.length;
      q.malformed.set(entity, kind);
      await assert.rejects(svc.confirmWrite(ROW.id, "check", ap.approvedHash!, "a"));
      await assert.rejects(svc.createCheck(ROW.id, ap.approvedHash!, "a", null));
      assert.equal(q.posts.length, before);
      assert.equal(q.purchases.length, 0);
    });
  }
}

// ---------------- record-level fail-closed reads ----------------
async function vendorCreated() {
  const ctx = await prodService();
  const ap = await toApproved(ctx.svc);
  const { confirmation: cv } = await ctx.svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  await ctx.svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id);
  return { ...ctx, hash: ap.approvedHash!, vendorId: ctx.q.vendors[0].Id as string };
}
const MALFORMED: Array<[string, (q: any, vendorId: string) => void]> = [
  ["bill with no balance", (q, v) => q.bills.push({ Id: "b1", VendorRef: { value: v } })],
  ["bill with a non-numeric balance", (q, v) => q.bills.push({ Id: "b1", VendorRef: { value: v }, Balance: "abc" })],
  ["bill with a null balance", (q, v) => q.bills.push({ Id: "b1", VendorRef: { value: v }, Balance: null })],
  ["bill with no vendor", (q) => q.bills.push({ Id: "b1", Balance: 10 })],
  ["bill payment with no vendor", (q) => q.billPayments.push({ Id: "bp1", TotalAmt: 10, TxnDate: "2026-12-03" })],
  ["bill payment with an unreadable vendor", (q) => q.billPayments.push({ Id: "bp1", VendorRef: { value: {} }, TotalAmt: 10, TxnDate: "2026-12-03" })],
  ["check with no payee", (q) => q.extraPurchases.push({ Id: "p1", PaymentType: "Check", TotalAmt: 10, TxnDate: "2026-12-03" })],
  ["purchase of unknown type with no payee", (q) => q.extraPurchases.push({ Id: "p1", TotalAmt: 10, TxnDate: "2026-12-03" })],
  ["purchase with an unreadable payee", (q) => q.extraPurchases.push({ Id: "p1", PaymentType: "Cash", EntityRef: { value: 7.5e400 }, TotalAmt: 10, TxnDate: "2026-12-03" })],
  ["payment to this vendor with no amount", (q, v) => q.extraPurchases.push({ Id: "p1", PaymentType: "Check", EntityRef: { value: v }, TxnDate: "2026-12-03" })],
  ["purchase with a non-text private note", (q, v) => q.extraPurchases.push({ Id: "p1", PaymentType: "Check", EntityRef: { value: v }, TotalAmt: 10, TxnDate: "2026-12-03", PrivateNote: 5 })],
];
for (const [label, inject] of MALFORMED) {
  test(`unverifiable record (${label}) holds the check with no write`, async () => {
    const { svc, q, hash, vendorId } = await vendorCreated();
    const before = q.posts.length;
    inject(q, vendorId);
    await assert.rejects(svc.confirmWrite(ROW.id, "check", hash, "a"));
    await assert.rejects(svc.createCheck(ROW.id, hash, "a", null));
    assert.equal(q.posts.length, before, "no POST");
    assert.equal(q.purchases.length, 0);
  });
}

test("well-formed unrelated records do not block: card expenses without a payee, other vendors' bills and payments", async () => {
  const { svc, q, hash, vendorId } = await vendorCreated();
  q.extraPurchases.push({ Id: "p9", PaymentType: "CreditCard", TotalAmt: 12.5, TxnDate: "2026-12-03" });
  q.billPayments.push({ Id: "bp9", VendorRef: { value: "999" }, TotalAmt: "40.00", TxnDate: "2026-12-03" });
  q.bills.push({ Id: "b9", VendorRef: { value: vendorId }, Balance: "0" });
  const { confirmation: cc } = await svc.confirmWrite(ROW.id, "check", hash, "a");
  const r = await svc.createCheck(ROW.id, hash, "a", cc.id);
  assert.equal(r.state, "check_created");
});

test("an open bill with a readable balance is still a hold", async () => {
  const { svc, q, hash, vendorId } = await vendorCreated();
  q.bills.push({ Id: "b1", VendorRef: { value: vendorId }, Balance: "25.00" });
  await assert.rejects(svc.confirmWrite(ROW.id, "check", hash, "a"), { code: "held" });
  assert.equal(q.purchases.length, 0);
});

// ---------------- uncertain writes survive restart and draft edits ----------------
test("a crash mid-write leaves a durable stop: after restart, edit/re-stage/approve/write are refused; reconcile adopts the check", async () => {
  const first = await vendorCreated();
  const { confirmation: cc } = await first.svc.confirmWrite(ROW.id, "check", first.hash, "a");
  first.q.failNextPost = "crash_after_create";
  void first.svc.createCheck(ROW.id, first.hash, "a", cc.id).catch(() => undefined); // never settles: the process "died"
  await new Promise(r => setTimeout(r, 50));
  assert.equal(first.q.purchases.length, 1, "QuickBooks did create the check");

  const after = await restarted(first);
  const saved = await after.svc.getReview(ROW.id);
  assert.equal(saved.state, "uncertain");
  assert.equal(saved.uncertain?.inFlight, true);
  await assert.rejects(after.svc.editDraft(ROW.id, { expectedRevision: saved.editRevision ?? 0, note: "Treasurer changed",
    changes: { payeeName: "Lincoln Boosters" } }, "a"), { code: "uncertain" });
  await assert.rejects(after.svc.stage(ROW.id, "a"), { code: "uncertain" });
  await assert.rejects(after.svc.approve(ROW.id, first.hash, "a"), { code: "uncertain" });
  await assert.rejects(after.svc.confirmWrite(ROW.id, "check", first.hash, "a"), { code: "uncertain" });
  await assert.rejects(after.svc.createCheck(ROW.id, first.hash, "a", null), { code: "uncertain" });
  assert.equal(after.q.posts.filter(p => p.url.includes("/purchase")).length, 1, "never re-sent");

  const rec = await after.svc.reconcile(ROW.id, "a");
  assert.equal(rec.state, "check_created");
  assert.equal(rec.uncertain, null);
  assert.equal(after.q.purchases.length, 1);
});

test("a crash before QuickBooks answered with nothing created still stops; reconcile does not invent a check", async () => {
  const first = await vendorCreated();
  const { confirmation: cc } = await first.svc.confirmWrite(ROW.id, "check", first.hash, "a");
  first.q.failNextPost = "crash_after_create";
  void first.svc.createCheck(ROW.id, first.hash, "a", cc.id).catch(() => undefined);
  await new Promise(r => setTimeout(r, 50));
  first.q.purchases.length = 0; // the request never reached QuickBooks
  const after = await restarted(first);
  const rec = await after.svc.reconcile(ROW.id, "a");
  assert.equal(rec.state, "uncertain", "absence is not proof; stays stopped for manual review");
  await assert.rejects(after.svc.stage(ROW.id, "a"), { code: "uncertain" });
  assert.equal(after.q.posts.filter(p => p.url.includes("/purchase")).length, 1);
});

test("older saved state (intent claimed but review not marked) is caught before any edit or write", async () => {
  const first = await vendorCreated();
  const review = first.store.reviews.get(ROW.id)!;
  first.store.intents.set(`check:${ROW.id}:legacyhash00000000000000:0`, { id: `check:${ROW.id}:legacyhash00000000000000:0`, stage: "check", storeId: ROW.id,
    approvedHash: "legacyhash", requestId: "r", state: "claimed", resultId: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  const after = await restarted(first);
  await assert.rejects(after.svc.editDraft(ROW.id, { expectedRevision: review.editRevision ?? 0, note: "x", changes: { memo: "m" } }, "a"), { code: "uncertain" });
  assert.equal((await after.svc.getReview(ROW.id)).state, "uncertain");
  await assert.rejects(after.svc.createCheck(ROW.id, first.hash, "a", null), { code: "uncertain" });
  assert.equal(after.q.purchases.length, 0);
});

test("even with all Hub state lost, a check already made to an earlier payee blocks a check to a new payee", async () => {
  const first = await vendorCreated();
  const { confirmation: cc } = await first.svc.confirmWrite(ROW.id, "check", first.hash, "a");
  await first.svc.createCheck(ROW.id, first.hash, "a", cc.id);
  assert.equal(first.q.purchases.length, 1);
  first.store.reviews.clear(); first.store.intents.clear();
  const editedRow = { ...ROW, notes: ROW.notes!.replace("Check payee: Lincoln PTO", "Check payee: Lincoln Boosters") };
  const after = await restarted(first, [editedRow]);
  const ap = await toApproved(after.svc);
  const { confirmation: cv } = await after.svc.confirmWrite(ROW.id, "vendor", ap.approvedHash!, "a");
  await after.svc.createVendor(ROW.id, ap.approvedHash!, "a", cv.id);
  assert.equal(after.q.vendors.length, 2, "new payee vendor");
  await assert.rejects(after.svc.confirmWrite(ROW.id, "check", ap.approvedHash!, "a"), { code: "marked_check_exists" });
  await assert.rejects(after.svc.createCheck(ROW.id, ap.approvedHash!, "a", null));
  assert.equal(after.q.purchases.length, 1, "no duplicate check");
});

// ---------------- one-click weekly approval on the live company ----------------
test("one-click approval (live): off unless batches are switched on; the batch confirmation replaces per-write confirmations", async () => {
  const off = await prodService();
  const h = (await off.svc.overview()).candidates[0].draftHash!;
  await assert.rejects(off.svc.prepareBatchApproval({ items: [{ storeId: ROW.id, draftHash: h }] }, "admin@x"), /turned off/);

  const on = await prodService({ env: { ...WRITES_ENV, CHIPPLY_CHECKS_PRODUCTION_BATCHES: "true" } });
  const conf = await on.svc.prepareBatchApproval({ items: [{ storeId: ROW.id, draftHash: h }] }, "admin@x");
  assert.equal(conf.environment, "production");
  assert.equal(conf.bankAccountName, "Checking"); assert.equal(conf.expenseAccountName, "Miscellaneous");
  assert.deepEqual(conf.items.map(i => [i.payeeName, i.amount, i.vendor.kind]), [["Lincoln PTO", "950.00", "create"]]);
  assert.equal(on.q.posts.length, 0, "the confirmation is a read");
  const b = await on.svc.executeBatchApproval({ requestId: "live-request-000000001", confirmationId: conf.id }, "admin@x");
  assert.equal(b.items[0].status, "queued", b.items[0].detail);
  assert.equal(b.items[0].vendorCreated, true);
  assert.equal(on.q.vendors.length, 1); assert.equal(on.q.purchases.length, 1);
  assert.equal(on.q.purchases[0].PrintStatus, "NeedToPrint");
  assert.equal(on.q.purchases[0].PrivateNote, "Merch Fundraiser Proceeds - Nice Work!");
  assert.equal(on.q.purchases[0].Line[0].Description, paymentMarker(ROW.id));
  const review = on.store.reviews.get(ROW.id)!;
  assert.deepEqual(review.writeLog!.map(w => [w.stage, w.outcome, w.confirmedBy]), [["vendor", "created", "admin@x"], ["check", "created", "admin@x"]]);
});

test("store page holds: read-only, matched by exact Hub store id, current source holds plus staged review holds", async () => {
  const noPayee = { ...ROW, notes: ROW.notes!.split("\n").filter(l => !l.startsWith("Check payee")).join("\n") };
  const prev = await prodService({ rows: [noPayee] });
  const { svc, q, store } = prev;
  const unknown = await svc.storeHolds("8b1e2c1a-0000-4000-8000-0000000000ff");
  assert.equal(unknown.inSource, false);
  const before = await svc.storeHolds(ROW.id);
  assert.equal(before.inSource, true);
  assert.equal(before.reviewState, null);
  assert.ok(before.sourceHolds.length > 0);
  assert.equal(store.reviews.size, 0, "reading holds never stages a review");
  const staged = await svc.stage(ROW.id, "a");
  const after = await svc.storeHolds(ROW.id);
  assert.equal(after.reviewState, "held");
  assert.deepEqual(after.reviewHolds.map(h => h.code), staged.holds.map(h => h.code));
  // Fixing the Notes clears the current source holds right away; the staged review keeps its record until re-staged.
  const fixed = await restarted(prev, [ROW]);
  const now = await fixed.svc.storeHolds(ROW.id);
  assert.deepEqual(now.sourceHolds, []);
  assert.ok(now.reviewHolds.length > 0);
  assert.equal(q.posts.length, 0);
});

// ---------------- Data Export + Account Summary source ----------------
import { readFileSync } from "node:fs";
import { parseAccountSummaryText } from "../src/lib/chipply/accountSummary";
const AS_TEXT = readFileSync("tests/fixtures/chipply-account-summary-sample.txt", "utf8");
const ACCTS = { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" };
const AS_ROW: HubStoreRow = { ...ROW, fundraising: "316.00", org_fee: null, order_total: null, cc_processing_fee: null,
  notes: null, closed_at: "2026-12-01", account_summary: parseAccountSummaryText(AS_TEXT), de_sales_order: "123456", de_fundraising_cents: "31600",
  de_status_counts: { Status: { Complete: 62 }, "Production Status": { Complete: 62 } } };

test("account summary: real layout parses org fee, net total and PROFIT CHECK payee/address", () => {
  const s = parseAccountSummaryText(AS_TEXT);
  assert.equal(s.salesOrder, "123456"); assert.equal(s.storeName, "Lincoln Spirit Wear");
  assert.equal(s.fundraisingCents, 31600); assert.equal(s.orgFeesCents, 0); assert.equal(s.netTotalCents, 31600);
  assert.equal(s.cardFeesCents, 6836); assert.equal(s.chipplyFeesCents, 5640);
  assert.equal(s.profitCheck.payeeName, "Lincoln PTO"); assert.equal(s.profitCheck.mailTo, "1 Main St, Concord, NH 03301");
  assert.equal(s.collectedCents["Credit Card"], 202589);
});

test("account summary: fails closed on a broken Net Total, a missing fee line, or the wrong report", () => {
  assert.throws(() => parseAccountSummaryText(AS_TEXT.replace("Net Total\n$316.00", "Net Total\n$300.00")), /does not equal Net Total/);
  assert.throws(() => parseAccountSummaryText(AS_TEXT.replace("Organization Fees\n$0.00", "")), /Organization Fees/);
  assert.throws(() => parseAccountSummaryText(AS_TEXT.replace("Full Store Account Summary", "Sales Order Summary")), /not a Chipply Full Store Account Summary/);
  const none = parseAccountSummaryText(AS_TEXT.replace("PROFIT CHECK:", "PAYOUT:"));
  assert.equal(none.profitCheck.payeeName, null); assert.ok(none.profitCheck.problem);
});

const withNote = (note: string) => parseAccountSummaryText(AS_TEXT.replace(/PROFIT CHECK:[\s\S]*?\nTotals\n/, `${note}\n\nTotals\n`));

test("unlabeled one-line Account Summary payee reaches the draft without changing totals", () => {
  const summary = withNote("Moose Pond Association PO Box 674. Bridgton, ME 04009");
  assert.equal(summary.profitCheck.problem, null);
  assert.equal(summary.profitCheck.mailTo, "PO Box 674, Bridgton, ME 04009");
  const row = { ...AS_ROW, account_summary: summary };
  const {draft, holds} = buildDraft(candidateFromStore(row, []), ACCTS);
  assert.deepEqual(holds, []);
  assert.equal(draft?.payeeName, "Moose Pond Association");
  assert.equal(draft?.amount, "316.00");
  assert.deepEqual(draft?.mailingAddress, {line1:"PO Box 674",line2:null,city:"Bridgton",state:"ME",postalCode:"04009"});
  assert.ok(candidateFromStore({...row,notes:"Check payee: Other"}, []).sourceHolds?.some(h=>h.code==="payee_sources_disagree"));
  assert.equal(withNote("Lincoln PTO 1 Main St, Concord, NH 03301").profitCheck.payeeName, "Lincoln PTO");
  for (const note of ["Ship to School PO Box 7, Concord, NH 03301", "Club PO Box 674.", "Club PO Box 7, Concord, NH 03301\nOther PO Box 8, Concord, NH 03301", "1 Main St, Concord, NH 03301"]) {
    const result = withNote(note).profitCheck;
    assert.equal(result.payeeName, null);
    assert.ok(result.problem && !result.problem.startsWith("No PROFIT"));
  }
});

test("an absent PROFIT CHECK note allows a history pick, but ambiguous notes still hold", () => {
  const summary = withNote("");
  const c = candidateFromStore({ ...AS_ROW, account_summary: summary }, []);
  assert.deepEqual(buildDraft(c, ACCTS).holds.map(h => h.code), ["missing_notes_no_verified_prior_check"]);
  const payeePick = { vendorId: "v1", displayName: "Lincoln PTO", printOnCheckName: "Lincoln PTO",
    mailingAddress: { line1: "1 Main St", line2: null, city: "Concord", state: "NH", postalCode: "03301" },
    lastCheck: null, reason: "Confirmed past recipient", by: "admin", at: "2026-12-15T12:00:00Z" };
  const picked = buildDraft({ ...c, payeePick }, ACCTS);
  assert.deepEqual(picked.holds, []);
  assert.equal(picked.draft?.payeeSource, "qb_check_history");
  summary.profitCheck.problem = "More than one PROFIT CHECK note on the Account Summary.";
  const ambiguous = candidateFromStore({ ...AS_ROW, account_summary: summary }, []);
  assert.ok(buildDraft({ ...ambiguous, payeePick }, ACCTS).holds.some(h => h.code === "profit_check_note_problem"));
});

test("hub source: Data Export + Account Summary builds the draft with no SalesReport and no Notes payee", () => {
  const { draft, holds } = buildDraft(candidateFromStore(AS_ROW, []), ACCTS);
  assert.deepEqual(holds, []);
  assert.equal(draft!.amount, "316.00"); assert.equal(draft!.orgFeesDeducted, "0.00"); assert.equal(draft!.cardFeesNotDeducted, "68.36");
  assert.equal(draft!.payeeName, "Lincoln PTO"); assert.equal(draft!.mailingAddress.postalCode, "03301");
});

test("hub source: account-summary org fee is deducted; card fees never are", () => {
  const s = parseAccountSummaryText(AS_TEXT.replace("Organization Fees\n$0.00", "Organization Fees\n$25.00").replace("Net Total\n$316.00", "Net Total\n$291.00"));
  const { draft, holds } = buildDraft(candidateFromStore({ ...AS_ROW, account_summary: s }, []), ACCTS);
  assert.deepEqual(holds, []); assert.equal(draft!.amount, "291.00"); assert.equal(draft!.orgFeesDeducted, "25.00");
});

test("hub source: Data Export missing or disagreeing, and Notes/Account Summary payee conflicts, all hold", () => {
  const codes = (r: HubStoreRow) => buildDraft(candidateFromStore(r, []), ACCTS).holds.map(h => h.code);
  assert.ok(codes({ ...AS_ROW, de_sales_order: null, de_fundraising_cents: null }).includes("data_export_missing"));
  assert.ok(codes({ ...AS_ROW, de_fundraising_cents: "30000" }).includes("report_sources_disagree"));
  assert.ok(codes({ ...AS_ROW, de_sales_order: "999999" }).includes("report_sales_id_mismatch"));
  assert.ok(codes({ ...AS_ROW, notes: AS_ROW.notes + "\nCheck payee: Someone Else" }).includes("payee_sources_disagree"));
  assert.ok(codes({ ...AS_ROW, notes: AS_ROW.notes + "\nMail check to: 9 Elm St, Concord, NH 03301" }).includes("address_sources_disagree"));
  assert.deepEqual(codes({ ...AS_ROW, notes: AS_ROW.notes + "\nCheck payee: Lincoln  PTO" }), [], "matching Notes payee is fine");
});

test("hub source: with an Account Summary, ready and Complete are automatic; Notes can only stop it", () => {
  const codes = (r: HubStoreRow) => buildDraft(candidateFromStore(r, []), ACCTS).holds.map(h => h.code);
  assert.equal(candidateFromStore(AS_ROW, []).label, "check_ready", "no Notes lines needed");
  assert.equal(candidateFromStore({ ...AS_ROW, notes: "Check status: hold" }, []).label, null);
  assert.ok(codes({ ...AS_ROW, notes: "Check status: hold" }).includes("not_labeled"));
  // Tyler (2026-12-15): open or unshipped orders never hold a check; the week after close is the safeguard.
  assert.deepEqual(codes({ ...AS_ROW, de_status_counts: { Status: { Complete: 60, Open: 2 } } }), [], "open orders do not hold");
  assert.deepEqual(codes({ ...AS_ROW, de_status_counts: { Status: { Complete: 62 }, "Production Status": { Complete: 61, New: 1 } } }), []);
  assert.deepEqual(codes({ ...AS_ROW, de_status_counts: null }), [], "no order statuses needed");
  assert.equal(candidateFromStore({ ...AS_ROW, de_status_counts: { Status: { Open: 62 } } }, []).report?.status, "finalized");
  assert.ok(codes({ ...AS_ROW, closed_at: "2026-12-20" }).includes("completion_summary_before_close"));
  assert.ok(codes({ ...AS_ROW, account_summary: { ...AS_ROW.account_summary!, printedAt: null } }).includes("completion_summary_date_unknown"));
  // Older SalesReport stores keep the Notes lines.
  assert.equal(candidateFromStore({ ...ROW, notes: ROW.notes!.replace("Check status: ready", "") }, []).label, null);
});
test("admin writes switch: published only, secret false forces off, stored switch turns on", () => {
  const on = { enabled: true, changedBy: "a", changedAt: "", history: [] };
  assert.equal(productionWritesSwitch({}, on).enabled, false, "development never");
  assert.equal(productionWritesSwitch({ REPLIT_DEPLOYMENT: "1" }, on).enabled, true);
  assert.equal(productionWritesSwitch({ REPLIT_DEPLOYMENT: "1" }, { ...on, enabled: false }).enabled, false);
  assert.equal(productionWritesSwitch({ REPLIT_DEPLOYMENT: "1", CHIPPLY_CHECKS_PRODUCTION_WRITES: "false" }, on).enabled, false);
});

test("account summary: individually named organization fees (even repeated) are ignored; the total and Net Total decide", () => {
  // Bruner Celebration of Life (2026-12-15): "Digitization of design" listed twice under Fees.
  const withItems = AS_TEXT.replace("Organization Fees\n$0.00", "Digitization of design\n$25.00\n\nDigitization of design\n$25.00\n\nOrganization Fees\n$50.00")
    .replace("Net Total\n$316.00", "Net Total\n$266.00");
  const s = parseAccountSummaryText(withItems);
  assert.equal(s.orgFeesCents, 5000); assert.equal(s.netTotalCents, 26600);
  assert.deepEqual(s.orgFeeItems, [{ label: "Digitization of design", cents: 2500 }, { label: "Digitization of design", cents: 2500 }]);
  const { draft, holds } = buildDraft(candidateFromStore({ ...AS_ROW, account_summary: s }, []), ACCTS);
  assert.deepEqual(holds, []); assert.equal(draft!.amount, "266.00"); assert.equal(draft!.orgFeesDeducted, "50.00");
  // "Total Organization Fees" wording works too; two different totals, or a broken Net Total, still fail closed.
  const total = parseAccountSummaryText(withItems.replace("Organization Fees\n$50.00", "Total Organization Fees\n$50.00"));
  assert.equal(total.orgFeesCents, 5000);
  assert.throws(() => parseAccountSummaryText(withItems.replace("Organization Fees\n$50.00", "Organization Fees\n$50.00\n\nTotal Organization Fees\n$25.00")), /two different Organization Fees totals/);
  assert.throws(() => parseAccountSummaryText(withItems.replace("Net Total\n$266.00", "Net Total\n$291.00")), /does not equal Net Total/);
  assert.throws(() => parseAccountSummaryText(withItems.replace("Organization Fees\n$50.00", "")), /Organization Fees/);
});

test('bulk history reads one set of checks and vendors; never chooses or writes',async()=>{
 const summary=withNote("");
 const a={...AS_ROW,account_summary:summary};
 const b={...a,id:'8b1e2c1a-0000-4000-8000-000000000002',event_id:'234567',de_sales_order:'234567',account_summary:{...summary,salesOrder:'234567'},store_name:'Unrelated',organization_name:'Unrelated'};
 const {svc,q,store}=await prodService({rows:[a,b]});
 q.includeActiveList=true;
 q.vendors.push({Id:'15',Active:true,DisplayName:'Lincoln PTO',PrintOnCheckName:'Lincoln PTO',BillAddr:{Line1:'1 Main St',City:'Concord',CountrySubDivisionCode:'NH',PostalCode:'03301'}});
 q.purchases.push({Id:'34',PaymentType:'Check',EntityRef:{value:'15'},TotalAmt:25,TxnDate:'2025-12-01'});
 const batch=svc.historyBatch('admin',false);
 assert.equal((await batch(a.id,'123456')).state,'review');
 assert.equal((await batch(b.id,'234567')).state,'none');
 for(const entity of ['Purchase','Vendor'])assert.equal(q.calls.filter(url=>new URL(url.split(" ")[1]).searchParams.get("query")?.toLowerCase().includes(`from ${entity.toLowerCase()}`)).length,1);
 assert.equal(store.reviews.get(a.id)?.payeePick,null);assert.equal(store.reviews.get(a.id)?.state,'held');
 assert.equal(q.posts.length,0);
 a.account_summary=AS_ROW.account_summary!;
 await assert.rejects(svc.choosePayee(a.id,{choice:'pick',vendorId:'15',reason:'Confirmed'},'admin'),/already names/);
 assert.equal((await batch(a.id,'123456')).state,'skipped');
});

test('single street fragment requires explicit address confirmation bound to the specific pick and source',async()=>{
  const row={...AS_ROW,account_summary:withNote('PROFIT CHECK: 9 Townsend W')};
  const prev=await prodService({rows:[row]});
  const {svc,q}=prev;
  q.includeActiveList=true;
  const vendor={Id:'15',Active:true,DisplayName:'Lincoln PTO',PrintOnCheckName:'Lincoln PTO',BillAddr:{Line1:'9 Townsend West',City:'Nashua',CountrySubDivisionCode:'NH',PostalCode:'03063'}};
  q.vendors.push(vendor);
  q.purchases.push({Id:'34',PaymentType:'Check',EntityRef:{value:'15'},TotalAmt:25,TxnDate:'2025-12-01'});
  assert.equal((await svc.historyBatch('admin',false)(row.id,'123456')).state,'review');
  const pick={choice:'pick',vendorId:'15',reason:'Verified prior payment'};
  vendor.BillAddr.Line1='99 Townsend West';
  await assert.rejects(svc.choosePayee(row.id,pick,'admin'),{code:'address_conflict'});
  vendor.BillAddr.Line1='9 Townsend West';
  const held=await svc.choosePayee(row.id,pick,'admin');
  assert.equal(held.state,'held');
  const token=held.holds.find(h=>h.fragment==='9 Townsend W')?.confirmationToken;
  assert.ok(token);
  assert.equal((await svc.overview()).candidates[0].sourceHolds.find(h=>h.fragment)?.confirmationToken,token);
  const confirm={choice:'confirm_address',token};
  await assert.rejects(svc.choosePayee(row.id,{...confirm,token:'invalid'},'admin'),{code:'source_changed'});
  vendor.BillAddr.City='Elsewhere';
  await assert.rejects(svc.choosePayee(row.id,confirm,'admin'),{code:'vendor_changed'});
  vendor.BillAddr.City='Nashua';
  const ready=await svc.choosePayee(row.id,confirm,'reviewer');
  assert.deepEqual(ready.holds.map(h=>h.code),['existing_recorded_payout']);
  q.purchases.length=0;
  assert.equal(ready.state,'held');
  assert.equal(ready.payeePick?.addressConfirmation?.by,'reviewer');
  assert.equal(ready.approvedHash,null);
  assert.notEqual(ready.draftHash,held.draftHash);
  const after=await restarted(prev,[row]);
  assert.deepEqual((await after.svc.stage(row.id,'admin')).holds,[]);
  row.account_summary=withNote('PROFIT CHECK: 9 Townsend East');
  const conflict=await after.svc.stage(row.id,'admin');
  assert.ok(conflict.holds.some(h=>h.code==='profit_check_note_problem' && !h.confirmationToken));
  await assert.rejects(after.svc.choosePayee(row.id,confirm,'admin'),{code:'source_changed'});
  assert.equal(q.posts.length,0);
});

test('check notes accept aliases and bounded multiline addresses without dropping conflicts',()=>{
  for(const note of ['Payee: PTTF\nMail to: 10 Main St, Merrimack, NH 03054','Check payee: PTTF\nMail check to: 10 Main St, Merrimack, NH 03054','PTTF\n10 Main St\nMerrimack NH 03054','PTTF 10 Main St, Merrimack, NH 03054']){
    const parsed=withNote(note);
    for(const row of [{...AS_ROW,account_summary:parsed},{...AS_ROW,account_summary:withNote(''),notes:note}]) {
      const ev=buildDraft(candidateFromStore(row,[]),ACCTS);
      assert.deepEqual(ev.holds,[],note+JSON.stringify(ev.holds));assert.equal(ev.draft?.payeeName,'PTTF');assert.equal(ev.draft?.mailingAddress.city,'Merrimack');
    }
  }
  for(const notes of ['Payee: X\nCheck payee: Y','Mail to: incomplete','Ship to: School PO Box 123, Concord, NH 03301\nPayee: Wrong']) assert.ok(candidateFromStore({...AS_ROW,notes},[]).sourceHolds?.length);
});

test('Thorntons Ferry: punctuation-free Notes reach a held-for-review or eligible draft without guessing a vendor', async()=>{
  const text='PTTF  Thorntons Ferry School PTO 134 Camp Sargent Road Merrimack NH 03054';
  for(const note of [text,text.replace('Road Merrimack','Road\nMerrimack'),text.replace('PTO 134','PTO\n134')]) {
    for(const row of [{...AS_ROW,account_summary:withNote(note)},{...AS_ROW,account_summary:withNote(''),notes:note}]) {
      const {draft,holds}=buildDraft(candidateFromStore(row,[]),ACCTS);
      assert.deepEqual(holds,[],note+JSON.stringify(holds));
      assert.equal(draft?.payeeName,'PTTF Thorntons Ferry School PTO');
      assert.deepEqual(draft?.mailingAddress,{line1:'134 Camp Sargent Road',line2:null,city:'Merrimack',state:'NH',postalCode:'03054'});
    }
  }
  const row={...AS_ROW,account_summary:withNote(text)};
  const {svc,q}=await prodService({rows:[row]});
  await assert.rejects(svc.stage(row.id,'admin','777777'),{code:'refresh_changed'});
  const staged=await svc.stage(row.id,'admin','123456');
  assert.equal(staged.draft?.mailingAddress.city,'Merrimack');
  assert.equal(staged.approvedHash,null);
  assert.equal(q.posts.length,0);
  for(const bad of ['Shipping:\n'+text,'Ship to '+text,text+'\nOther PTO 1 Main St Concord NH 03301',text.replace('Road','')]) assert.ok(withNote(bad).profitCheck.problem,bad);
});

test('refresh cannot replace a draft approved while reports were downloading', async()=>{
  const {svc,q}=await prodService({rows:[AS_ROW]});
  const approved=await toApproved(svc,AS_ROW.id);
  await assert.rejects(svc.stage(AS_ROW.id,'admin','123456'),{code:'refresh_changed'});
  assert.equal((await svc.getReview(AS_ROW.id)).approvedHash,approved.approvedHash);
  assert.equal(q.posts.length,0);
});

test('PTTF on its own line stays the payee above the school mailing block', () => {
  const note = 'PTTF\n\nThorntons Ferry School PTO\n134 Camp Sargent Road\nMerrimack NH 03054';
  for (const text of [note, note.replace('\n\n','\n')]) {
    const summary = withNote(text);
    assert.equal(summary.profitCheck.payeeName, 'PTTF');
    for (const row of [{...AS_ROW, account_summary:summary}, {...AS_ROW, account_summary:withNote(''), notes:text}]) {
      const {draft,holds}=buildDraft(candidateFromStore(row,[]),ACCTS);
      assert.deepEqual(holds,[]);
      assert.equal(draft?.payeeName,'PTTF');
      assert.equal(draft?.printOnCheckName,'PTTF');
      assert.deepEqual(draft?.mailingAddress,{line1:'Thorntons Ferry School PTO',line2:'134 Camp Sargent Road',city:'Merrimack',state:'NH',postalCode:'03054'});
    }
  }
  assert.ok(withNote(note.replace('PTTF','PTXX')).profitCheck.problem);
  assert.ok(withNote('Shipping:\n'+note).profitCheck.problem);
  assert.ok(withNote(note+'\nOther PTO 1 Main St Concord NH 03301').profitCheck.problem);
});

test('Allegro: name without address needs a verified history pick and a separate confirmation', async () => {
  const row={...AS_ROW,store_name:"Allegro Winter '26",organization_name:'Allegro Dance',account_summary:withNote('PROFIT CHECK: Allegro Dance')};
  const prev=await prodService({rows:[row]});
  const {svc,q}=prev;
  q.includeActiveList=true;
  // Literal name query misses the double space; the ID must still verify on confirmation.
  const vendor={Id:'15',Active:true,DisplayName:'Allegro  Dance Academy',PrintOnCheckName:'Allegro Dance Academy',BillAddr:{Line1:'51 James Way',City:'Hudson',CountrySubDivisionCode:'NH',PostalCode:'03051'}};
  q.vendors.push(vendor,{...vendor,Id:'16',DisplayName:'Allegro Dancewear',PrintOnCheckName:'Allegro Dancewear'});
  for(const id of ['15','16']) q.purchases.push({Id:'34'+id,PaymentType:'Check',EntityRef:{value:id},TotalAmt:25,TxnDate:'2025-12-01'});
  await svc.stage(row.id,'admin');
  await svc.lookupPayees(row.id,'admin');
  const source=(await svc.overview()).candidates[0].sourceHolds.find(h=>h.nameOnly);
  assert.equal(source?.fragment,'Allegro Dance');
  assert.deepEqual(source?.compatibleVendorIds,['15']);
  const choice={choice:'pick',vendorId:'15',reason:'Verified previous recipient'};
  await assert.rejects(svc.choosePayee(row.id,{...choice,vendorId:'16'},'admin'),{code:'name_conflict'});
  await assert.rejects(svc.choosePayee(row.id,{...choice,reason:''},'admin'),{code:'note_required'});
  const held=await svc.choosePayee(row.id,choice,'admin');
  assert.equal(held.vendorPlan.kind,'reuse',JSON.stringify(held.holds));
  assert.equal(held.vendorPlan.vendorId,'15');
  assert.ok(held.holds.some(h=>h.code==='existing_recorded_payout'));
  assert.equal(held.state,'held');
  const token=held.holds.find(h=>h.nameOnly)?.confirmationToken;
  assert.ok(token);
  const confirm={choice:'confirm_address',token};
  row.account_summary=withNote('PROFIT CHECK: Allegro Music');
  await assert.rejects(svc.choosePayee(row.id,confirm,'admin'),{code:'source_changed'});
  row.account_summary=withNote('PROFIT CHECK: Allegro Dance');
  vendor.Active=false;
  await assert.rejects(svc.choosePayee(row.id,confirm,'admin'),{code:'vendor_changed'});
  vendor.Active=true;
  vendor.PrintOnCheckName='Another organization';
  await assert.rejects(svc.choosePayee(row.id,confirm,'admin'),{code:'vendor_changed'});
  vendor.PrintOnCheckName='Allegro Dance Academy';
  q.vendors.push({...vendor,Id:'17',DisplayName:'Allegro Dance Academy'});
  await assert.rejects(svc.choosePayee(row.id,confirm,'admin'),{code:'vendor_changed'});
  q.vendors.pop();
  vendor.BillAddr.City='Concord';
  await assert.rejects(svc.choosePayee(row.id,confirm,'admin'),{code:'vendor_changed'});
  vendor.BillAddr.City='Hudson';
  // Only the selected vendor remains active and the old payment is outside the fake duplicate window.
  q.vendors.splice(1); q.purchases.length=0;
  const ready=await svc.choosePayee(row.id,confirm,'reviewer');
  assert.equal(ready.state,'draft',JSON.stringify(ready.holds));
  assert.equal(ready.payeePick?.addressConfirmation?.fragment,'Allegro Dance');
  assert.equal(ready.payeePick?.addressConfirmation?.by,'reviewer');
  assert.equal(ready.vendorPlan.kind,'reuse');
  assert.equal(ready.approvedHash,null);
  assert.equal(ready.draft?.printOnCheckName,'Allegro Dance Academy');
  assert.equal(ready.draft?.mailingAddress.city,'Hudson');
  const after=await restarted(prev,[row]);
  assert.deepEqual((await after.svc.stage(row.id,'admin')).holds,[]);
  row.account_summary=withNote("");
  assert.ok((await after.svc.stage(row.id,"admin")).holds.some(h=>h.code==="payee_instructions_changed"));
  row.account_summary=withNote('PROFIT CHECK: Allegro Dance\n12 Different Road');
  assert.ok((await after.svc.stage(row.id,'admin')).holds.some(h=>h.code==='profit_check_note_problem'&&!h.confirmationToken));
  assert.equal(q.posts.length,0);
});

const schoolAddress = {line1:'134 Camp Sargent Road',line2:'Thorntons Ferry School PTO',city:'Merrimack',state:'NH',postalCode:'03054'};
async function schoolHistory(){
  const row={...AS_ROW,organization_name:'PTTF',store_name:'PTTF Thorntons Ferry School',account_summary:withNote('')};
  const env={...WRITES_ENV,CHIPPLY_CHECKS_PRODUCTION_BATCHES:'true'};
  const fixture=await prodService({rows:[row],env});
  const {svc,q}=fixture;
  q.includeActiveList=true;
  q.vendors.push({Id:'42',Active:true,DisplayName:'PTTF',PrintOnCheckName:'PTTF',BillAddr:{City:'Merrimack',CountrySubDivisionCode:'NH'}});
  q.purchases.push({Id:'1427',PaymentType:'Check',EntityRef:{value:'42'},TotalAmt:20,TxnDate:'2025-10-22'});
  await svc.stage(row.id,'admin');
  const found=await svc.lookupPayees(row.id,'admin');
  const token=found.payeeLookup!.suggestions[0].evidence;
  assert.ok(token);
  const input={choice:'check_only',token,address:schoolAddress,reason:'Verified with school',vendorId:'42'};
  return {...fixture,row,input,id:row.id};
}
test('PTTF: invalid and conflicting destinations never save; edits and undo each revoke approval',async()=>{
  const {svc,q,id,input,row,store}=await schoolHistory();
  for(const address of [undefined,{}, {...schoolAddress,line1:'PTTF'}, {...schoolAddress,state:'XX'}, {...schoolAddress,postalCode:'0305'}])
    await assert.rejects(svc.choosePayee(id,{...input,address},'admin'),{code:'bad_address'});
  await assert.rejects(svc.choosePayee(id,{...input,reason:''},'admin'),{code:'note_required'});
  await assert.rejects(svc.choosePayee(id,{...input,address:{...schoolAddress,city:'Other'}},'admin'),{code:'address_conflict'});
  await assert.rejects(svc.choosePayee(id,{...input,token:'old'},'admin'),{code:'source_changed'});
  assert.equal(store.reviews.get(id)?.payeePick,null);
  const held=await svc.choosePayee(id,input,'admin');
  assert.deepEqual(held.holds.map(h=>h.code),['existing_recorded_payout']);
  const revision=held.payeePick!.checkOnly!.revision;
  q.purchases.length=0;
  const ready=await toApproved(svc,id);
  q.purchases.push({Id:'1427',PaymentType:'Check',EntityRef:{value:'42'},TotalAmt:20,TxnDate:'2025-10-22'});
  const edited=await svc.choosePayee(id,{...input,revision,address:{...schoolAddress,line1:'PO Box 12'}},'reviewer');
  assert.equal(edited.approvedHash,null);assert.notEqual(edited.draftHash,ready.approvedHash);
  assert.equal(edited.audit!.at(-1)?.clearedApproval,true);
  await assert.rejects(svc.choosePayee(id,{...input,revision},'admin'),{code:'review_changed'});
  q.purchases.length=0;
  await toApproved(svc,id);
  const removed=await svc.choosePayee(row.id,{choice:'clear',reason:'Wrong school',revision:edited.payeePick!.checkOnly!.revision},'reviewer');
  assert.equal(removed.payeePick,null);assert.equal(removed.approvedHash,null);assert.equal(removed.audit!.length,3);assert.equal(removed.notes!.length,3);assert.equal(q.posts.length,0);
});
test('PTTF: same vendor link works, conflicting link, changed name, address, source or company holds',async()=>{
  const {svc,q,id,input,row,store}=await schoolHistory();
  const review=store.reviews.get(id)!;
  const link={kind:'link' as const,vendorId:'43',displayName:'PTTF',printOnCheckName:'PTTF',payeeName:'PTTF',mailingAddress:schoolAddress,reason:'verified',by:'admin',at:NOW.toISOString()};
  review.vendorDecision=link;
  await assert.rejects(svc.choosePayee(id,input,'admin'),{code:'vendor_link_conflict'});
  link.vendorId='42';await svc.choosePayee(id,input,'admin');q.purchases.length=0;
  const approved=await toApproved(svc,id);
  q.vendors[0].PrintOnCheckName='Wrong name';
  await assert.rejects(svc.confirmWrite(id,'check',approved.approvedHash!,'admin'));
  q.vendors[0].PrintOnCheckName='PTTF';q.vendors[0].BillAddr.City='Other';
  assert.ok((await svc.stage(id,'admin')).holds.some(h=>h.code==='vendor_changed'));
  q.vendors[0].BillAddr.City='Merrimack';
  row.account_summary=withNote('PROFIT CHECK: 9 Townsend W');
  assert.ok((await svc.stage(id,'admin')).holds.some(h=>h.code==='instructions_changed'));
  row.account_summary=withNote('');store.reviews.get(id)!.payeePick!.checkOnly!.companyKey='other';
  assert.ok((await svc.stage(id,'admin')).holds.some(h=>h.code==='company_changed'));
  assert.equal(q.posts.length,0);
});
for(const batch of [false,true])test(`PTTF: ${batch?'batch':'single'} check sends only the confirmed destination and original vendor ID`,async()=>{
  const f=await schoolHistory();const {id,row,input,q}=f;
  const original=structuredClone(q.vendors);
  const selection=await f.svc.choosePayee(id,input,'admin');
  assert.equal(selection.approvedHash,null);assert.equal(q.posts.length,0);
  q.purchases.length=0;
  const {svc}=await restarted(f,[row]);
  const staged=await svc.stage(id,'admin');assert.deepEqual(staged.holds,[]);assert.equal(staged.draftHash,selection.draftHash);
  if(batch){
    const conf=await svc.prepareBatchApproval({items:[{storeId:id,draftHash:staged.draftHash}]},'admin');
    const queued=await svc.executeBatchApproval({requestId:'test-check-only-batch-1234',confirmationId:conf.id},'admin');
    assert.equal(queued.items[0].status,'queued',JSON.stringify(queued.items));
  }else{
    const ap=await svc.approve(id,staged.draftHash!,'admin');
    const {confirmation}=await svc.confirmWrite(id,'check',ap.approvedHash!,'admin');
    const posted=await svc.createCheck(id,ap.approvedHash!,'admin',confirmation.id);assert.equal(posted.state,'check_created');
  }
  const later={...row,id:"future-store"};assert.deepEqual(priorChecksFor(later,[later,row],[await svc.getReview(id)]),[]);
  assert.equal(q.posts.length,1);assert.deepEqual(q.vendors,original);assert.equal(q.posts[0].body.EntityRef.value,'42');
  assert.equal(q.posts[0].body.RemitToAddr.Line2,schoolAddress.line2);assert.equal(q.posts[0].body.RemitToAddr.PostalCode,'03054');
  assert.ok(!JSON.stringify(q.posts).includes(input.reason));
});

test('PTTF: a different returned address stays uncertain through reconcile, never resend',async()=>{
  const {svc,q,id,input}=await schoolHistory();
  await svc.choosePayee(id,input,'admin');q.purchases.length=0;
  const ready=await toApproved(svc,id);
  const {confirmation}=await svc.confirmWrite(id,'check',ready.approvedHash!,'admin');
  q.wrongDestination=true;
  await assert.rejects(svc.createCheck(id,ready.approvedHash!,'admin',confirmation.id),{code:'readback_mismatch'});
  assert.equal((await svc.reconcile(id,'admin')).state,'uncertain');
  await assert.rejects(svc.createCheck(id,ready.approvedHash!,'admin',confirmation.id));
  assert.equal(q.posts.length,1);
});
test('ASD: matching pre-existing link does not block complete-address confirmation; duplicate still holds',async()=>{
  const name='Academy of Science and Design';
  const row={...AS_ROW,store_name:'ASD Fall',organization_name:name,account_summary:withNote('PROFIT CHECK: 9 Townsend W')};
  const {q,svc,store}=await prodService({rows:[row]});
  q.includeActiveList=true;
  q.vendors.push({Id:'15',Active:true,DisplayName:name,PrintOnCheckName:name,BillAddr:{Line1:'9 Townsend West',City:'Nashua',CountrySubDivisionCode:'NH',PostalCode:'03063'}});
  q.purchases.push({Id:'34',PaymentType:'Check',EntityRef:{value:'15'},TotalAmt:25,TxnDate:'2026-12-01'});
  await svc.stage(row.id,'admin');await svc.lookupPayees(row.id,'admin');
  const held=await svc.choosePayee(row.id,{choice:'pick',vendorId:'15',reason:'Verified by staff'},'admin');
  const token=held.holds.find(h=>h.fragment)?.confirmationToken;
  const link={kind:'link' as const,vendorId:'16',displayName:name,printOnCheckName:name,payeeName:name,mailingAddress:held.payeePick!.mailingAddress,reason:'verified',at:NOW.toISOString(),by:'admin'};
  store.reviews.get(row.id)!.vendorDecision=link;
  await assert.rejects(svc.choosePayee(row.id,{choice:'confirm_address',token},'admin'),{code:'vendor_link_conflict'});
  link.vendorId='15';const confirmed=await svc.choosePayee(row.id,{choice:'confirm_address',token},'admin');
  assert.deepEqual(confirmed.holds.map(h=>h.code),['existing_recorded_payout']);assert.equal(confirmed.vendorDecision?.kind,'link');assert.equal(q.posts.length,0);
});
