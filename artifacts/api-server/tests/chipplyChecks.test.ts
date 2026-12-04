/**
 * Finance → Chipply Checks — synthetic fixtures only. No network, no database,
 * no QuickBooks company: the provider below is an in-memory fake.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildDraft, draftHash, toCents, fromCents } from "../src/lib/finance/chipplyChecks/engine";
import { createSyntheticSource, SYNTHETIC_CANDIDATES } from "../src/lib/finance/chipplyChecks/fixture";
import { createChecksService, paymentMarker, type ProviderAccess } from "../src/lib/finance/chipplyChecks/service";
import { toIntake } from "../src/lib/finance/chipplyChecks/missiveIntake";
import { createQuickBooksSandboxProvider } from "../src/lib/finance/chipplyChecks/quickbooksProvider";
import { isAllowedAccountingRequest, QuickBooksSandboxError, type SandboxService } from "../src/lib/quickbooks/sandbox";
import {
  ProviderRejectedError, ProviderUncertainError,
  type ChecksProvider, type ChecksStore, type ChipplyCheckCandidate, type Intent, type ProviderVendor, type Review,
} from "../src/lib/finance/chipplyChecks/types";

const ACCOUNTS = { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" };
const cand = (id: string) => structuredClone(SYNTHETIC_CANDIDATES.find(c => c.storeId === id)!);

function memoryStore(): ChecksStore & { reviews: Map<string, Review>; intents: Map<string, Intent> } {
  const reviews = new Map<string, Review>(); const intents = new Map<string, Intent>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    reviews, intents,
    async getReview(id) { return structuredClone(reviews.get(id) ?? null); },
    async listReviews() { return [...reviews.values()].map(r => structuredClone(r)); },
    async saveReview(r) { reviews.set(r.storeId, structuredClone(r)); },
    async claimIntent(i) {
      if (intents.has(i.id)) return { claimed: false, intent: structuredClone(intents.get(i.id)!) };
      intents.set(i.id, structuredClone(i)); return { claimed: true, intent: i };
    },
    async saveIntent(i) { intents.set(i.id, structuredClone(i)); },
    async getIntent(id) { return structuredClone(intents.get(id) ?? null); },
    withStoreLock(_id, fn) { const run = chain.then(fn); chain = run.catch(() => undefined); return run; },
  };
}

type Fake = ChecksProvider & {
  vendors: ProviderVendor[]; bills: Array<{ vendorId: string; id: string; balance: string }>;
  purchases: Array<{ id: string; vendorId: string; amount: string; txnDate: string; privateNote: string | null; printStatus: string; paymentType: string; bankAccountId: string; remitTo: any }>;
  creates: { vendor: number; check: number }; failNextCheck: null | "uncertain" | "rejected" | "uncertain_but_created";
};
function fakeProvider(): Fake {
  let next = 100;
  const p: Fake = {
    mode: "sandbox", vendors: [], bills: [], purchases: [], creates: { vendor: 0, check: 0 }, failNextCheck: null,
    async companyName() { return "Sandbox Company_US_1"; },
    async findVendorsByDisplayName(name) { return p.vendors.filter(v => v.displayName === name).map(v => structuredClone(v)); },
    async getVendor(id) { return structuredClone(p.vendors.find(v => v.id === id) ?? null); },
    async createVendor(input) {
      p.creates.vendor++; const id = String(next++);
      p.vendors.push({ id, displayName: input.displayName, printOnCheckName: input.printOnCheckName, billAddr: input.billAddr, active: true });
      return { id };
    },
    async findAccountsByName(name) {
      return [{ id: "35", name: "Checking", accountType: "Bank", active: true }, { id: "60", name: "Miscellaneous", accountType: "Expense", active: true }]
        .filter(a => a.name === name);
    },
    async findOpenBills(vendorId) { return p.bills.filter(b => b.vendorId === vendorId); },
    async findPaymentsToVendorSince(vendorId, since) {
      return p.purchases.filter(x => x.vendorId === vendorId && x.txnDate >= since)
        .map(x => ({ id: x.id, kind: "check" as const, amount: x.amount, txnDate: x.txnDate, privateNote: x.privateNote }));
    },
    async createCheck(input) {
      p.creates.check++;
      const mode = p.failNextCheck; p.failNextCheck = null;
      if (mode === "rejected") throw new ProviderRejectedError("QuickBooks sandbox rejected the request (fixture)");
      if (mode === "uncertain") throw new ProviderUncertainError("timeout (fixture)");
      const id = String(next++);
      p.purchases.push({ id, vendorId: input.vendorId, amount: input.amount, txnDate: "2026-12-04", privateNote: input.privateNote,
        printStatus: "NeedToPrint", paymentType: "Check", bankAccountId: input.bankAccountId, remitTo: input.remitTo });
      if (mode === "uncertain_but_created") throw new ProviderUncertainError("response lost (fixture)");
      return { id };
    },
    async getCheck(id) {
      const x = p.purchases.find(c => c.id === id);
      return x ? { id: x.id, paymentType: x.paymentType, printStatus: x.printStatus, totalAmt: x.amount, vendorId: x.vendorId,
        bankAccountId: x.bankAccountId, remitTo: x.remitTo, privateNote: x.privateNote } : null;
    },
  };
  return p;
}

function setup(opts: { candidates?: ChipplyCheckCandidate[]; connected?: boolean; writes?: boolean } = {}) {
  const provider = fakeProvider(); const store = memoryStore();
  const candidates = opts.candidates ?? structuredClone(SYNTHETIC_CANDIDATES);
  const connected = opts.connected ?? true;
  const access: ProviderAccess = {
    writesEnabled: opts.writes ?? true, writesDisabledReason: opts.writes === false ? "CHIPPLY_CHECKS_SANDBOX_WRITES is not true" : null,
    sandbox: { enabled: connected, connected, reauthorizationRequired: false, disabledReasons: [] },
    async provider() { return connected ? provider : null; },
  };
  const svc = createChecksService({ source: createSyntheticSource({}, candidates), store, access, now: () => new Date("2026-12-04T15:00:00Z") });
  return { svc, provider, store, candidates };
}

test("money uses integer cents", () => {
  assert.equal(toCents("1250.5"), 125050); assert.equal(fromCents(117500), "1175.00");
  assert.equal(toCents("12.345"), null); assert.equal(toCents("abc"), null);
});

test("notes are primary; verified org fees deducted, card fees never deducted", () => {
  const { draft, holds } = buildDraft(cand("syn-1001"), ACCOUNTS);
  assert.deepEqual(holds, []);
  assert.equal(draft!.amount, "1175.00");
  assert.equal(draft!.orgFeesDeducted, "75.00");
  assert.equal(draft!.cardFeesNotDeducted, "41.30");
  assert.equal(draft!.payeeSource, "chipply_notes");
  assert.equal(draft!.mailingAddress.line1, "100 Example Way");
});

test("unverified org fee is held, not deducted", () => {
  const c = cand("syn-1001"); c.report!.orgFees[0].verified = false;
  const { holds } = buildDraft(c, ACCOUNTS);
  assert.ok(holds.some(h => h.code === "org_fee_unverified"));
});

test("missing notes fall back only to a verified prior check", () => {
  const ok = buildDraft(cand("syn-1002"), ACCOUNTS);
  assert.equal(ok.draft!.payeeSource, "verified_prior_check");
  assert.deepEqual(ok.holds, []);
  const unverified = cand("syn-1002"); unverified.priorChecks[0].verified = false;
  assert.ok(buildDraft(unverified, ACCOUNTS).holds.some(h => h.code === "missing_notes_no_verified_prior_check"));
  assert.ok(buildDraft(cand("syn-1005"), ACCOUNTS).holds.some(h => h.code === "missing_notes_no_verified_prior_check"));
});

test("holds: printed name/address mismatch, ambiguity, unfinalized report, recorded payout", () => {
  assert.ok(buildDraft(cand("syn-1003"), ACCOUNTS).holds.some(h => h.code === "prior_check_mismatch"));
  const amb = cand("syn-1002");
  amb.priorChecks.push({ ...amb.priorChecks[0], printOnCheckName: "SYNTHETIC Riverside P.T.O.", reference: "x" });
  assert.ok(buildDraft(amb, ACCOUNTS).holds.some(h => h.code === "prior_check_ambiguous"));
  assert.ok(buildDraft(cand("syn-1004"), ACCOUNTS).holds.some(h => h.code === "report_not_finalized"));
  assert.ok(buildDraft(cand("syn-1006"), ACCOUNTS).holds.some(h => h.code === "existing_recorded_payout"));
});

test("unlabeled stores cannot be staged; duplicate events are held", async () => {
  const { svc } = setup();
  await assert.rejects(svc.stage("syn-1007", "admin"), /manually labeled/);
  const dup = structuredClone(SYNTHETIC_CANDIDATES); dup.push({ ...cand("syn-1001"), storeId: "syn-dup" });
  const r = await setup({ candidates: dup }).svc.stage("syn-1001", "admin");
  assert.equal(r.state, "held");
  assert.ok(r.holds.some(h => h.code === "duplicate_event"));
});

test("full flow: stage → approve → create vendor (read back) → Print Later check (read back), idempotent", async () => {
  const { svc, provider } = setup();
  const staged = await svc.stage("syn-1001", "admin");
  assert.equal(staged.state, "draft");
  assert.deepEqual(staged.vendorPlan, { kind: "create" });
  assert.equal(staged.sandboxCompany, "Sandbox Company_US_1");
  const hash = staged.draftHash!;
  assert.equal(hash, draftHash(staged.draft!));
  await assert.rejects(svc.createCheck("syn-1001", hash, "admin"), /from state "draft"/);
  await svc.approve("syn-1001", hash, "admin");
  await assert.rejects(svc.createCheck("syn-1001", hash, "admin"), /Create or confirm the vendor first/);
  const v = await svc.createVendor("syn-1001", hash, "admin");
  assert.equal(v.state, "vendor_created");
  assert.equal(provider.vendors[0].printOnCheckName, "SYNTHETIC Falcons Boosters");
  const c = await svc.createCheck("syn-1001", hash, "admin");
  assert.equal(c.state, "check_created");
  assert.equal(c.check!.amount, "1175.00");
  assert.equal(c.check!.printStatus, "NeedToPrint");
  assert.ok(provider.purchases[0].privateNote!.includes(paymentMarker("syn-1001")));
  // Repeats never create again.
  await svc.createCheck("syn-1001", hash, "admin");
  await svc.createVendor("syn-1001", hash, "admin");
  assert.deepEqual(provider.creates, { vendor: 1, check: 1 });
  await assert.rejects(svc.stage("syn-1001", "admin"), /already has sandbox activity/);
});

test("concurrent check requests create exactly one check", async () => {
  const { svc, provider } = setup();
  const s = await svc.stage("syn-1001", "admin"); await svc.approve("syn-1001", s.draftHash!, "admin");
  await svc.createVendor("syn-1001", s.draftHash!, "admin");
  const results = await Promise.allSettled([1, 2, 3].map(() => svc.createCheck("syn-1001", s.draftHash!, "admin")));
  assert.ok(results.every(r => r.status === "fulfilled"));
  assert.equal(provider.creates.check, 1);
});

test("approval and writes require writes enabled and a connected sandbox", async () => {
  const off = setup({ writes: false });
  const s = await off.svc.stage("syn-1001", "admin");
  await assert.rejects(off.svc.approve("syn-1001", s.draftHash!, "admin"), /CHIPPLY_CHECKS_SANDBOX_WRITES/);
  const disc = setup({ connected: false });
  const s2 = await disc.svc.stage("syn-1001", "admin");
  assert.equal(s2.vendorPlan.kind, "unavailable");
  await assert.rejects(disc.svc.approve("syn-1001", s2.draftHash!, "admin"), /Connect a QuickBooks sandbox/);
  await assert.rejects((await setup()).svc.approve("syn-1001", "0".repeat(64), "admin"), /No review/);
});

test("a source change after approval stops the workflow before any write", async () => {
  const { svc, provider, candidates } = setup();
  const s = await svc.stage("syn-1001", "admin"); await svc.approve("syn-1001", s.draftHash!, "admin");
  candidates.find(c => c.storeId === "syn-1001")!.notes!.mailingAddress!.line1 = "101 Example Way";
  await assert.rejects(svc.createVendor("syn-1001", s.draftHash!, "admin"), /approved draft changed/);
  assert.equal((await svc.getReview("syn-1001")).state, "stopped_changed");
  assert.equal(provider.creates.vendor, 0);
  await assert.rejects(svc.approve("syn-1001", "f".repeat(64), "admin"), /Cannot approve from state/);
});

test("exact existing vendor is reused; mismatched vendor, open bill and recorded payment are held", async () => {
  const exact = setup();
  const d = buildDraft(cand("syn-1001"), ACCOUNTS).draft!;
  exact.provider.vendors.push({ id: "7", displayName: d.payeeName, printOnCheckName: d.printOnCheckName, billAddr: d.mailingAddress, active: true });
  const s = await exact.svc.stage("syn-1001", "admin");
  assert.deepEqual(s.vendorPlan, { kind: "reuse", vendorId: "7", displayName: d.payeeName });
  await exact.svc.approve("syn-1001", s.draftHash!, "admin");
  await assert.rejects(exact.svc.createVendor("syn-1001", s.draftHash!, "admin"), /already exists/);
  assert.equal((await exact.svc.createCheck("syn-1001", s.draftHash!, "admin")).state, "check_created");
  assert.equal(exact.provider.creates.vendor, 0);

  const mism = setup();
  mism.provider.vendors.push({ id: "8", displayName: d.payeeName, printOnCheckName: "Falcons", billAddr: d.mailingAddress, active: true });
  assert.ok((await mism.svc.stage("syn-1001", "admin")).holds.some(h => h.code === "vendor_mismatch"));

  const bill = setup();
  bill.provider.vendors.push({ id: "9", displayName: d.payeeName, printOnCheckName: d.printOnCheckName, billAddr: d.mailingAddress, active: true });
  bill.provider.bills.push({ vendorId: "9", id: "b1", balance: "10.00" });
  bill.provider.purchases.push({ id: "p1", vendorId: "9", amount: "5.00", txnDate: "2026-11-30", privateNote: null, printStatus: "NotSet", paymentType: "Check", bankAccountId: "35", remitTo: null });
  const held = await bill.svc.stage("syn-1001", "admin");
  assert.ok(held.holds.some(h => h.code === "open_bill"));
  assert.ok(held.holds.some(h => h.code === "existing_recorded_payout"));
});

test("prior-check payee without a matching vendor is held (no vendor creation from incomplete notes)", async () => {
  const { svc } = setup();
  const r = await svc.stage("syn-1002", "admin");
  assert.equal(r.state, "held");
  assert.ok(r.holds.some(h => h.code === "prior_check_vendor_missing"));
});

test("uncertain check write is never retried; read-only reconcile adopts the marked check", async () => {
  const { svc, provider } = setup();
  const s = await svc.stage("syn-1001", "admin"); await svc.approve("syn-1001", s.draftHash!, "admin");
  await svc.createVendor("syn-1001", s.draftHash!, "admin");
  provider.failNextCheck = "uncertain_but_created";
  await assert.rejects(svc.createCheck("syn-1001", s.draftHash!, "admin"), /did not confirm/);
  assert.equal((await svc.getReview("syn-1001")).state, "uncertain");
  await assert.rejects(svc.createCheck("syn-1001", s.draftHash!, "admin"), /from state "uncertain"/);
  assert.equal(provider.creates.check, 1);
  const r = await svc.reconcile("syn-1001", "admin");
  assert.equal(r.state, "check_created");
  assert.equal(provider.creates.check, 1);
});

test("a definite rejection holds the draft; a fresh approval may try again", async () => {
  const { svc, provider } = setup();
  const s = await svc.stage("syn-1001", "admin"); await svc.approve("syn-1001", s.draftHash!, "admin");
  await svc.createVendor("syn-1001", s.draftHash!, "admin");
  provider.failNextCheck = "rejected";
  await assert.rejects(svc.createCheck("syn-1001", s.draftHash!, "admin"), /rejected/);
  assert.equal((await svc.getReview("syn-1001")).state, "held");
  // Vendor already exists from the first pass, so the restaged draft reuses it.
  const again = await svc.stage("syn-1001", "admin");
  assert.equal(again.vendorPlan.kind, "reuse");
  await assert.rejects(svc.stage("syn-1001", "admin").then(() => svc.createCheck("syn-1001", again.draftHash!, "admin")), /from state "draft"/);
  await svc.approve("syn-1001", again.draftHash!, "admin");
  assert.equal((await svc.createCheck("syn-1001", again.draftHash!, "admin")).state, "check_created");
  assert.deepEqual(provider.creates, { vendor: 1, check: 2 });
});

test("accounting allowlist: sandbox reads, vendor create, Print Later check create only", () => {
  const q = (s: string) => `/query?query=${encodeURIComponent(s)}`;
  assert.ok(isAllowedAccountingRequest("GET", q("select * from Vendor where DisplayName = 'x'")));
  assert.ok(isAllowedAccountingRequest("GET", "/purchase/12"));
  assert.ok(!isAllowedAccountingRequest("GET", q("select * from Customer")));
  assert.ok(!isAllowedAccountingRequest("GET", "/companyinfo/1"));
  assert.ok(isAllowedAccountingRequest("POST", "/vendor?requestid=abcdef123456", { DisplayName: "x" }));
  assert.ok(!isAllowedAccountingRequest("POST", "/vendor?requestid=abcdef123456", { Id: "1", SyncToken: "0", DisplayName: "x" }));
  assert.ok(!isAllowedAccountingRequest("POST", "/vendor", { DisplayName: "x" }));
  assert.ok(isAllowedAccountingRequest("POST", "/purchase?requestid=abcdef123456", { PaymentType: "Check", PrintStatus: "NeedToPrint" }));
  assert.ok(!isAllowedAccountingRequest("POST", "/purchase?requestid=abcdef123456", { PaymentType: "Check", PrintStatus: "PrintComplete" }));
  assert.ok(!isAllowedAccountingRequest("POST", "/purchase?requestid=abcdef123456", { PaymentType: "CreditCard", PrintStatus: "NeedToPrint" }));
  assert.ok(!isAllowedAccountingRequest("POST", "/purchase?operation=delete&requestid=abcdef123456", { Id: "1" }));
  assert.ok(!isAllowedAccountingRequest("POST", "/billpayment?requestid=abcdef123456", {}));
  assert.ok(!isAllowedAccountingRequest("POST", "/purchase?requestid=abcdef123456&include=void", { PaymentType: "Check", PrintStatus: "NeedToPrint" }));
});

test("QuickBooks provider sends Print Later checks through the allowlist and maps failures", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let mode: "ok" | "fault" | "uncertain" = "ok";
  const service = {
    async verifyCompany() { return { companyName: "Sandbox Company_US_1" }; },
    async accountingRequest(method: "GET" | "POST", path: string, body?: unknown) {
      if (!isAllowedAccountingRequest(method, path, body)) throw new QuickBooksSandboxError("request_not_allowed", "no");
      calls.push({ method, path, body });
      if (mode === "uncertain") throw new QuickBooksSandboxError("write_uncertain", "unknown");
      if (mode === "fault") return { status: 400, body: { Fault: { Error: [{ Message: "Invalid account" }] } } };
      return { status: 200, body: { Purchase: { Id: "555" } } };
    },
  } as unknown as SandboxService;
  const p = createQuickBooksSandboxProvider(service);
  const input = { vendorId: "7", bankAccountId: "35", expenseAccountId: "60", amount: "1175.00", memo: "m", privateNote: "n",
    remitTo: { line1: "100 Example Way", city: "Concord", state: "NH", postalCode: "03301" } };
  assert.deepEqual(await p.createCheck(input, "abcdef1234567890"), { id: "555" });
  const sent = calls[0];
  assert.equal(sent.path, "/purchase?requestid=abcdef1234567890");
  assert.equal(sent.body.PaymentType, "Check");
  assert.equal(sent.body.PrintStatus, "NeedToPrint");
  assert.equal(sent.body.Line[0].Amount, 1175);
  assert.equal(sent.body.RemitToAddr.Line1, "100 Example Way");
  mode = "fault"; await assert.rejects(p.createCheck(input, "abcdef1234567890"), ProviderRejectedError);
  mode = "uncertain"; await assert.rejects(p.createCheck(input, "abcdef1234567890"), ProviderUncertainError);
  mode = "ok"; await p.findVendorsByDisplayName("O'Brien Boosters");
  assert.match(decodeURIComponent(calls.at(-1)!.path), /DisplayName = 'O\\'Brien Boosters'/);
});

test("Missive intake is read-only source links; the email amount is never a payout", () => {
  const item = toIntake({
    message_id: "m1", thread_id: "t1", delivered_at: "2026-11-12T14:00:00Z",
    subject: "SYNTHETIC Owls Store - Web Store Closed",
    body_text: "Nov 12, 2026, 9:00 AM\nOrganization Contact: Example Person\nTotal Dollars: $2,000.00\nFundraising: $310.25",
    web_url: "https://mail.missiveapp.com/#inbox/conversations/abc",
  });
  assert.equal(item.storeNameInEmail, "SYNTHETIC Owls Store");
  assert.equal(item.fundraisingReportedInEmail, "310.25");
  assert.equal(item.payoutStatus, "not_finalized_email_only");
  assert.equal(item.hubStoreLink.status, "no_stable_key");
  assert.ok(!("amount" in item));
  const unsafe = toIntake({ message_id: "m2", thread_id: "t2", delivered_at: "2026-11-12T14:00:00Z", subject: "x", body_text: "", web_url: "javascript:alert(1)" });
  assert.equal(unsafe.missiveUrl, null);
});

test("Chipply Stores link only by an explicit stable id, never by name", async () => {
  const candidates = structuredClone(SYNTHETIC_CANDIDATES);
  candidates[0].chipplyStoreId = "11111111-1111-1111-1111-111111111111";
  candidates[1].chipplyStoreId = "22222222-2222-2222-2222-222222222222";
  const looked: string[][] = [];
  const store = memoryStore();
  const svc = createChecksService({
    source: createSyntheticSource({}, candidates), store,
    access: { writesEnabled: false, writesDisabledReason: "off", sandbox: { enabled: false, connected: false, reauthorizationRequired: false, disabledReasons: [] }, async provider() { return null; } },
    // A store sharing a candidate's NAME but not its id must not link.
    hubStores: async (ids) => { looked.push(ids); return [{ id: "11111111-1111-1111-1111-111111111111", storeName: "Linked" }]; },
  });
  const rows = (await svc.overview()).candidates;
  assert.deepEqual(looked, [["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"]]);
  assert.equal(rows[0].hubStoreStatus, "linked");
  assert.equal(rows[1].hubStoreStatus, "key_not_found");
  assert.equal(rows[1].hubStore, null);
  assert.ok(rows.slice(2).every(r => r.hubStoreStatus === "no_stable_key" && r.hubStore === null));
});
