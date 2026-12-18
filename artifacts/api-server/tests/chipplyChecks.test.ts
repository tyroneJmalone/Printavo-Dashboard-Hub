/**
 * Finance → Chipply Checks — synthetic fixtures only. No network, no database,
 * no QuickBooks company: the provider below is an in-memory fake.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildDraft, draftHash, toCents, fromCents } from "../src/lib/finance/chipplyChecks/engine";
import { createSyntheticSource, SYNTHETIC_CANDIDATES } from "../src/lib/finance/chipplyChecks/fixture";
import { createChecksService, paymentMarker, type ProviderAccess } from "../src/lib/finance/chipplyChecks/service";
import { CHECK_ACTION_PERMISSION, CHECK_BATCH_PERMISSION, CHECK_APPROVAL_ROLES, CHECK_REVIEW_ROLES, canApproveChecks, canReviewChecks, requireCheckPermission } from "../src/lib/finance/chipplyChecks/permissions";
import { batchLink, CHECK_BATCH_SUMMARY_RECIPIENT, type BatchEmail, type BatchMailer, type CheckBatch } from "../src/lib/finance/chipplyChecks/batch";
import { toIntake } from "../src/lib/finance/chipplyChecks/missiveIntake";
import { createQuickBooksSandboxProvider } from "../src/lib/finance/chipplyChecks/quickbooksProvider";
import { isAllowedAccountingRequest, QuickBooksSandboxError, type SandboxService } from "../src/lib/quickbooks/sandbox";
import {
  ProviderRejectedError, ProviderUncertainError,
  type ChecksProvider, type ChecksStore, type ChipplyCheckCandidate, type Intent, type ProviderVendor, type Review,
} from "../src/lib/finance/chipplyChecks/types";

const ACCOUNTS = { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" };
const cand = (id: string) => structuredClone(SYNTHETIC_CANDIDATES.find(c => c.storeId === id)!);

function memoryStore(): ChecksStore & { reviews: Map<string, Review>; intents: Map<string, Intent>; batches: Map<string, CheckBatch> } {
  const reviews = new Map<string, Review>(); const intents = new Map<string, Intent>(); const batches = new Map<string, CheckBatch>();
  const confirmations = new Map<string, any>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    reviews, intents, batches,
    async claimBatch(b) {
      if (batches.has(b.id)) return { claimed: false, batch: structuredClone(batches.get(b.id)!) };
      batches.set(b.id, structuredClone(b)); return { claimed: true, batch: b };
    },
    async saveBatch(b) { batches.set(b.id, structuredClone(b)); },
    async saveBatchConfirmation(c) { confirmations.set(c.id, structuredClone(c)); },
    async takeBatchConfirmation(id) { const c = confirmations.get(id) ?? null; confirmations.delete(id); return c; },
    async getBatch(id) { return structuredClone(batches.get(id) ?? null); },
    async listBatches() { return [...batches.values()].map(b => structuredClone(b)); },
    async getReview(id) { return structuredClone(reviews.get(id) ?? null); },
    async listReviews() { return [...reviews.values()].map(r => structuredClone(r)); },
    async saveReview(r) { reviews.set(r.storeId, structuredClone(r)); },
    async claimIntent(i) {
      if (intents.has(i.id)) return { claimed: false, intent: structuredClone(intents.get(i.id)!) };
      intents.set(i.id, structuredClone(i)); return { claimed: true, intent: i };
    },
    async saveIntent(i) { intents.set(i.id, structuredClone(i)); },
    async getIntent(id) { return structuredClone(intents.get(id) ?? null); },
    async listIntentsForStore(storeId) { return [...intents.values()].filter(i => i.storeId === storeId).map(i => structuredClone(i)); },
    withStoreLock(_id, fn) { const run = chain.then(fn); chain = run.catch(() => undefined); return run; },
  };
}

type Fake = ChecksProvider & {
  vendors: ProviderVendor[]; bills: Array<{ vendorId: string; id: string; balance: string }>;
  purchases: Array<{ id: string; memo?: string; vendorId: string; amount: string; txnDate: string; privateNote: string | null; printStatus: string; paymentType: string; bankAccountId: string; remitTo: any }>;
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
    async findMarkedChecksSince(marker, since) {
      return p.purchases.filter(x => x.txnDate >= since && (x.privateNote ?? "").includes(marker))
        .map(x => ({ id: x.id, kind: "check" as const, amount: x.amount, txnDate: x.txnDate, privateNote: x.privateNote }));
    },
    async createCheck(input) {
      p.creates.check++;
      const mode = p.failNextCheck; p.failNextCheck = null;
      if (mode === "rejected") throw new ProviderRejectedError("QuickBooks sandbox rejected the request (fixture)");
      if (mode === "uncertain") throw new ProviderUncertainError("timeout (fixture)");
      const id = String(next++);
      p.purchases.push({ id, memo: input.memo, vendorId: input.vendorId, amount: input.amount, txnDate: "2026-12-04", privateNote: input.privateNote,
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

function setup(opts: { candidates?: ChipplyCheckCandidate[]; connected?: boolean; writes?: boolean; mailer?: BatchMailer; hubBaseUrl?: string;
  policy?: Parameters<typeof createChecksService>[0]["policy"]; now?: () => Date } = {}) {
  const provider = fakeProvider(); const store = memoryStore();
  const candidates = opts.candidates ?? structuredClone(SYNTHETIC_CANDIDATES);
  const connected = opts.connected ?? true;
  const access: ProviderAccess = {
    writesEnabled: opts.writes ?? true, writesDisabledReason: opts.writes === false ? "CHIPPLY_CHECKS_SANDBOX_WRITES is not true" : null,
    sandbox: { enabled: connected, connected, reauthorizationRequired: false, disabledReasons: [] },
    async provider() { return connected ? provider : null; },
  };
  const svc = createChecksService({ source: createSyntheticSource({}, candidates), store, access, now: opts.now ?? (() => new Date("2026-12-04T15:00:00Z")),
    mailer: opts.mailer, hubBaseUrl: opts.hubBaseUrl, policy: opts.policy });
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
  await assert.rejects(svc.stage("syn-1007", "admin"), /marked ready for a check/);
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
  const mh = (await mism.svc.stage("syn-1001", "admin")).holds.find(h => h.code === "vendor_mismatch");
  assert.ok(mh);
  // The hold carries the vendor's details so staff can compare and resolve it from the panel.
  assert.equal(mh!.vendor?.id, "8"); assert.equal(mh!.vendor?.printOnCheckName, "Falcons");
  assert.equal(mh!.vendor?.nameDiffers, true); assert.equal(mh!.vendor?.addrDiffers, false);
  // Taking the vendor's printed name (a normal staff edit) clears the hold.
  const fixed = await mism.svc.editDraft("syn-1001", { expectedRevision: 0, changes: { printOnCheckName: "Falcons" }, note: "Use the vendor's details" }, "admin");
  assert.ok(!fixed.holds.some(h => h.code === "vendor_mismatch"));

  // QuickBooks keeping the payee name on address line 1 is the same address.
  const nameLine = setup();
  nameLine.provider.vendors.push({ id: "12", displayName: d.payeeName, printOnCheckName: d.printOnCheckName, active: true,
    billAddr: { ...d.mailingAddress, line1: d.payeeName, line2: d.mailingAddress.line1 },
    addressText: [d.payeeName, d.mailingAddress.line1, d.mailingAddress.city, d.mailingAddress.state, d.mailingAddress.postalCode].join(", ") });
  assert.equal((await nameLine.svc.stage("syn-1001", "admin")).vendorPlan.kind, "reuse");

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
  await assert.rejects(svc.createCheck("syn-1001", s.draftHash!, "admin"), /no confirmed result/);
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
      if (path.startsWith("/query")) return { status: 200, body: { QueryResponse: {} } };
      return { status: 200, body: { Purchase: { Id: "555" } } };
    },
  } as unknown as SandboxService;
  const p = createQuickBooksSandboxProvider(service);
  const input = { vendorId: "7", bankAccountId: "35", expenseAccountId: "60", amount: "1175.00", memo: "m", privateNote: "n",
    remitTo: { line1: "100 Example Way", city: "Concord", state: "NH", postalCode: "03301" } };
  assert.deepEqual(await p.createCheck(input, "abcdef1234567890"), { id: "555", intuitTid: null });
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

// ---------- Editable review drafts (this draft only) ----------
const NEW_ADDR = { line1: "200 Example Ave", line2: "Suite 4", city: "Concord", state: "nh", postalCode: "03301" };

test("edits apply to this draft only; source values are preserved with who, when and why", async () => {
  const { svc, provider, candidates } = setup();
  const before = structuredClone(candidates);
  const s = await svc.stage("syn-1001", "admin");
  const original = structuredClone(s.draft!);
  const r = await svc.editDraft("syn-1001", {
    expectedRevision: 0, note: "Booster club treasurer emailed a new address",
    changes: { payeeName: "SYNTHETIC Falcons Booster Club", printOnCheckName: "SYNTHETIC Falcons Booster Club", mailingAddress: NEW_ADDR, amount: "1100.00", memo: "Fall fundraiser payout" },
  }, "finance@example.test");
  assert.equal(r.editRevision, 1);
  assert.deepEqual(r.sourceDraft, original, "source draft is kept unchanged");
  assert.equal(r.draft!.payeeName, "SYNTHETIC Falcons Booster Club");
  assert.equal(r.draft!.mailingAddress.state, "NH");
  assert.equal(r.draft!.amount, "1100.00");
  assert.equal(r.draft!.amountAdjustment, "-75.00");
  assert.equal(r.draft!.payeeSource, "staff_override");
  assert.equal(r.draft!.memo, "Fall fundraiser payout");
  assert.deepEqual(r.draft!.editedFields, ["payeeName", "printOnCheckName", "mailingAddress", "amount", "memo"]);
  assert.equal(r.draftHash, draftHash(r.draft!));
  const o = r.overrides!.amount!;
  assert.deepEqual([o.sourceValue, o.value, o.by, o.at], ["1175.00", "1100.00", "finance@example.test", "2026-12-04T15:00:00.000Z"]);
  assert.equal(r.audit!.length, 1, "one save = one audit entry");
  const a = r.audit![0];
  assert.equal(a.changes.length, 5); assert.equal(a.by, "finance@example.test");
  assert.ok(a.changes.every(c => c.action === "edited"));
  assert.deepEqual(a.changes.find(c => c.field === "amount"), { field: "amount", action: "edited", before: "1175.00", after: "1100.00" });
  assert.equal(r.notes!.length, 1);
  assert.equal(r.notes![0].text, "Booster club treasurer emailed a new address");
  assert.equal(r.notes![0].auditId, a.id); assert.equal(a.noteId, r.notes![0].id); assert.equal(o.noteId, a.noteId);
  assert.deepEqual(candidates, before, "source report, notes and store data untouched");
  assert.deepEqual(provider.creates, { vendor: 0, check: 0 });
  assert.equal(provider.vendors.length, 0, "no vendor master change");
});

test("every check-detail change needs an internal reason note, including memo and restores", async () => {
  const { svc } = setup();
  await svc.stage("syn-1001", "admin");
  for (const changes of [{ amount: "1000.00" }, { payeeName: "X Club" }, { printOnCheckName: "X Club" }, { mailingAddress: NEW_ADDR }]) {
    await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 0, changes }, "admin"), /internal reason note/);
  }
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 0, changes: { memo: "New memo" } }, "admin"), /internal reason note/);
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 0, note: "   \n ", changes: { memo: "New memo" } }, "admin"), /internal reason note/, "blank note refused");
  const r = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "Customer asked for store name on memo", changes: { memo: "New memo" } }, "admin");
  assert.equal(r.draft!.memo, "New memo");
  assert.equal(r.overrides!.memo!.noteId, r.notes![0].id);
  assert.equal(r.audit![0].noteId, r.notes![0].id);
  assert.deepEqual(r.audit![0].changes[0], { field: "memo", action: "edited", before: "Merch Fundraiser Proceeds - Nice Work!", after: "New memo" });
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 1, revert: ["memo"] }, "admin"), /internal reason note/, "restores need a note too");
  assert.equal((await svc.getReview("syn-1001")).draft!.memo, "New memo");
});

test("invalid edits and non-editable fields are refused", async () => {
  const { svc } = setup();
  await svc.stage("syn-1001", "admin");
  const e = (changes: object) => svc.editDraft("syn-1001", { expectedRevision: 0, note: "testing", changes }, "admin");
  await assert.rejects(e({ amount: "-5" }), /positive/);
  await assert.rejects(e({ amount: "12.345" }), /positive/);
  await assert.rejects(e({ amount: "1250.01" }), /more than the report/);
  await assert.rejects(e({ mailingAddress: { line1: "1 Way", city: "Concord", state: "New Hampshire", postalCode: "03301" } }), /at most 2|two-letter/);
  await assert.rejects(e({ mailingAddress: { line1: "1 Way", city: "Concord", state: "NH", postalCode: "3301" } }), /two-letter state and ZIP/);
  await assert.rejects(e({ payeeName: "   " }), /cannot be empty/);
  await assert.rejects(e({ storeId: "syn-1003" }), /cannot be edited: storeId/);
  await assert.rejects(e({ eventId: "1" }), /cannot be edited/);
  await assert.rejects(e({ bankAccountName: "Savings" }), /cannot be edited/);
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 0, note: "x".repeat(1001), changes: { amount: "1.00" } }, "admin"), /3–1000/);
  const ok = await e({ amount: "$1,000.00" });
  assert.equal(ok.draft!.amount, "1000.00");
  assert.equal(ok.draft!.storeId, "syn-1001");
  assert.equal(ok.draft!.eventId, "900101", "payout identity is fixed");
});

test("conflicting edits: a stale revision is refused and nothing is lost", async () => {
  const { svc } = setup();
  await svc.stage("syn-1001", "admin");
  const [a, b] = await Promise.allSettled([
    svc.editDraft("syn-1001", { expectedRevision: 0, note: "admin A correction", changes: { amount: "1000.00" } }, "a@example.test"),
    svc.editDraft("syn-1001", { expectedRevision: 0, note: "admin B correction", changes: { amount: "900.00" } }, "b@example.test"),
  ]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.match(String((b as PromiseRejectedResult).reason.message), /Someone else saved/);
  const r = await svc.getReview("syn-1001");
  assert.equal(r.draft!.amount, "1000.00"); assert.equal(r.editRevision, 1);
  const next = await svc.editDraft("syn-1001", { expectedRevision: 1, note: "admin B after reload", changes: { amount: "900.00" } }, "b@example.test");
  assert.equal(next.draft!.amount, "900.00");
  assert.deepEqual(next.audit!.map(h => [h.changes[0].before, h.changes[0].after, h.by]), [["1175.00", "1000.00", "a@example.test"], ["1000.00", "900.00", "b@example.test"]]);
  assert.deepEqual(next.notes!.map(n => n.text), ["admin A correction", "admin B after reload"], "earlier notes are kept");
});

test("every saved edit (including memo) clears approval; the old approval hash cannot be used", async () => {
  const { svc, provider } = setup();
  const s = await svc.stage("syn-1001", "admin");
  await svc.approve("syn-1001", s.draftHash!, "admin");
  const r = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "Treasurer asked for a clearer memo", changes: { memo: "Changed memo" } }, "admin");
  assert.equal(r.state, "draft");
  assert.equal(r.approvedHash, null); assert.equal(r.approvedBy, null);
  assert.notEqual(r.draftHash, s.draftHash);
  assert.match(r.events.at(-1)!.detail!, /approval cleared/);
  await assert.rejects(svc.createVendor("syn-1001", s.draftHash!, "admin"), /from state "draft"/);
  await assert.rejects(svc.approve("syn-1001", s.draftHash!, "admin"), /out of date/);
  assert.deepEqual(provider.creates, { vendor: 0, check: 0 });
  // Re-approval of the edited values, then the memo flows to the check.
  await svc.approve("syn-1001", r.draftHash!, "admin");
  await svc.createVendor("syn-1001", r.draftHash!, "admin");
  const c = await svc.createCheck("syn-1001", r.draftHash!, "admin");
  assert.equal(c.state, "check_created");
  assert.ok(provider.purchases[0].memo === "Changed memo");
});

test("an unchanged save or saving the source value back is not an edit; reverting restores the source hash", async () => {
  const { svc } = setup();
  const s = await svc.stage("syn-1001", "admin");
  const same = await svc.editDraft("syn-1001", { expectedRevision: 0, changes: { amount: "1175.00" } }, "admin");
  assert.equal(same.editRevision, 0); assert.equal(same.draftHash, s.draftHash);
  const e = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "short pay", changes: { amount: "1000.00" } }, "admin");
  const back = await svc.editDraft("syn-1001", { expectedRevision: 1, revert: ["amount"], note: "Fee turned out to be already deducted" }, "admin");
  assert.equal(back.draftHash, s.draftHash, "fully reverted draft equals the source draft");
  assert.deepEqual(back.overrides, {});
  assert.equal(back.audit!.at(-1)!.changes[0].action, "reverted");
  assert.equal(back.audit!.length, 2, "audit keeps both the edit and the revert");
  assert.notEqual(e.draftHash, s.draftHash);
});

test("a source change after an edit holds the draft and invalidates approval", async () => {
  const { svc, provider, candidates } = setup();
  await svc.stage("syn-1001", "admin");
  const e = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "new treasurer address", changes: { mailingAddress: NEW_ADDR } }, "admin");
  await svc.approve("syn-1001", e.draftHash!, "admin");
  // The source address changes (the field the staff edit covers), and separately the report total.
  candidates.find(c => c.storeId === "syn-1001")!.notes!.mailingAddress!.line1 = "101 Example Way";
  await assert.rejects(svc.createVendor("syn-1001", e.draftHash!, "admin"), /approved draft changed/);
  const stopped = await svc.getReview("syn-1001");
  assert.equal(stopped.state, "stopped_changed"); assert.equal(stopped.approvedHash, null);
  assert.ok(stopped.holds.some(h => h.code === "override_source_changed"));
  assert.equal(provider.creates.vendor, 0);
  // Re-saving the edit against the new source clears that hold (needs the reason again).
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 1, changes: { mailingAddress: NEW_ADDR } }, "admin"), /internal reason note/);
  const resaved = await svc.editDraft("syn-1001", { expectedRevision: 1, note: "confirmed with treasurer", changes: { mailingAddress: NEW_ADDR } }, "admin");
  assert.equal(resaved.state, "draft");
  assert.equal((resaved.overrides!.mailingAddress!.sourceValue as { line1: string }).line1, "101 Example Way");
});

test("a report total that drops below an edited amount holds the draft", async () => {
  const { svc, candidates } = setup();
  await svc.stage("syn-1001", "admin");
  await svc.editDraft("syn-1001", { expectedRevision: 0, note: "partial payout", changes: { amount: "1200.00" } }, "admin");
  candidates.find(c => c.storeId === "syn-1001")!.report!.fundraisingTotal = "1000.00";
  const r = await svc.stage("syn-1001", "admin");
  assert.equal(r.state, "held");
  assert.ok(r.holds.some(h => h.code === "override_amount_above_report"));
  assert.ok(r.holds.some(h => h.code === "override_source_changed"), "re-stage keeps the edit and flags the source change");
  assert.equal(r.draft!.amount, "1200.00");
});

test("payee edit that needs a new vendor: preview, separate approval, then creation of exactly that vendor", async () => {
  const { svc, provider } = setup();
  await svc.stage("syn-1002", "admin");   // payee came from a verified prior check
  const r = await svc.editDraft("syn-1002", { expectedRevision: 0, note: "PTO renamed its account", changes: {
    payeeName: "SYNTHETIC Riverside Parents Assoc.", printOnCheckName: "SYNTHETIC Riverside Parents Assoc." } }, "admin");
  assert.equal(r.state, "draft");
  assert.deepEqual(r.vendorPlan, { kind: "create" });
  assert.equal(provider.creates.vendor, 0, "editing never creates anything");
  await assert.rejects(svc.createVendor("syn-1002", r.draftHash!, "admin"), /from state "draft"/);
  await svc.approve("syn-1002", r.draftHash!, "admin");
  const v = await svc.createVendor("syn-1002", r.draftHash!, "admin");
  assert.equal(v.state, "vendor_created");
  assert.equal(provider.vendors[0].displayName, "SYNTHETIC Riverside Parents Assoc.");
  assert.equal(provider.vendors[0].billAddr!.line1, "22 Example Lane");
  assert.equal(provider.creates.check, 0, "the check needs its own approval");
});

test("ambiguous or mismatched vendors for an edited payee are held, never substituted", async () => {
  const amb = setup();
  await amb.svc.stage("syn-1001", "admin");
  amb.provider.vendors.push(
    { id: "21", displayName: "SYNTHETIC Owls", printOnCheckName: "SYNTHETIC Owls", billAddr: { ...NEW_ADDR, state: "NH" }, active: true },
    { id: "22", displayName: "SYNTHETIC Owls", printOnCheckName: "SYNTHETIC Owls", billAddr: { ...NEW_ADDR, state: "NH" }, active: true });
  const a = await amb.svc.editDraft("syn-1001", { expectedRevision: 0, note: "use Owls", changes: { payeeName: "SYNTHETIC Owls" } }, "admin");
  assert.equal(a.state, "held"); assert.ok(a.holds.some(h => h.code === "vendor_ambiguous"));

  const mm = setup();
  await mm.svc.stage("syn-1001", "admin");
  mm.provider.vendors.push({ id: "31", displayName: "SYNTHETIC Owls", printOnCheckName: "SYNTHETIC Owls", billAddr: { ...NEW_ADDR, state: "NH" }, active: true });
  const m = await mm.svc.editDraft("syn-1001", { expectedRevision: 0, note: "use Owls", changes: { payeeName: "SYNTHETIC Owls" } }, "admin");
  assert.equal(m.state, "held"); assert.ok(m.holds.some(h => h.code === "vendor_mismatch"));
  assert.equal(m.vendorPlan.kind, "unavailable");
  assert.equal(mm.provider.creates.vendor, 0);
});

test("edits re-check open bills and recorded payments for the newly matched vendor", async () => {
  const { svc, provider } = setup();
  await svc.stage("syn-1001", "admin");
  const addr = { line1: "200 Example Ave", line2: null, city: "Concord", state: "NH", postalCode: "03301" };
  provider.vendors.push({ id: "41", displayName: "SYNTHETIC Owls", printOnCheckName: "SYNTHETIC Owls", billAddr: addr, active: true });
  provider.bills.push({ vendorId: "41", id: "b9", balance: "1.00" });
  provider.purchases.push({ id: "p9", vendorId: "41", amount: "5.00", txnDate: "2026-11-30", privateNote: null, printStatus: "NotSet", paymentType: "Check", bankAccountId: "35", remitTo: null });
  const r = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "pay the Owls account", changes: { payeeName: "SYNTHETIC Owls", printOnCheckName: "SYNTHETIC Owls", mailingAddress: addr } }, "admin");
  assert.equal(r.state, "held");
  assert.deepEqual(r.vendorPlan, { kind: "reuse", vendorId: "41", displayName: "SYNTHETIC Owls" });
  assert.ok(r.holds.some(h => h.code === "open_bill"));
  assert.ok(r.holds.some(h => h.code === "existing_recorded_payout"));
});

test("editing after a vendor was created re-matches it; posted or unconfirmed checks are never edited", async () => {
  const { svc, provider } = setup();
  const s = await svc.stage("syn-1001", "admin");
  await svc.approve("syn-1001", s.draftHash!, "admin");
  await svc.createVendor("syn-1001", s.draftHash!, "admin");
  const e = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "short by league fee", changes: { amount: "1100.00" } }, "admin");
  assert.equal(e.state, "draft"); assert.equal(e.vendor, null);
  assert.deepEqual(e.vendorPlan, { kind: "reuse", vendorId: provider.vendors[0].id, displayName: provider.vendors[0].displayName });
  await svc.approve("syn-1001", e.draftHash!, "admin");
  const posted = await svc.createCheck("syn-1001", e.draftHash!, "admin");
  assert.equal(posted.check!.amount, "1100.00");
  assert.equal(provider.creates.vendor, 1);
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 1, changes: { memo: "late fix" } }, "admin"), /never corrected in place/);

  const u = setup();
  const s2 = await u.svc.stage("syn-1001", "admin"); await u.svc.approve("syn-1001", s2.draftHash!, "admin");
  await u.svc.createVendor("syn-1001", s2.draftHash!, "admin");
  u.provider.failNextCheck = "uncertain";
  await assert.rejects(u.svc.createCheck("syn-1001", s2.draftHash!, "admin"), /did not confirm/);
  await assert.rejects(u.svc.editDraft("syn-1001", { expectedRevision: 0, changes: { memo: "x memo" } }, "admin"), /Reconcile/);
});

test("drafts without edits keep their original hash (existing reviews stay valid)", () => {
  const d = buildDraft(cand("syn-1001"), ACCOUNTS).draft!;
  assert.ok(!("editedFields" in d) && !("sourceDraftHash" in d) && !("amountAdjustment" in d));
});

// ---------- Internal notes, payload separation and permissions ----------
const SECRET_NOTE = "INTERNAL-ONLY customer called 2026-12-01 with the new address (zq81)";
const MARK = "zq81";

/** Wraps every provider method so all outgoing arguments can be inspected. */
function recordCalls(p: ReturnType<typeof setup>["provider"]) {
  const calls: unknown[] = [];
  for (const k of Object.keys(p) as (keyof typeof p)[]) {
    const f = p[k];
    if (typeof f === "function") (p as any)[k] = (...args: unknown[]) => { calls.push([k, args]); return (f as any).apply(p, args); };
  }
  return calls;
}

test("notes-only entries keep check details, hash and approval; corrections append", async () => {
  const { svc, provider } = setup();
  const s = await svc.stage("syn-1001", "admin");
  const ap = await svc.approve("syn-1001", s.draftHash!, "admin");
  const n1 = await svc.addNote("syn-1001", { text: "Treasurer confirmed by phone\non Dec 1." }, "reviewer@example.test");
  assert.equal(n1.state, "approved"); assert.equal(n1.approvedHash, ap.approvedHash); assert.equal(n1.draftHash, s.draftHash);
  assert.equal(n1.editRevision, 0, "a note is not a check-detail edit");
  assert.equal(n1.notes![0].text, "Treasurer confirmed by phone\non Dec 1.");
  assert.equal(n1.notes![0].auditId, null);
  const first = n1.notes![0];
  const n2 = await svc.addNote("syn-1001", { text: "Correction: the call was on Dec 2.", correctsNoteId: first.id }, "reviewer@example.test");
  assert.equal(n2.notes!.length, 2);
  assert.deepEqual(n2.notes![0], first, "the corrected note is unchanged");
  assert.equal(n2.notes![1].correctsNoteId, first.id);
  await assert.rejects(svc.addNote("syn-1001", { text: "x", correctsNoteId: first.id }, "a"), /3–1000/);
  await assert.rejects(svc.addNote("syn-1001", { text: "valid text", correctsNoteId: "note-999" }, "a"), /not found/);
  await assert.rejects(svc.addNote("syn-1001", { text: "   " }, "a"), /Write the internal note/);
  // Approval still valid: the check can be created without reapproval.
  await svc.createVendor("syn-1001", ap.approvedHash!, "admin");
  assert.equal((await svc.createCheck("syn-1001", ap.approvedHash!, "admin")).state, "check_created");
  assert.equal(provider.creates.check, 1);
  // Notes remain possible after posting (internal only); check details do not.
  const late = await svc.addNote("syn-1001", { text: "Check handed to treasurer." }, "admin");
  assert.equal(late.notes!.length, 3); assert.equal(late.state, "check_created");
});

test("a note sent with no detail change is refused as an edit (use a notes-only entry)", async () => {
  const { svc } = setup();
  await svc.stage("syn-1001", "admin");
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 0, note: "just a note", changes: { amount: "1175.00" } }, "a"), /add an internal note instead/);
  await assert.rejects(svc.editDraft("syn-1001", { expectedRevision: 0, note: "just a note" }, "a"), /add an internal note instead/);
  assert.equal((await svc.getReview("syn-1001")).notes!.length, 0);
});

test("audit entries and notes are retained across edits, re-staging and reverts", async () => {
  const { svc } = setup();
  await svc.stage("syn-1001", "admin");
  await svc.editDraft("syn-1001", { expectedRevision: 0, note: "Overlooked league fee of $75", changes: { amount: "1100.00" } }, "a");
  await svc.addNote("syn-1001", { text: "Fee receipt is in the shared drive." }, "b");
  const rs = await svc.stage("syn-1001", "admin");
  assert.equal(rs.audit!.length, 1); assert.equal(rs.notes!.length, 2);
  const rv = await svc.editDraft("syn-1001", { expectedRevision: 1, revert: ["amount"], note: "Fee was already deducted by Chipply" }, "c");
  assert.equal(rv.audit!.length, 2); assert.equal(rv.notes!.length, 3);
  assert.deepEqual(rv.audit![0], rs.audit![0], "earlier audit entry unchanged");
  assert.equal(rv.audit![1].noteId, rv.notes![2].id);
});

test("internal notes never reach the draft, memo, hash, QuickBooks payloads, intents or event log", async () => {
  const { svc, provider, store } = setup();
  const calls = recordCalls(provider);
  await svc.stage("syn-1001", "admin");
  const e = await svc.editDraft("syn-1001", { expectedRevision: 0, note: SECRET_NOTE,
    changes: { mailingAddress: { line1: "200 Example Ave", city: "Concord", state: "NH", postalCode: "03301" }, memo: "Spring store payout" } }, "admin");
  await svc.addNote("syn-1001", { text: `Second ${SECRET_NOTE}` }, "admin");
  const r0 = await svc.getReview("syn-1001");
  assert.ok(!JSON.stringify(r0.draft).includes(MARK), "draft (hashed check details) has no note text");
  assert.equal(r0.draft!.memo, "Spring store payout");
  assert.equal(r0.draftHash, e.draftHash, "notes-only entry does not change the hash");
  await svc.approve("syn-1001", e.draftHash!, "admin");
  await svc.createVendor("syn-1001", e.draftHash!, "admin");
  const done = await svc.createCheck("syn-1001", e.draftHash!, "admin");
  assert.equal(done.state, "check_created");
  assert.ok(calls.length > 5, "provider calls were recorded");
  assert.ok(!JSON.stringify(calls).includes(MARK), "no QuickBooks request contains note text");
  assert.ok(provider.purchases.every(p => !String(p.privateNote).includes(MARK)));
  assert.ok(provider.purchases[0].memo === "Spring store payout", "printed memo stays separately editable");
  assert.ok(!JSON.stringify(done.events).includes(MARK), "event log has no note text");
  const intents = await Promise.all(["vendor", "check"].map(async st => store.getIntent(`${st}:syn-1001:${done.approvedHash!.slice(0, 24)}:0`)));
  assert.ok(intents.every(Boolean)); assert.ok(!JSON.stringify(intents).includes(MARK));
  // Validation errors never echo note text.
  await assert.rejects(svc.addNote("syn-1001", { text: `${MARK}${"x".repeat(1001)}` }, "a"), (err: Error) => !err.message.includes(MARK));
});

test("permissions: review/edit/notes and approval/writes are separate; nobody new gets review", () => {
  assert.deepEqual([...CHECK_REVIEW_ROLES], ["admin"], "review stays admin-only until a separate role decision");
  assert.deepEqual([...CHECK_APPROVAL_ROLES], ["admin"]);
  for (const role of ["staff", "manager", "", "viewer"]) {
    assert.equal(canReviewChecks({ role }), false, role); assert.equal(canApproveChecks({ role }), false, role);
  }
  assert.equal(canReviewChecks(undefined), false); assert.equal(canApproveChecks(null), false);
  assert.equal(canReviewChecks({ role: "admin" }), true); assert.equal(canApproveChecks({ role: "admin" }), true);
  assert.deepEqual(CHECK_ACTION_PERMISSION, { stage: "review", edit: "review", notes: "review", approve: "approval", confirm: "approval", vendor: "approval", check: "approval", reconcile: "approval", vendor_choice: "approval", payee_lookup: "approval", payee_choice: "approval" });
});

test("permissions: a reviewer-only role could edit and note but never approve or write", () => {
  // Simulates a FUTURE review-only grant to prove the two authorities are independent.
  (CHECK_REVIEW_ROLES as Set<string>).add("finance_reviewer");
  try {
    const reviewer = { role: "finance_reviewer" };
    assert.equal(canReviewChecks(reviewer), true);
    assert.equal(canApproveChecks(reviewer), false);
    const run = (perm: "review" | "approval", staff: unknown) => {
      let status = 200, nexted = false;
      const res = { status(c: number) { status = c; return res; }, json() { return res; } };
      requireCheckPermission(perm)({ staff } as any, res as any, () => { nexted = true; });
      return nexted ? 200 : status;
    };
    for (const [action, perm] of Object.entries(CHECK_ACTION_PERMISSION)) {
      assert.equal(run(perm, reviewer), perm === "review" ? 200 : 403, action);
      assert.equal(run(perm, { role: "admin" }), 200, action);
      assert.equal(run(perm, { role: "staff" }), 403, action);
      assert.equal(run(perm, undefined), 403, action);
    }
    // Approval without review is impossible too.
    (CHECK_APPROVAL_ROLES as Set<string>).add("approver_only");
    try { assert.equal(canApproveChecks({ role: "approver_only" }), false); }
    finally { (CHECK_APPROVAL_ROLES as Set<string>).delete("approver_only"); }
  } finally { (CHECK_REVIEW_ROLES as Set<string>).delete("finance_reviewer"); }
});

// ---------- Approved batches → QuickBooks results → one summary email ----------
function fakeMailer(opts: { fail?: boolean } = {}) {
  const sent: Array<{ email: BatchEmail; key: string }> = [];
  const m: BatchMailer & { sent: typeof sent } = {
    mode: "live", sent,
    async send(email, key) { sent.push({ email: structuredClone(email), key }); if (opts.fail) throw new Error("timeout (fixture)"); return { id: `mail-${sent.length}` }; },
  };
  return m;
}
/** Second clean synthetic store (distinct event, payee and address). */
function twoStoreCandidates() {
  const c = structuredClone(SYNTHETIC_CANDIDATES);
  const b = { ...cand("syn-1001"), storeId: "syn-2001", eventId: "900201", storeName: "Synthetic Eagles Store", organizationName: "SYNTHETIC Eagles PTO" };
  b.notes = { ...b.notes!, payeeName: "SYNTHETIC Eagles PTO", printOnCheckName: "SYNTHETIC Eagles PTO",
    mailingAddress: { line1: "300 Sample Rd", city: "Nashua", state: "NH", postalCode: "03060" } };
  c.push(b);
  return c;
}
async function approveWithVendor(svc: ReturnType<typeof setup>["svc"], id: string) {
  const s = await svc.stage(id, "admin");
  assert.equal(s.state, "draft", `${id} stages cleanly: ${JSON.stringify(s.holds)}`);
  await svc.approve(id, s.draftHash!, "admin");
  await svc.createVendor(id, s.draftHash!, "admin");
  return s.draftHash!;
}
const RID = (n: number) => `test-request-${String(n).padStart(8, "0")}`;

test("batch: confirmed checks are queued with read-back amounts; one email to the shared inbox only", async () => {
  const mailer = fakeMailer();
  const { svc, provider } = setup({ candidates: twoStoreCandidates(), mailer, hubBaseUrl: "https://hub.example.test" });
  const h1 = await approveWithVendor(svc, "syn-1001");
  const h2 = await approveWithVendor(svc, "syn-2001");
  const b = await svc.submitBatch({ requestId: RID(1), items: [{ storeId: "syn-1001", approvedHash: h1 }, { storeId: "syn-2001", approvedHash: h2 }] }, "admin");
  assert.equal(b.state, "complete");
  assert.deepEqual(b.items.map(i => [i.storeId, i.status, i.verifiedAmount]), [["syn-1001", "queued", "1175.00"], ["syn-2001", "queued", "1175.00"]]);
  assert.equal(provider.creates.check, 2);
  assert.equal(mailer.sent.length, 1);
  const { email, key } = mailer.sent[0];
  assert.equal(key, `chipply-check-batch:${b.id}`);
  assert.deepEqual(Object.keys(email).sort(), ["subject", "text", "to"], "no cc / bcc fields");
  assert.equal(email.to, "info@mintprintworks.com"); assert.equal(CHECK_BATCH_SUMMARY_RECIPIENT, "info@mintprintworks.com");
  assert.ok(!JSON.stringify(mailer.sent).includes("tyler@"), "superseded recipient is not used");
  assert.match(email.text, new RegExp(`batch ${b.id}`));
  assert.match(email.text, /Submitted: Dec 4, 2026/);
  assert.match(email.text, /Queued in QuickBooks \(confirmed\): 2 checks, total \$2,350\.00/);
  assert.match(email.text, /Nothing has been printed, mailed or paid/);
  assert.ok(email.text.includes(`https://hub.example.test/finance/chipply-checks?batch=${b.id}`));
  assert.match(email.text, /sign-in and check-review permission required; the link alone grants no access/);
  const url = new URL(email.text.match(/https:\/\/\S+/)![0]);
  assert.deepEqual([...url.searchParams.keys()], ["batch"], "link carries only the batch id — no token");
  assert.ok(!/Synthetic|SYNTHETIC|Eagles|Falcons/.test(email.text + email.subject), "no store, organization or payee names");
  assert.equal(b.notification!.state, "sent"); assert.equal(b.notification!.providerId, "mail-1");
});

test("batch: held, failed and unconfirmed are distinct; ambiguous results are never retried", async () => {
  const mailer = fakeMailer();
  const cands = twoStoreCandidates();
  const third = { ...structuredClone(cands.at(-1)!), storeId: "syn-3001", eventId: "900301", storeName: "Synthetic Owls Store" };
  third.notes = { ...third.notes!, payeeName: "SYNTHETIC Owls Club", printOnCheckName: "SYNTHETIC Owls Club" };
  cands.push(third);
  const { svc, provider } = setup({ candidates: cands, mailer });
  const h1 = await approveWithVendor(svc, "syn-1001");
  const h2 = await approveWithVendor(svc, "syn-2001");
  const h3 = await approveWithVendor(svc, "syn-3001");
  const notApproved = (await svc.stage("syn-1006", "admin")).draftHash ?? "a".repeat(64);
  // syn-1001 → ambiguous, syn-2001 → rejected, syn-3001 → confirmed.
  let n = 0;
  const orig = provider.createCheck.bind(provider);
  provider.createCheck = async (input, rid) => { n++; provider.failNextCheck = n === 1 ? "uncertain_but_created" : n === 2 ? "rejected" : null; return orig(input, rid); };
  const b = await svc.submitBatch({ requestId: RID(2), items: [
    { storeId: "syn-1001", approvedHash: h1 }, { storeId: "syn-2001", approvedHash: h2 },
    { storeId: "syn-3001", approvedHash: h3 }, { storeId: "syn-1006", approvedHash: notApproved },
  ] }, "admin");
  assert.deepEqual(b.items.map(i => [i.storeId, i.status]), [["syn-1001", "unconfirmed"], ["syn-2001", "failed"], ["syn-3001", "queued"], ["syn-1006", "held"]]);
  assert.equal(b.items[0].checkId, null, "an ambiguous result is never called queued, even if it may exist");
  assert.equal(provider.creates.check, 3, "one attempt per approved store; no retry of the ambiguous purchase");
  const t = mailer.sent[0].email.text;
  assert.match(t, /Queued in QuickBooks \(confirmed\): 1 check, total \$1,175\.00/);
  assert.match(t, /Held \(not submitted\): 1/);
  assert.match(t, /Failed \(rejected by QuickBooks\): 1/);
  assert.match(t, /Reconciliation needed \(unconfirmed, not retried\): 1/);
  assert.match(mailer.sent[0].email.subject, /1 queued, 1 held, 2 need attention/);
  assert.ok(!/\b(paid|printed)\b(?! or)/i.test(t.replace(/Nothing has been printed, mailed or paid\./, "").replace(/not printed, not paid/g, "")), "never implies paid or printed");
  // Re-submitting the same request does nothing more.
  await svc.submitBatch({ requestId: RID(2), items: [{ storeId: "syn-1001", approvedHash: h1 }] }, "admin");
  assert.equal(provider.creates.check, 3); assert.equal(mailer.sent.length, 1);
  // A NEW batch including the unconfirmed store still does not retry it.
  const b2 = await svc.submitBatch({ requestId: RID(3), items: [{ storeId: "syn-1001", approvedHash: h1 }] }, "admin");
  assert.equal(b2.items[0].status, "unconfirmed"); assert.equal(provider.creates.check, 3);
});

test("batch: one email per batch across repeats, concurrency and unconfirmed sends", async () => {
  const mailer = fakeMailer();
  const { svc, provider } = setup({ mailer });
  const h = await approveWithVendor(svc, "syn-1001");
  const req = { requestId: RID(4), items: [{ storeId: "syn-1001", approvedHash: h }] };
  const all = await Promise.all([svc.submitBatch(req, "admin"), svc.submitBatch(req, "admin"), svc.submitBatch(req, "admin")]);
  assert.equal(new Set(all.map(b => b.id)).size, 1);
  await svc.submitBatch(req, "admin");
  assert.equal(provider.creates.check, 1); assert.equal(mailer.sent.length, 1);
  // An unconfirmed email send is recorded and never resent automatically.
  const failing = fakeMailer({ fail: true });
  const u = setup({ mailer: failing });
  const hu = await approveWithVendor(u.svc, "syn-1001");
  const bu = await u.svc.submitBatch({ requestId: RID(5), items: [{ storeId: "syn-1001", approvedHash: hu }] }, "admin");
  assert.equal(bu.notification!.state, "unconfirmed");
  await u.svc.submitBatch({ requestId: RID(5), items: [{ storeId: "syn-1001", approvedHash: hu }] }, "admin");
  assert.equal(failing.sent.length, 1);
  // Default (no mailer) is the development preview: message stored, nothing sent.
  const p = setup();
  const hp = await approveWithVendor(p.svc, "syn-1001");
  const bp = await p.svc.submitBatch({ requestId: RID(6), items: [{ storeId: "syn-1001", approvedHash: hp }] }, "admin");
  assert.equal(bp.notification!.mode, "preview"); assert.equal(bp.notification!.state, "previewed");
  assert.equal(bp.notification!.message!.to, "info@mintprintworks.com");
});

test("batch email excludes internal notes, addresses, memo, bank/account details and tokens", async () => {
  const mailer = fakeMailer();
  const { svc } = setup({ mailer });
  await svc.stage("syn-1001", "admin");
  const e = await svc.editDraft("syn-1001", { expectedRevision: 0, note: SECRET_NOTE,
    changes: { mailingAddress: { line1: "200 Example Ave", city: "Concord", state: "NH", postalCode: "03301" }, memo: "Spring store payout zq81memo" } }, "admin");
  await svc.addNote("syn-1001", { text: `Bank routing 011000015 acct 12345678 ${SECRET_NOTE}` }, "admin");
  await svc.approve("syn-1001", e.draftHash!, "admin");
  await svc.createVendor("syn-1001", e.draftHash!, "admin");
  const b = await svc.submitBatch({ requestId: RID(7), items: [{ storeId: "syn-1001", approvedHash: e.draftHash! }] }, "admin");
  assert.equal(b.items[0].status, "queued");
  const out = JSON.stringify(mailer.sent);
  for (const bad of [MARK, "200 Example Ave", "Concord", "03301", "011000015", "12345678", "Checking", "Miscellaneous", "Bearer", "token",
    "SYNTHETIC Falcons Boosters", "Spring store payout", "privateNote", "Example Way"]) {
    assert.ok(!out.includes(bad), `email must not include ${bad}`);
  }
  assert.ok(!out.includes("Synthetic Falcons Booster Store"), "no per-item store names in a shared-inbox email");
  assert.ok(!out.includes("900101"), "no event ids either");
  // Batch records (Hub-only) also never carry note text.
  assert.ok(!JSON.stringify(b).includes(MARK));
  // Link is only built from an explicit https base.
  assert.equal(batchLink("http://insecure.example", "batch-abc"), null);
  assert.equal(batchLink(null, "batch-abc"), null);
});

test("batch input validation and permissions", async () => {
  const { svc } = setup({ mailer: fakeMailer() });
  await assert.rejects(svc.submitBatch({ items: [] }, "a"), /request id/);
  await assert.rejects(svc.submitBatch({ requestId: RID(8), items: [] }, "a"), /1–50/);
  await assert.rejects(svc.submitBatch({ requestId: RID(8), items: [{ storeId: "syn-1001" }] }, "a"), /approved draft hash/);
  await assert.rejects(svc.submitBatch({ requestId: RID(8), items: [{ storeId: "syn-1001", approvedHash: "a".repeat(64) }, { storeId: "syn-1001", approvedHash: "a".repeat(64) }] }, "a"), /only once/);
  await assert.rejects(svc.getBatch("../x"), /Invalid batch/);
  assert.deepEqual(CHECK_BATCH_PERMISSION, { view: "review", submit: "approval" });
  (CHECK_REVIEW_ROLES as Set<string>).add("finance_reviewer");
  try {
    const run = (perm: "review" | "approval", staff: unknown) => {
      let status = 200, nexted = false;
      const res = { status(c: number) { status = c; return res; }, json() { return res; } };
      requireCheckPermission(perm)({ staff } as any, res as any, () => { nexted = true; });
      return nexted ? 200 : status;
    };
    assert.equal(run(CHECK_BATCH_PERMISSION.view, { role: "finance_reviewer" }), 200);
    assert.equal(run(CHECK_BATCH_PERMISSION.submit, { role: "finance_reviewer" }), 403, "reviewers cannot submit batches");
    assert.equal(run(CHECK_BATCH_PERMISSION.submit, { role: "staff" }), 403);
    assert.equal(run(CHECK_BATCH_PERMISSION.submit, { role: "admin" }), 200);
  } finally { (CHECK_REVIEW_ROLES as Set<string>).delete("finance_reviewer"); }
});

// ---------- One-click weekly approval: one confirmation, then approve → vendor → check per store ----------
function storeLike(id: string, n: number, name: string, total = "500.00") {
  const c = { ...cand("syn-1001"), storeId: id, eventId: `9009${String(n).padStart(2, "0")}`, storeName: `Synthetic ${name} Store`, organizationName: `SYNTHETIC ${name}` };
  c.report = { ...c.report!, fundraisingTotal: total, orgFees: [] };
  c.notes = { ...c.notes!, payeeName: `SYNTHETIC ${name}`, printOnCheckName: `SYNTHETIC ${name}`,
    mailingAddress: { line1: `${n} Example Ave`, line2: null, city: "Concord", state: "NH", postalCode: "03301" } };
  return c;
}
const overviewHash = async (svc: ReturnType<typeof setup>["svc"], id: string) => (await svc.overview()).candidates.find(c => c.storeId === id)!.draftHash!;

test("one-click approval: mixed batch — reuse, new vendor, changed, over limit, rejected, ambiguous; never retried", async () => {
  const mailer = fakeMailer();
  const cands = [cand("syn-1001"), storeLike("syn-2001", 1, "Eagles"), storeLike("syn-3001", 2, "Owls"), storeLike("syn-4001", 3, "Bears", "9000.00"),
    storeLike("syn-5001", 4, "Wolves"), storeLike("syn-6001", 5, "Foxes")];
  const { svc, provider, store } = setup({ candidates: cands, mailer, policy: { amountCeiling: "2500.00" } });
  // syn-2001 already has an exact vendor in QuickBooks → reused.
  const e = cands[1].notes!;
  provider.vendors.push({ id: "77", displayName: e.payeeName!, printOnCheckName: e.printOnCheckName!, billAddr: e.mailingAddress!, active: true });
  const ids = ["syn-1001", "syn-2001", "syn-3001", "syn-4001", "syn-5001", "syn-6001"];
  const ov = await svc.overview();
  const over = ov.candidates.find(c => c.storeId === "syn-4001")!;
  assert.ok(over.sourceHolds.some(h => h.code === "over_ceiling"), "over the per-check limit is a hold, so the row is never selectable");
  const items = await Promise.all(ids.map(async storeId => ({ storeId, draftHash: await overviewHash(svc, storeId) })));

  const conf = await svc.prepareBatchApproval({ items }, "admin");
  assert.match(conf.id, /^[a-f0-9]{32}$/);
  assert.equal(conf.companyName, "Sandbox Company_US_1");
  assert.equal(conf.bankAccountName, "Checking"); assert.equal(conf.expenseAccountName, "Miscellaneous");
  assert.deepEqual(conf.items.map(i => [i.storeId, i.vendor.kind]), [["syn-1001", "create"], ["syn-2001", "reuse"], ["syn-3001", "create"], ["syn-5001", "create"], ["syn-6001", "create"]]);
  assert.equal(conf.newVendorCount, 4);
  assert.deepEqual(conf.excluded.map(x => x.storeId), ["syn-4001"]);
  assert.match(conf.excluded[0].reason, /per-check limit/);
  assert.equal(conf.totalAmount, "3175.00");
  assert.equal(provider.creates.vendor + provider.creates.check, 0, "preparing the confirmation writes nothing");
  assert.equal(store.reviews.size, 0, "preparing does not even stage");

  // syn-3001 changes after review; syn-5001 is rejected; syn-6001 is ambiguous (created but unconfirmed).
  cands[2].report!.fundraisingTotal = "510.00";
  const orig = provider.createCheck.bind(provider);
  provider.createCheck = async (input, rid) => {
    if (input.privateNote?.includes(paymentMarker("syn-5001"))) provider.failNextCheck = "rejected";
    if (input.privateNote?.includes(paymentMarker("syn-6001"))) provider.failNextCheck = "uncertain_but_created";
    return orig(input, rid);
  };
  const b = await svc.executeBatchApproval({ requestId: RID(20), confirmationId: conf.id }, "admin");
  assert.equal(b.state, "complete"); assert.equal(b.kind, "approve_and_queue");
  const st = Object.fromEntries(b.items.map(i => [i.storeId, i]));
  assert.equal(st["syn-1001"].status, "queued"); assert.equal(st["syn-1001"].vendorCreated, true); assert.equal(st["syn-1001"].verifiedAmount, "1175.00");
  assert.equal(st["syn-2001"].status, "queued"); assert.equal(st["syn-2001"].vendorCreated, false); assert.equal(st["syn-2001"].vendorId, "77");
  assert.equal(st["syn-3001"].status, "held"); assert.match(st["syn-3001"].detail, /Nothing was written/);
  assert.equal(st["syn-4001"].status, "held"); assert.match(st["syn-4001"].detail, /Skipped before confirmation/);
  assert.equal(st["syn-5001"].status, "failed");
  assert.equal(st["syn-6001"].status, "unconfirmed"); assert.equal(st["syn-6001"].checkId, null);
  assert.equal(provider.creates.vendor, 3, "new vendors for 1001, 5001, 6001 only — none for the changed draft");
  assert.equal(provider.creates.check, 4, "one attempt each for 1001, 2001, 5001, 6001");
  assert.equal(store.reviews.get("syn-3001")!.state, "draft", "the changed draft was re-staged but never approved or written");
  assert.equal(store.reviews.get("syn-6001")!.state, "uncertain");
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0].email.text, /Queued in QuickBooks \(confirmed\): 2 checks, total \$1,675\.00/);
  assert.match(mailer.sent[0].email.text, /Held \(not submitted\): 2/);
  assert.ok(!/Synthetic|SYNTHETIC|Example/.test(mailer.sent[0].email.text + mailer.sent[0].email.subject));

  // A repeated request returns the same batch and writes nothing more.
  const again = await svc.executeBatchApproval({ requestId: RID(20), confirmationId: conf.id }, "admin");
  assert.equal(again.id, b.id); assert.equal(provider.creates.check, 4); assert.equal(mailer.sent.length, 1);
  // The confirmation works once.
  await assert.rejects(svc.executeBatchApproval({ requestId: RID(21), confirmationId: conf.id }, "admin"), /already used/);
  // The ambiguous store is never offered again until reconciled.
  const next = await svc.prepareBatchApproval({ items: [{ storeId: "syn-6001", draftHash: items[5].draftHash }] }, "admin");
  assert.equal(next.items.length, 0); assert.match(next.excluded[0].reason, /Reconcile/);
  assert.equal(provider.creates.check, 4);
});

test("one-click approval: confirmation expires, is bound to the admin, and stale live values stop the write", async () => {
  let t = new Date("2026-12-04T15:00:00Z");
  const { svc, provider } = setup({ now: () => t });
  const h = await overviewHash(svc, "syn-1001");
  const c1 = await svc.prepareBatchApproval({ items: [{ storeId: "syn-1001", draftHash: h }] }, "admin");
  t = new Date(t.getTime() + 11 * 60_000);
  await assert.rejects(svc.executeBatchApproval({ requestId: RID(30), confirmationId: c1.id }, "admin"), /expired/);
  const c2 = await svc.prepareBatchApproval({ items: [{ storeId: "syn-1001", draftHash: h }] }, "admin");
  await assert.rejects(svc.executeBatchApproval({ requestId: RID(31), confirmationId: c2.id }, "someone-else"), /another admin/);
  // The bank account is renamed after confirmation: approval may happen, but no vendor or check is written.
  const c3 = await svc.prepareBatchApproval({ items: [{ storeId: "syn-1001", draftHash: h }] }, "admin");
  const companyName = provider.companyName;
  provider.companyName = async () => "Another Company";
  const b = await svc.executeBatchApproval({ requestId: RID(32), confirmationId: c3.id }, "admin");
  provider.companyName = companyName;
  assert.equal(b.items[0].status, "held"); assert.match(b.items[0].detail, /changed after the batch was confirmed/);
  assert.equal(provider.creates.vendor + provider.creates.check, 0);
  // Input validation.
  await assert.rejects(svc.prepareBatchApproval({ items: [] }, "admin"), /Choose 1/);
  await assert.rejects(svc.prepareBatchApproval({ items: [{ storeId: "syn-1001" }] }, "admin"), /reviewed draft hash/);
  await assert.rejects(svc.executeBatchApproval({ requestId: RID(33) }, "admin"), /Confirm the batch/);
  // Batches switched off (the production default) refuse the approval outright.
  const off = setup({ policy: { batchesEnabled: false } });
  await assert.rejects(off.svc.prepareBatchApproval({ items: [{ storeId: "syn-1001", draftHash: h }] }, "admin"), /turned off/);
});

test("one-click approval: an already-approved draft continues from its approval; single-store approval still works", async () => {
  const { svc, provider } = setup({ candidates: twoStoreCandidates() });
  const s = await svc.stage("syn-1001", "admin");
  await svc.approve("syn-1001", s.draftHash!, "admin");
  const conf = await svc.prepareBatchApproval({ items: [{ storeId: "syn-1001", draftHash: s.draftHash! }] }, "admin");
  assert.equal(conf.items[0].vendor.kind, "create");
  const b = await svc.executeBatchApproval({ requestId: RID(40), confirmationId: conf.id }, "admin");
  assert.equal(b.items[0].status, "queued");
  // The other store still goes through the drawer, step by step.
  const h2 = await approveWithVendor(svc, "syn-2001");
  const r = await svc.createCheck("syn-2001", h2, "admin");
  assert.equal(r.state, "check_created");
  assert.equal(provider.creates.check, 2);
});

test("batch reconcile: read-only per-store reconcile of every unconfirmed item; nothing is ever re-sent", async () => {
  const mailer = fakeMailer();
  const cands = [cand("syn-1001"), storeLike("syn-2001", 1, "Eagles"), storeLike("syn-3001", 2, "Owls"), storeLike("syn-5001", 4, "Wolves")];
  const { svc, provider, store } = setup({ candidates: cands, mailer });
  const ids = cands.map(c => c.storeId);
  const items = await Promise.all(ids.map(async storeId => ({ storeId, draftHash: await overviewHash(svc, storeId) })));
  const conf = await svc.prepareBatchApproval({ items }, "admin");
  // 1001: check created, response lost. 2001: check timed out, nothing created. 3001: vendor created, response lost.
  const origCheck = provider.createCheck.bind(provider);
  provider.createCheck = async (input, rid) => {
    if (input.privateNote?.includes(paymentMarker("syn-1001"))) provider.failNextCheck = "uncertain_but_created";
    if (input.privateNote?.includes(paymentMarker("syn-2001"))) provider.failNextCheck = "uncertain";
    return origCheck(input, rid);
  };
  const origVendor = provider.createVendor.bind(provider);
  const owls = cands[2].notes!.payeeName!;
  provider.createVendor = async (input, rid) => {
    const r = await origVendor(input, rid);
    if (input.displayName === owls) throw new ProviderUncertainError("response lost (fixture)");
    return r;
  };
  const b = await svc.executeBatchApproval({ requestId: RID(50), confirmationId: conf.id }, "admin");
  const st0 = Object.fromEntries(b.items.map(i => [i.storeId, i.status]));
  assert.deepEqual(st0, { "syn-1001": "unconfirmed", "syn-2001": "unconfirmed", "syn-3001": "unconfirmed", "syn-5001": "queued" });
  const writes = () => ({ ...provider.creates });
  const before = writes();
  assert.equal(mailer.sent.length, 1);

  // Refused while running; permission is the reconcile (approval) permission.
  store.batches.get(b.id)!.state = "running";
  await assert.rejects(svc.reconcileBatch(b.id, "admin"), /still running/);
  store.batches.get(b.id)!.state = "complete";
  assert.equal(CHECK_ACTION_PERMISSION.reconcile, "approval");

  const { batch, results } = await svc.reconcileBatch(b.id, "admin");
  assert.deepEqual(writes(), before, "reconcile never sends a vendor or check request");
  assert.equal(mailer.sent.length, 1, "the summary email is never re-sent");
  const out = Object.fromEntries(results.map(r => [r.storeId, r]));
  assert.deepEqual(Object.keys(out).sort(), ["syn-1001", "syn-2001", "syn-3001"], "only unconfirmed items are reconciled");
  assert.equal(out["syn-1001"].outcome, "check_found"); assert.equal(out["syn-1001"].status, "queued");
  assert.equal(out["syn-2001"].outcome, "not_found"); assert.equal(out["syn-2001"].status, "unconfirmed");
  assert.equal(out["syn-3001"].outcome, "vendor_found"); assert.equal(out["syn-3001"].status, "held");
  const bi = Object.fromEntries(batch.items.map(i => [i.storeId, i]));
  assert.ok(bi["syn-1001"].checkId); assert.equal(bi["syn-1001"].verifiedAmount, store.reviews.get("syn-1001")!.check!.amount);
  assert.match(bi["syn-1001"].detail, /Nothing was re-sent/);
  assert.equal(bi["syn-1001"].reconciliation?.by, "admin");
  assert.match(bi["syn-3001"].detail, /check was not created and was not sent/); assert.equal(bi["syn-3001"].vendorCreated, true);
  assert.equal(store.reviews.get("syn-1001")!.state, "check_created");
  assert.equal(store.reviews.get("syn-3001")!.state, "vendor_created");
  assert.equal(store.reviews.get("syn-2001")!.state, "uncertain", "not finding the check keeps the lock");
  assert.equal(bi["syn-5001"].status, "queued"); assert.equal(bi["syn-5001"].reconciliation, undefined);
  // Persisted on the batch (history view).
  assert.equal((await svc.getBatch(b.id)).items.find(i => i.storeId === "syn-1001")!.status, "queued");

  // The missing check later shows up in QuickBooks: a second run adopts it, still without writing.
  const d = store.reviews.get("syn-2001")!.draft!;
  provider.purchases.push({ id: "999", vendorId: "x", amount: d.amount, txnDate: "2026-12-04", privateNote: `memo ${paymentMarker("syn-2001")}`,
    printStatus: "NeedToPrint", paymentType: "Check", bankAccountId: "35", remitTo: null });
  const wrongVendor = await svc.reconcileBatch(b.id,"admin");
  assert.equal(wrongVendor.results[0].status,"unconfirmed","wrong vendor cannot be adopted");
  provider.purchases.at(-1)!.vendorId = store.reviews.get("syn-2001")!.vendor!.id;
  const again = await svc.reconcileBatch(b.id, "admin");
  assert.deepEqual(again.results.map(r => [r.storeId, r.outcome]), [["syn-2001", "check_found"]]);
  assert.deepEqual(writes(), before);
  await assert.rejects(svc.reconcileBatch(b.id, "admin"), /no unconfirmed checks/);
  await assert.rejects(svc.reconcileBatch("nope", "admin"), /Invalid batch id/);
});

test("batch reconcile: a store already reconciled elsewhere, or re-approved, is reported without re-sending", async () => {
  const { svc, provider, store } = setup({ candidates: twoStoreCandidates() });
  const h = await overviewHash(svc, "syn-1001");
  const conf = await svc.prepareBatchApproval({ items: [{ storeId: "syn-1001", draftHash: h }] }, "admin");
  provider.failNextCheck = null;
  const orig = provider.createCheck.bind(provider);
  provider.createCheck = async (input, rid) => { provider.failNextCheck = "uncertain_but_created"; return orig(input, rid); };
  const b = await svc.executeBatchApproval({ requestId: RID(60), confirmationId: conf.id }, "admin");
  assert.equal(b.items[0].status, "unconfirmed");
  // Reconciled from the store drawer first.
  await svc.reconcile("syn-1001", "admin");
  const checks = provider.creates.check;
  const r = await svc.reconcileBatch(b.id, "admin");
  assert.equal(r.results[0].outcome, "check_found"); assert.equal(r.batch.items[0].status, "queued");
  assert.equal(provider.creates.check, checks);
  // A batch item whose store now carries a different approval is never attributed to this batch.
  const saved = store.batches.get(b.id)!;
  saved.items[0].status = "unconfirmed"; saved.items[0].approvedHash = "f".repeat(64);
  const other = await svc.reconcileBatch(b.id, "admin");
  assert.equal(other.results[0].outcome, "different_approval"); assert.equal(other.results[0].status, "unconfirmed");
  assert.equal(provider.creates.check, checks);
});

// ---------- possible existing vendors (admin chooses; never automatic) ----------
import { nameInitials, vendorCandidates, containsWords } from "../src/lib/finance/chipplyChecks/engine";

const FALCONS_ADDR = { line1: "100 Example Way", line2: null, city: "Concord", state: "NH", postalCode: "03301" };
function withSuggestions(p: Fake) {
  p.listActiveVendors = async () => p.vendors.filter(v => v.active).map(v => structuredClone(v));
  return p;
}

test("vendor suggestions: initials and name evidence need the same address", () => {
  assert.ok(nameInitials("Gate City Charter School for the Arts").includes("gccsa"));
  assert.ok(containsWords("643571 GCCSA Fall '26 EMB: LC - GCCSA", "GCCSA"));
  assert.ok(!containsWords("GCCSAX store", "GCCSA"));
  const draft = buildDraft(cand("syn-1001"), ACCOUNTS).draft!;
  const vendors: ProviderVendor[] = [
    { id: "1", displayName: "SFB", companyName: "Synthetic Falcons Boosters", printOnCheckName: "SFB", billAddr: FALCONS_ADDR, active: true },
    { id: "2", displayName: "SFB", companyName: null, printOnCheckName: null, billAddr: { ...FALCONS_ADDR, line1: "1 Other St" }, active: true },
    { id: "3", displayName: "Old SFB", companyName: null, printOnCheckName: null, billAddr: FALCONS_ADDR, active: false },
  ];
  const c = vendorCandidates(draft, vendors, [{ label: "Printavo invoice name", value: "900101 SFB Fall EMB" }]);
  assert.deepEqual(c.map(x => x.id), ["1"]);
  assert.ok(c[0].reasons.some(r => /Company field/.test(r)));
  assert.ok(c[0].reasons.some(r => /initials/.test(r)));
  assert.ok(c[0].reasons.some(r => /printavo invoice name/.test(r)));
});

test("possible existing vendor holds; an admin link reuses it and the check prints the vendor's name", async () => {
  const { svc, provider } = setup({ policy: { requireWriteConfirmation: true } });
  withSuggestions(provider);
  provider.vendors.push({ id: "77", displayName: "SFB", companyName: "SYNTHETIC Falcons Boosters", printOnCheckName: "SFB", billAddr: FALCONS_ADDR, active: true });
  const s = await svc.stage("syn-1001", "admin");
  assert.equal(s.state, "held");
  assert.ok(s.holds.some(h => h.code === "possible_existing_vendor"));
  assert.deepEqual(s.vendorCandidates!.map(v => v.id), ["77"]);
  await assert.rejects(svc.chooseVendor("syn-1001", { choice: "link", vendorId: "77", expectedHash: s.draftHash }, "admin"), /reason/);
  await assert.rejects(svc.chooseVendor("syn-1001", { choice: "link", vendorId: "99", reason: "Trying a wrong one", expectedHash: s.draftHash }, "admin"), /not an active vendor/);
  const linked = await svc.chooseVendor("syn-1001", { choice: "link", vendorId: "77", reason: "We pay them as SFB", expectedHash: s.draftHash }, "admin");
  assert.equal(linked.state, "draft");
  assert.deepEqual(linked.vendorPlan, { kind: "reuse", vendorId: "77", displayName: "SFB", printsAs: "SFB" });
  assert.ok(linked.notes!.some(n => n.text.includes("We pay them as SFB")));
  // Re-staging keeps the choice.
  const again = await svc.stage("syn-1001", "admin");
  assert.equal(again.state, "draft");
  await svc.approve("syn-1001", again.draftHash!, "admin");
  const { confirmation } = await svc.confirmWrite("syn-1001", "check", again.draftHash!, "admin");
  assert.equal(confirmation.summary.printOnCheckName, "SFB");
  assert.deepEqual(confirmation.summary.linkedVendor, { id: "77", displayName: "SFB", printsAs: "SFB" });
  const c = await svc.createCheck("syn-1001", again.draftHash!, "admin", confirmation.id);
  assert.equal(c.state, "check_created");
  assert.equal(provider.purchases[0].vendorId, "77");
  assert.deepEqual(provider.creates, { vendor: 0, check: 1 });
});

test("a linked vendor that changes address, or a payee edit, stops the link", async () => {
  const { svc, provider } = setup();
  withSuggestions(provider);
  provider.vendors.push({ id: "77", displayName: "SFB", companyName: null, printOnCheckName: "SFB", billAddr: FALCONS_ADDR, active: true });
  const s = await svc.stage("syn-1001", "admin");
  await svc.chooseVendor("syn-1001", { choice: "link", vendorId: "77", reason: "Same org", expectedHash: s.draftHash }, "admin");
  provider.vendors[0].billAddr = { ...FALCONS_ADDR, line1: "5 Moved Rd" };
  const moved = await svc.stage("syn-1001", "admin");
  assert.ok(moved.holds.some(h => h.code === "linked_vendor_changed"));
  provider.vendors[0].billAddr = FALCONS_ADDR;
  const back = await svc.stage("syn-1001", "admin");
  assert.equal(back.state, "draft");
  const edited = await svc.editDraft("syn-1001", { expectedRevision: 0, changes: { payeeName: "SYNTHETIC Falcons Booster Club" }, note: "Legal name" }, "admin");
  assert.ok(edited.holds.some(h => h.code === "vendor_choice_stale"));
});

test("confirming a new vendor sets suggestions aside until a new suggestion appears", async () => {
  const { svc, provider } = setup();
  withSuggestions(provider);
  provider.vendors.push({ id: "77", displayName: "SFB", companyName: null, printOnCheckName: "SFB", billAddr: FALCONS_ADDR, active: true });
  const s = await svc.stage("syn-1001", "admin");
  const r = await svc.chooseVendor("syn-1001", { choice: "create_new", reason: "SFB is a different club", expectedHash: s.draftHash }, "admin");
  assert.equal(r.state, "draft");
  assert.deepEqual(r.vendorPlan, { kind: "create" });
  provider.vendors.push({ id: "78", displayName: "Falcons", companyName: null, printOnCheckName: null, billAddr: FALCONS_ADDR, active: true });
  const later = await svc.stage("syn-1001", "admin");
  assert.ok(later.holds.some(h => h.code === "possible_existing_vendor"));
  const cleared = await svc.chooseVendor("syn-1001", { choice: "clear", expectedHash: later.draftHash }, "admin");
  assert.equal(cleared.vendorDecision, null);
});

test("choosing a vendor needs the approval permission", () => {
  assert.equal(CHECK_ACTION_PERMISSION.vendor_choice, "approval");
});

test("vendor address match tolerates QuickBooks layouts; name-only vendors are near misses", async () => {
  const { sameMailingAddress, vendorSuggestions } = await import("../src/lib/finance/chipplyChecks/engine");
  const draft = { ...buildDraft(cand("syn-1001"), ACCOUNTS).draft!, payeeName: "Gate City Charter School for the Arts",
    mailingAddress: { line1: "7 Henry Clay Dr", line2: null, city: "Merrimack", state: "NH", postalCode: "03054" } };
  const qb = (addressText: string, extra: Partial<ProviderVendor> = {}): ProviderVendor =>
    ({ id: "9", displayName: "GCCSA", companyName: "Gate City Charter School for the Arts", printOnCheckName: "GCCSA", billAddr: null, active: true, addressText, ...extra });
  assert.ok(sameMailingAddress(draft.mailingAddress, qb("Gate City Charter School for the Arts, 7 Henry Clay Drive, Merrimack, NH, 03054-1234")));
  assert.ok(sameMailingAddress(draft.mailingAddress, qb("7 Henry Clay Dr., Merrimack, New Hampshire 03054")));
  assert.ok(!sameMailingAddress(draft.mailingAddress, qb("17 Henry Clay Dr, Merrimack, NH 03054")));
  assert.ok(!sameMailingAddress(draft.mailingAddress, qb("7 Henry Clay Dr, Merrimack, NH 03055")));
  const r = vendorSuggestions(draft, [qb("7 Henry Clay Drive, Merrimack, NH 03054"), qb("PO Box 1, Nashua, NH 03060", { id: "10" })]);
  assert.deepEqual(r.candidates.map(c => c.id), ["9"]);
  assert.ok(r.candidates[0].reasons.some(x => /initials/.test(x)));
  assert.deepEqual(r.nearMisses.map(c => c.id), ["10"]);
});

test("payment-history reads page through more than 1000 QuickBooks rows instead of failing", async () => {
  const total = 2345;
  const seen: string[] = [];
  const service = {
    async accountingRequest(_m: string, path: string) {
      const q = decodeURIComponent(path.replace(/^\/query\?query=/, ""));
      seen.push(q);
      assert.ok(isAllowedAccountingRequest("GET", path));
      const start = Number(/STARTPOSITION (\d+)/.exec(q)![1]), max = Number(/MAXRESULTS (\d+)/.exec(q)![1]);
      const entity = /from (\w+)/.exec(q)![1];
      if (entity !== "Purchase") return { status: 200, body: { QueryResponse: {} } };
      const rows = [];
      for (let i = start; i < start + max && i <= total; i++) {
        rows.push({ Id: String(i), TotalAmt: 10, TxnDate: "2026-12-01", PaymentType: "Check", EntityRef: { value: i === 2300 ? "77" : "5" } });
      }
      return { status: 200, body: { QueryResponse: { Purchase: rows } } };
    },
    async verifyCompany() { return { companyName: "Test" }; },
  } as unknown as SandboxService;
  const p = createQuickBooksSandboxProvider(service);
  const pays = await p.findPaymentsToVendorSince("77", "2026-01-01");
  assert.deepEqual(pays.map(x => x.id), ["2300"]);
  assert.equal(seen.filter(q => q.includes("from Purchase")).length, 3);
});

test("earlier-payout checks look back 30 days, not to the beginning of the company file", async () => {
  const { payoutLookbackSince, markerLookbackSince, providerFindings } = await import("../src/lib/finance/chipplyChecks/engine");
  const now = new Date("2026-12-14T12:00:00Z");
  assert.equal(payoutLookbackSince(now), "2026-11-14");
  assert.equal(markerLookbackSince(now, "2026-10-01T00:00:00Z"), "2026-10-01");
  assert.equal(markerLookbackSince(now, "2026-12-10T00:00:00Z"), "2026-11-14");
  const draft = { ...buildDraft(cand("syn-1001"), ACCOUNTS).draft!, reportFinalizedAt: null };
  const sinces: string[] = [];
  const provider = {
    mode: "production", companyName: async () => "Co",
    findVendorsByDisplayName: async () => [{ id: "5", displayName: draft.payeeName, printOnCheckName: draft.printOnCheckName, billAddr: draft.mailingAddress, active: true }],
    getVendor: async () => null, createVendor: async () => { throw new Error("no"); },
    findAccountsByName: async (n: string) => [{ id: n === draft.bankAccountName ? "1" : "2", name: n, accountType: n === draft.bankAccountName ? "Bank" : "Expense", active: true }],
    findOpenBills: async () => [], findPaymentsToVendorSince: async (_v: string, s: string) => { sinces.push(s); return []; },
    findMarkedChecksSince: async () => [], createCheck: async () => { throw new Error("no"); }, getCheck: async () => null,
  } as unknown as Parameters<typeof providerFindings>[1];
  await providerFindings(draft, provider, { now });
  assert.deepEqual(sinces, ["2026-11-14"]);
});

test("check read-back accepts QuickBooks' remit-to layout (payee name on line 1) and names any real difference", async () => {
  const { checkReadbackProblems } = await import("../src/lib/finance/chipplyChecks/engine");
  const want = { amount: "316.00", vendorId: "30076", bankAccountId: "1", address: { line1: "7 Henry Clay Dr", line2: null, city: "Merrimack", state: "NH", postalCode: "03054" } };
  const chk = { id: "70472", paymentType: "Check", printStatus: "NeedToPrint", totalAmt: "316.00", vendorId: "30076", bankAccountId: "1",
    remitTo: { line1: "GCCSA PTO", line2: "7 Henry Clay Dr", city: "Merrimack", state: "NH", postalCode: "03054" },
    remitText: "GCCSA PTO, 7 Henry Clay Dr, Merrimack, NH, 03054", privateNote: null };
  assert.deepEqual(checkReadbackProblems(chk, want), []);
  const bad = checkReadbackProblems({ ...chk, totalAmt: "315.00", remitText: "GCCSA PTO, 9 Elm St, Merrimack, NH, 03054" }, want);
  assert.equal(bad.length, 2);
  assert.match(bad[0], /amount is 315\.00/);
});

test("reconcile finds a check QuickBooks dated the evening before the UTC approval date, and explains failures", async () => {
  const { svc, provider } = setup({ now: () => new Date("2026-12-05T04:19:00Z") }); // 11:19 PM Eastern on Dec 4
  const s = await svc.stage("syn-1001", "admin"); await svc.approve("syn-1001", s.draftHash!, "admin");
  await svc.createVendor("syn-1001", s.draftHash!, "admin");
  provider.failNextCheck = "uncertain_but_created"; // fake dates the check 2026-12-04
  await assert.rejects(svc.createCheck("syn-1001", s.draftHash!, "admin"));
  provider.purchases[0].amount = "1.00";
  const bad = await svc.reconcile("syn-1001", "admin");
  assert.equal(bad.state, "uncertain");
  assert.match(bad.events.at(-1)!.detail!, /amount is 1\.00, approved 1175\.00/);
  provider.purchases[0].amount = "1175.00";
  const r = await svc.reconcile("syn-1001", "admin");
  assert.equal(r.state, "check_created");
  assert.equal(provider.creates.check, 1);
});

test("vendor with matching payee but no/different address: admin can keep the draft address for this check only", async () => {
  const env = setup();
  const d = buildDraft(cand("syn-1001"), ACCOUNTS).draft!;
  env.provider.vendors.push({ id: "9", displayName: d.payeeName, printOnCheckName: d.printOnCheckName, billAddr: null as any, active: true });
  const s = await env.svc.stage("syn-1001", "admin");
  const mh = s.holds.find(h => h.code === "vendor_mismatch");
  assert.equal(mh?.vendor?.nameDiffers, false); assert.equal(mh?.vendor?.addrDiffers, true);
  await assert.rejects(env.svc.chooseVendor("syn-1001", { choice: "accept_draft_address", vendorId: "9", expectedHash: s.draftHash }, "admin"), /reason/);
  await assert.rejects(env.svc.chooseVendor("syn-1001", { choice: "accept_draft_address", vendorId: "10", reason: "wrong vendor", expectedHash: s.draftHash }, "admin"), /no vendor address difference/);
  const ok = await env.svc.chooseVendor("syn-1001", { choice: "accept_draft_address", vendorId: "9", reason: "Payee matches; use Chipply address", expectedHash: s.draftHash }, "admin");
  assert.equal(ok.state, "draft", JSON.stringify(ok.holds)); assert.deepEqual(ok.holds, []);
  assert.deepEqual(ok.vendorPlan, { kind: "reuse", vendorId: "9", displayName: d.payeeName });
  await env.svc.approve("syn-1001", ok.draftHash!, "admin");
  const done = await env.svc.createCheck("syn-1001", ok.draftHash!, "admin");
  assert.equal(done.state, "check_created"); assert.equal(env.provider.creates.vendor, 0, "the vendor profile is not changed or created");

  // The acceptance goes stale if the vendor's address in QuickBooks changes afterwards.
  const env2 = setup();
  env2.provider.vendors.push({ id: "9", displayName: d.payeeName, printOnCheckName: d.printOnCheckName, billAddr: null as any, active: true });
  const s2 = await env2.svc.stage("syn-1001", "admin");
  await env2.svc.chooseVendor("syn-1001", { choice: "accept_draft_address", vendorId: "9", reason: "okay fine", expectedHash: s2.draftHash }, "admin");
  env2.provider.vendors[0].billAddr = { line1: "1 Other St", line2: null, city: "Nashua", state: "NH", postalCode: "03060" };
  const re = await env2.svc.stage("syn-1001", "admin");
  assert.ok(re.holds.some(h => h.code === "vendor_choice_stale")); assert.ok(re.holds.some(h => h.code === "vendor_mismatch"));

  // Not offered when the printed name also differs.
  const env3 = setup();
  env3.provider.vendors.push({ id: "9", displayName: d.payeeName, printOnCheckName: "Someone Else", billAddr: null as any, active: true });
  const s3 = await env3.svc.stage("syn-1001", "admin");
  await assert.rejects(env3.svc.chooseVendor("syn-1001", { choice: "accept_draft_address", vendorId: "9", reason: "try", expectedHash: s3.draftHash }, "admin"), /printed name differs/);
});

test("a source that changes to exactly the edited value confirms the edit (no hold), but approval still resets", async () => {
  const { svc, candidates } = setup();
  await svc.stage("syn-1001", "admin");
  const e = await svc.editDraft("syn-1001", { expectedRevision: 0, note: "parsed wrong", changes: { mailingAddress: NEW_ADDR } }, "admin");
  await svc.approve("syn-1001", e.draftHash!, "admin");
  candidates.find(c => c.storeId === "syn-1001")!.notes!.mailingAddress = structuredClone(NEW_ADDR) as any;
  const r = await svc.stage("syn-1001", "admin");
  assert.ok(!r.holds.some(h => h.code === "override_source_changed"), JSON.stringify(r.holds));
  assert.equal(r.state, "draft"); assert.equal(r.approvedHash, null);
});

// ---------- payee lookup from QuickBooks check history ----------
import { rankPayeeSuggestions } from "../src/lib/finance/chipplyChecks/engine";
const LAX_ADDR = { line1: "5 Example Rd", line2: null, city: "Bedford", state: "NH", postalCode: "03110" };
function withCheckHistory(p: Fake) {
  withSuggestions(p);
  p.findCheckPayeesSince = async (since) => {
    const m = new Map<string, any>();
    for (const x of p.purchases.filter(x => x.paymentType === "Check" && x.txnDate >= since)) {
      const e = m.get(x.vendorId) ?? { vendorId: x.vendorId, checks: [] };
      e.checks.push({ id: x.id, date: x.txnDate, amount: x.amount, hubCheck: false }); m.set(x.vendorId, e);
    }
    return [...m.values()];
  };
  p.vendors.push(
    { id: "501", displayName: "Synthetic Lacrosse Boosters", companyName: null, printOnCheckName: "SYNTHETIC Lacrosse Boosters Inc", billAddr: LAX_ADDR, active: true },
    { id: "502", displayName: "Bedford Hockey Club", companyName: null, printOnCheckName: null, billAddr: LAX_ADDR, active: true },
    { id: "503", displayName: "Synthetic Lacrosse (no address)", companyName: null, printOnCheckName: null, billAddr: null, active: true },
    { id: "504", displayName: "Synthetic Lacrosse Old", companyName: null, printOnCheckName: null, billAddr: LAX_ADDR, active: false },
  );
  const chk = (id: string, vendorId: string, txnDate: string) => p.purchases.push({ id, vendorId, amount: "300.00", txnDate, privateNote: null,
    printStatus: "Printed", paymentType: "Check", bankAccountId: "35", remitTo: null });
  chk("9001", "501", "2025-05-01"); chk("9002", "501", "2026-03-01"); chk("9003", "502", "2026-01-01");
  chk("9004", "503", "2026-01-01"); chk("9005", "504", "2026-01-01"); chk("9006", "501", "2022-01-01");
  return p;
}

test("payee ranking: shared distinctive words only, active vendors, newest checks first", () => {
  const p = withCheckHistory(fakeProvider());
  const c = cand("syn-1005");
  const payees = [{ vendorId: "501", checks: [{ id: "1", date: "2025-05-01", amount: "1.00", hubCheck: false }, { id: "2", date: "2026-03-01", amount: "2.00", hubCheck: false }] },
    { vendorId: "502", checks: [{ id: "3", date: "2026-01-01", amount: "1.00", hubCheck: false }] },
    { vendorId: "504", checks: [{ id: "4", date: "2026-01-01", amount: "1.00", hubCheck: false }] }];
  const s = rankPayeeSuggestions(c, payees, p.vendors);
  // "Club" alone is too common to suggest Bedford Hockey Club; the inactive vendor is never suggested.
  assert.deepEqual(s.map(x => x.vendorId), ["501"]);
  assert.equal(s[0].recentChecks[0].id, "2");
  assert.ok(s[0].reasons.some(r => /Shares "synthetic" with the chipply organization/.test(r)));
  assert.equal(s[0].addressComplete, true);
});

test("payee lookup: admin picks a past check payee; draft reuses that vendor and never creates one", async () => {
  const { svc, provider } = setup();
  withCheckHistory(provider);
  const s = await svc.stage("syn-1005", "admin");
  assert.equal(s.draft, null);
  assert.ok(s.holds.some(h => h.code === "missing_notes_no_verified_prior_check"));
  const looked = await svc.lookupPayees("syn-1005", "admin");
  assert.deepEqual(looked.payeeLookup!.suggestions.map(x => x.vendorId), ["501", "503"]);
  assert.equal(looked.payeeLookup!.since, "2023-12-04");
  assert.equal(provider.creates.vendor + provider.creates.check, 0);
  await assert.rejects(svc.choosePayee("syn-1005", { choice: "pick", vendorId: "501" }, "admin"), /reason/);
  await assert.rejects(svc.choosePayee("syn-1005", { choice: "pick", vendorId: "502", reason: "not suggested" }, "admin"), /no longer a suggested payee/);
  await assert.rejects(svc.choosePayee("syn-1005", { choice: "pick", vendorId: "503", reason: "no address" }, "admin"), /no complete mailing address/);
  const picked = await svc.choosePayee("syn-1005", { choice: "pick", vendorId: "501", reason: "Same club, paid last spring" }, "admin");
  assert.equal(picked.draft!.payeeSource, "qb_check_history");
  assert.equal(picked.draft!.payeeName, "Synthetic Lacrosse Boosters");
  assert.equal(picked.draft!.printOnCheckName, "SYNTHETIC Lacrosse Boosters Inc");
  assert.equal(picked.vendorPlan.kind, "reuse");
  assert.equal(picked.payeePick!.lastCheck!.id, "9002");
  assert.ok(picked.notes!.some(n => /Payee picked from QuickBooks check history: Same club/.test(n.text)));
  // The pick survives re-staging, and approval of the picked draft works as usual.
  const again = await svc.stage("syn-1005", "admin");
  assert.equal(again.draftHash, picked.draftHash);
  assert.equal(again.state, "draft");
  await svc.approve("syn-1005", again.draftHash!, "admin");
  assert.equal(provider.creates.vendor, 0);
});

test("payee lookup: refused when Chipply names the payee; later Chipply payee that differs holds the pick", async () => {
  const { svc, provider, candidates } = setup();
  withCheckHistory(provider);
  await svc.stage("syn-1001", "admin");
  await assert.rejects(svc.lookupPayees("syn-1001", "admin"), /already names this payee/);
  await svc.stage("syn-1005", "admin");
  await svc.lookupPayees("syn-1005", "admin");
  await svc.choosePayee("syn-1005", { choice: "pick", vendorId: "501", reason: "Same club" }, "admin");
  const c = candidates.find(x => x.storeId === "syn-1005")!;
  c.notes = { payeeName: "Someone Else", printOnCheckName: null, mailingAddress: LAX_ADDR, sourceUrl: null };
  const r = await svc.stage("syn-1005", "admin");
  assert.equal(r.draft!.payeeSource, "chipply_notes");
  assert.ok(r.holds.some(h => h.code === "payee_pick_superseded"));
  // Clearing the pick removes the hold; Chipply's payee stands.
  const cleared = await svc.choosePayee("syn-1005", { choice: "clear" }, "admin");
  assert.equal(cleared.payeePick, null);
  assert.ok(!cleared.holds.some(h => h.code === "payee_pick_superseded"));
});

test("payee lookup: a picked vendor that is renamed or deactivated holds the draft", async () => {
  const { svc, provider } = setup();
  withCheckHistory(provider);
  await svc.stage("syn-1005", "admin");
  await svc.lookupPayees("syn-1005", "admin");
  await svc.choosePayee("syn-1005", { choice: "pick", vendorId: "501", reason: "Same club" }, "admin");
  provider.vendors.find(v => v.id === "501")!.active = false;
  const r = await svc.stage("syn-1005", "admin");
  assert.ok(r.holds.some(h => h.code === "payee_pick_vendor_changed"));
  assert.equal(r.vendorPlan.kind, "unavailable");
});

test("payee lookup and choice need approval permission", () => {
  assert.equal(CHECK_ACTION_PERMISSION.payee_lookup, "approval");
  assert.equal(CHECK_ACTION_PERMISSION.payee_choice, "approval");
});

import { composeRegister, recordExternal, windowDates } from '../src/lib/finance/chipplyChecks/register';
import { readFundraising } from '../src/lib/finance/chipplyChecks/registerReads';
const expense=(value:string,Amount:number)=>({Amount,AccountBasedExpenseLineDetail:{AccountRef:{value}}});
const sampleCheck={Id:'78',TxnDate:'2026-09-10',EntityRef:{name:'School PTO'},PaymentType:'Check',TotalAmt:80,Line:[expense('5',12.15),expense('5',27.85),expense('4',40)]};
const sampleRegister=async()=>({...await readFundraising(async t=>t==='Purchase'?[sampleCheck,{...sampleCheck,Id:'79',PaymentType:'Cash'},{...sampleCheck,Id:'80',Line:[expense('4',80)]}]:[], '5','2026-06-01','2026-12-01'),since:'2026-06-01',refreshedAt:'2026-12-01T00:00:00Z'});
test('register only counts matching allocations and uses Eastern calendar months',async()=>{
 const {rows}=await sampleRegister();assert.equal(rows.length,1);assert.equal(rows[0].amount,'40.00');assert.equal(rows[0].total,'80.00');
 assert.deepEqual(windowDates(new Date('2026-09-01T01:00:00Z')),{since:'2026-02-28',until:'2026-08-31'});
});
test('bill checks verify the underlying bill and flag partial split payments',async()=>{
 const pay={Id:'22',TxnDate:'2026-09-10',PayType:'Check',TotalAmt:80,Line:[{Amount:80,LinkedTxn:[{TxnType:'Bill',TxnId:'78'}]}]};
 const {rows}=await readFundraising(async t=>t==='Bill'?[sampleCheck]:t==='BillPayment'?[pay,{...pay,Id:'23',TotalAmt:50,Line:[{...pay.Line[0],Amount:50}]}]:[],'5','2026-06-01','2026-12-01');
 assert.equal(rows[0].key,'bill:22');assert.equal(rows[0].amount,'40.00');assert.ok(rows[1].warning);assert.equal(rows[1].amount,'');
});
test('reconciliation locks paid stores, does not write, and separates original date from confirmation',async()=>{
 const {store,svc,provider}=setup(); const snap=await sampleRegister();const [row]=snap.rows;
 const input={...composeRegister(snap,[],'company','5')[0],storeId:'syn-1001',eventId:'22222',reason:'Verified receipt'};
 const save=(id:string)=>recordExternal(store,row,{...input,storeId:id},'company','5','Fall','admin');
 await assert.rejects(recordExternal(store,{...row,revision:'changed'},input,'company','5','Fall','admin'),/changed/);
 await assert.rejects(recordExternal(store,{...row,warning:'void'},input,'company','5','Fall','admin'),/incomplete/);
 await save(input.storeId); await assert.rejects(save('syn-1002'),/already linked/);await assert.rejects(save(input.storeId),/already has/);
 await assert.rejects(svc.stage(input.storeId,'admin'),/paid outside/);
 const entries=composeRegister(snap,await store.listReviews(),'company','5');assert.equal(entries.length,1);assert.equal(entries[0].date,'2026-09-10');assert.equal(entries[0].writtenAt,'');assert.ok(entries[0].linkedAt);assert.equal(entries[0].reason,input.reason);
 assert.equal((await svc.cycleCandidates()).find(c=>c.storeId===input.storeId)?.checkId,'78');assert.equal(provider.purchases.length,0);
});
test('register rejects unresolved activity and unverified changes',async()=>{
 const {store,svc}=setup();const snap=await sampleRegister();const input={...composeRegister(snap,[],'company','5')[0],storeId:'syn-1001',eventId:'22222',reason:'Verified receipt'};
 const r=await svc.stage(input.storeId,'admin');r.state='uncertain';await store.saveReview(r);
 await assert.rejects(recordExternal(store,snap.rows[0],input,'company','5','Fall','admin'),/unresolved/);
});

test('confirmed batch checks populate the register without another import',async()=>{
 const {svc,store}=setup({candidates:twoStoreCandidates()});
 const items=[];
 for(const storeId of ['syn-1001','syn-2001'])items.push({storeId,approvedHash:await approveWithVendor(svc,storeId)});
 await svc.submitBatch({requestId:RID(443),items},'admin');
 const snapshot={rows:[],since:'',refreshedAt:'',unresolved:0};
 const entries=composeRegister(snapshot,await store.listReviews(),'company','60');
 assert.equal(entries.length,2);assert.ok(entries.every(e=>e.source==='Hub'&&e.amount==='1175.00'&&e.writtenAt&&!e.linkedAt));
});
test('a reconciled store cannot generate a batch check with a stale draft',async()=>{
 const {store,svc,provider}=setup();const snap=await sampleRegister();const input={...composeRegister(snap,[],'company','5')[0],storeId:'syn-1001',eventId:'22222',reason:'Verified receipt'};
 const draft=await svc.stage(input.storeId,'admin');
 await recordExternal(store,snap.rows[0],input,'company','5','Fall','admin');
 await assert.rejects(svc.approve(input.storeId,draft.draftHash!,'admin'),/paid outside/);
 const result=await svc.submitBatch({requestId:RID(445),items:[{storeId:input.storeId,approvedHash:draft.draftHash!}]},'admin');
 assert.equal(result.items[0].status,'held');assert.equal(provider.creates.check,0);
});
