/**
 * Quote intake → Printavo handoff, MOCK writer only. No database, no network,
 * no Printavo. The quoteCreate text is built by the real builder from
 * @workspace/printavo so the mock sees the exact request shape.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { quoteCreateMutation } from "@workspace/printavo";
import type { AiQuoteDraftData } from "@workspace/db";
import {
  LIVE_CONFIRMATION_PHRASE, LIVE_PILOT_FLAG, LIVE_PILOT_FLAG_VALUE, PILOT, WriterRejectedError,
  assertQuoteCreateOnly, checkReadiness, defaultProductionDueAt, describeRequestChange, createMockQuoteWriter, digest, liveGateBlockers, reconcileLivePilot, reviewPilot, runHandoff, runLiveHandoff,
  type CheckItem, type DraftView, type HandoffDeps, type HandoffLedger, type HandoffRow, type LiveQuoteWriter, type PilotCandidate,
  type PilotReader, type PilotReview, type QuoteWriter, type SafeStateEvidence,
} from "../src/lib/quoteIntake/printavoHandoff";
import { IntakeError, type IntakeRecord } from "../src/lib/quoteIntake/types";

const INTAKE_ID = "11111111-1111-4111-8111-111111111111";
const DRAFT_ID = "22222222-2222-4222-8222-222222222222";

/** The Soccer Palooza request exactly as spoken, for the correctly spelled customer. */
function soccerPalooza(overrides: Partial<IntakeRecord> = {}): IntakeRecord {
  return {
    id: INTAKE_ID, reference: "QI-TEST01", sourceKind: "voice", sourceRef: "voice-test", threadRef: null,
    synthetic: false, status: "handed_off", shortJobName: "Soccer Palooza",
    request: {
      customer: { name: "Beercelona", customerId: null },
      contact: { name: "Tyler Gauthier", email: null },
      garments: [{ style: "ST350", description: "Sport-Tek ST350 shirt", color: "Maroon", totalQuantity: 100,
        sizes: [{ size: "S", quantity: 12 }, { size: "M", quantity: 12 }, { size: "L", quantity: 76 }] }],
      decorations: [
        { location: "Front", method: "Screen print", colorCount: 2, details: null },
        { location: "Back", method: "Screen print", colorCount: 1, details: null },
      ],
      dueDate: "2026-12-11",
      reorder: { isReorder: false, priorJobRef: null, sameAsBefore: null, changes: [] },
      referenceNotes: [],
    },
    missing: [], reorder: null, approval: null, clarificationPreview: null,
    draftId: DRAFT_ID, draftRevision: 3, revision: 2, submittedBy: "ai:test",
    createdAt: "2026-12-07T15:00:00Z", updatedAt: "2026-12-07T15:00:00Z",
    ...overrides,
  };
}

function reviewedDraft(): AiQuoteDraftData {
  return {
    customerQuery: "Beercelona", contactQuery: "Tyler Gauthier", customerCandidates: [],
    selectedCustomer: { customerId: "cust-test", companyName: "Beercelona", contactId: "contact-test", contactName: "Tyler Gauthier", contactEmail: null, matchType: "exact" } as AiQuoteDraftData["selectedCustomer"],
    nickname: "Soccer Palooza", dueDate: "2026-12-11", markup: 1.75, customerNote: "", productionNote: "",
    garments: [{ id: "g1", brand: "Sport-Tek", style: "ST350", description: "Sport-Tek ST350 shirt", color: "Maroon",
      sizes: [{ size: "S", quantity: 12 }, { size: "M", quantity: 12 }, { size: "L", quantity: 76 }], productOptions: [],
      selectedProduct: { vendor: "sanmar", styleName: "ST350", brand: "Sport-Tek", title: "PosiCharge Competitor Tee", color: "Maroon", garmentCost: 3.1, image: null } as never }],
    decorations: [
      { id: "d1", location: "Front", method: "Screen print", colorCount: 2, details: null, matrixId: "m", matrixColumnIndex: 1 },
      { id: "d2", location: "Back", method: "Screen print", colorCount: 1, details: null, matrixId: "m", matrixColumnIndex: 0 },
    ],
    pricing: [{ garmentId: "g1", quantity: 100, garmentCost: 3.1, garmentMarkup: 5.43, decorationCost: 4, unitPrice: 9.43, total: 943 }],
    uncertainties: [], warnings: [],
  };
}

const PRODUCTION_DUE = "2026-12-10T12:00:00-05:00";

const exactMutation = (dueAt = PRODUCTION_DUE, price = 9.43, contactId = "contact-test") => quoteCreateMutation({
  contactId, customerDueAt: "2026-12-11", dueAt, nickname: "Soccer Palooza",
  productionNote: "Front — Screen print — 2 color\nBack — Screen print — 1 color",
  lineItemGroups: [{ position: 1,
    lineItems: [{ position: 1, itemNumber: "ST350", productId: "prod-test", description: "PosiCharge Competitor Tee", color: "Maroon", price, markupPercentage: 175,
      productStatus: null, sizes: [{ size: "size_s", count: 12 }, { size: "size_m", count: 12 }, { size: "size_l", count: 76 }] } as never],
    imprints: [{ details: "Front — Screen print — 2 color", pricingMatrixColumnId: "col-2" }, { details: "Back — Screen print — 1 color", pricingMatrixColumnId: "col-1" }] }],
});

const CLAIM_AT = "2026-12-07T16:00:00.000Z";

function memLedger() {
  const rows = new Map<string, HandoffRow>();
  const events: Array<{ intakeId: string; kind: string; detail: Record<string, unknown> }> = [];
  let seq = 0;
  const ledger: HandoffLedger = {
    async get(intakeId, mode) { return [...rows.values()].find((r) => r.intakeId === intakeId && r.mode === mode) ?? null; },
    async getLive() { return [...rows.values()].find((r) => r.mode === "live") ?? null; },
    async claim(input) {
      const existing = input.mode === "live" ? await ledger.getLive() : await ledger.get(input.intakeId, input.mode);
      if (existing) return { claimed: false, existing };
      const row: HandoffRow = { ...input, id: `h${++seq}`, status: "claimed", resultQuoteId: null, resultVisualId: null, error: null, createdAt: CLAIM_AT, updatedAt: CLAIM_AT };
      rows.set(row.id, row);
      return { claimed: true, row };
    },
    async complete(id, result) { const r = rows.get(id)!; Object.assign(r, { status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId }); return r; },
    async markUnknown(id, error) { Object.assign(rows.get(id)!, { status: "unknown", error }); },
    async resolveUnknown(id, result) { const r = rows.get(id)!; assert.equal(r.status, "unknown"); Object.assign(r, { status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId }); return r; },
    async latestReview(intakeId) {
      const e = [...events].reverse().find((x) => x.intakeId === intakeId && x.kind === "pilot_reviewed");
      return e ? (e.detail as unknown as PilotReview) : null;
    },
    async release(id) { rows.delete(id); },
    async addEvent(intakeId, kind, _a, detail) { events.push({ intakeId, kind, detail }); },
  };
  return { ledger, rows, events };
}

interface DepsOpts {
  record?: IntakeRecord; draft?: DraftView | null; customer?: CheckItem; prepareError?: Error; enabled?: boolean;
  productionDueAt?: string | null; evidence?: SafeStateEvidence | null; env?: NodeJS.ProcessEnv;
  /** Mutable price so a test can change pricing between review and submit. */
  price?: { value: number };
  now?: string;
}

function deps(opts: DepsOpts = {}) {
  const mem = memLedger();
  const calls = { prepare: 0, customer: 0, load: 0 };
  const evidence = opts.evidence ?? null;
  const d: HandoffDeps = {
    enabled: () => opts.enabled ?? true,
    async loadIntake(id) {
      calls.load++;
      if (id !== INTAKE_ID) return null;
      return { record: opts.record ?? soccerPalooza(), draft: opts.draft === undefined ? { id: DRAFT_ID, status: "draft", revision: 3, draft: reviewedDraft() } : opts.draft };
    },
    async verifyCustomerContact() { calls.customer++; return opts.customer ?? { code: "customer_contact", ok: true, message: "verified" }; },
    async prepare(_id, _rev, productionDueAt) {
      calls.prepare++;
      if (opts.prepareError) throw opts.prepareError;
      const fresh = opts.draft?.draft ?? reviewedDraft();
      const price = opts.price?.value ?? 9.43;
      fresh.pricing = fresh.pricing.map((p) => ({ ...p, unitPrice: price, total: Math.round(price * p.quantity * 100) / 100 }));
      return { freshDraft: fresh, mutation: productionDueAt ? exactMutation(productionDueAt, price, fresh.selectedCustomer?.contactId ?? "contact-test") : null };
    },
    async productionDueAt(record) {
      const reviewed = await mem.ledger.latestReview(record.id);
      return reviewed?.productionDueAt ?? (opts.productionDueAt === undefined ? PRODUCTION_DUE : opts.productionDueAt);
    },
    safeStateEvidence: () => evidence,
    liveGateBlockers: () => liveGateBlockers(opts.env ?? {}, opts.enabled ?? true, evidence),
    now: () => Date.parse(opts.now ?? "2026-12-07T15:00:00Z"),
    ledger: mem.ledger,
  };
  return { d, mem, calls };
}

const confirm = { confirmation: "CONFIRM QUOTE", expectedRevision: 3, actor: "tyler@test" };
const failing = (checks: CheckItem[]) => checks.filter((c) => !c.ok).map((c) => c.code);

test("Soccer Palooza for Beercelona reaches the mock writer once with the exact request, and live stays blocked", async () => {
  const { d, mem } = deps();
  const { readiness } = await checkReadiness(d, INTAKE_ID);
  assert.equal(readiness.eligibleForMock, true);
  assert.equal(readiness.eligibleForLive, false);
  // A voice intake is not the pinned pilot, and live writes are off by default.
  assert.deepEqual(failing(readiness.checks), ["safe_initial_state", "pilot_target", "pilot_review", "live_gate"]);

  const writer = createMockQuoteWriter("succeed");
  const first = await runHandoff(d, writer, INTAKE_ID, confirm);
  assert.equal(first.outcome, "mock_created");
  assert.equal(writer.calls.length, 1);
  const sent = writer.calls[0]!;
  assert.match(sent, /quoteCreate\(input:/);
  assert.match(sent, /nickname: "Soccer Palooza"/);
  assert.match(sent, /customerDueAt: "2026-12-11"/);
  assert.match(sent, /itemNumber: "ST350"/);
  assert.match(sent, /color: "Maroon"/);
  assert.match(sent, /size: size_s, count: 12.*size: size_m, count: 12.*size: size_l, count: 76/);
  assert.match(sent, /Front — Screen print — 2 color/);
  assert.match(sent, /Back — Screen print — 1 color/);
  assert.doesNotMatch(sent, /\bstatus\s*[:{(]|statusUpdate|statusId|send|invoice/i);
  // Goods status unset on every line (stays out of Hub Purchasing); reviewed production due time.
  assert.match(sent, /productStatus: null/);
  assert.doesNotMatch(sent, /need_ordering/);
  assert.match(sent, /dueAt: "2026-12-10T12:00:00-05:00"/);
  assert.equal(mem.events[0]!.kind, "printavo_mock_created");

  // Replays and double clicks never write twice.
  const again = await runHandoff(d, writer, INTAKE_ID, confirm);
  assert.equal(again.outcome, "duplicate");
  assert.equal(writer.calls.length, 1);
  assert.equal(mem.rows.size, 1);
});

test("the mock path refuses a live writer before anything is read or written", async () => {
  const { d, calls } = deps();
  const live: QuoteWriter = { mode: "live", async createQuote() { throw new Error("must not be called"); } };
  await assert.rejects(runHandoff(d, live, INTAKE_ID, confirm), /only accepts the mock writer/);
  assert.equal(calls.prepare, 0);
});

test("with no customer due date there is no default production time: reported exactly, pricing still shown", async () => {
  const draft = reviewedDraft();
  draft.dueDate = null as never;
  const rec = soccerPalooza();
  rec.request = { ...rec.request, dueDate: null };
  const { d } = deps({ productionDueAt: null, record: rec, draft: { id: DRAFT_ID, status: "draft", revision: 3, draft } });
  const { readiness } = await checkReadiness(d, INTAKE_ID);
  const prod = readiness.checks.find((c) => c.code === "production_date")!;
  assert.equal(prod.ok, false);
  assert.match(prod.message, /Missing: production due date and time\. The draft has no customer due date/);
  assert.equal(readiness.defaultProductionDueAt, null);
  assert.equal(readiness.preview, null);
  assert.equal(readiness.pricing?.[0]?.total, 943);
  assert.equal(readiness.eligibleForMock, false);
  const writer = createMockQuoteWriter();
  await assert.rejects(runHandoff(d, writer, INTAKE_ID, confirm), /production due date/);
  assert.equal(writer.calls.length, 0);
});

test("the confirmation phrase and reviewed revision are required", async () => {
  const { d } = deps();
  const writer = createMockQuoteWriter();
  await assert.rejects(runHandoff(d, writer, INTAKE_ID, { ...confirm, confirmation: "confirm" }), /CONFIRM QUOTE/);
  await assert.rejects(runHandoff(d, writer, INTAKE_ID, { ...confirm, expectedRevision: 2 }), /changed after you reviewed/);
  assert.equal(writer.calls.length, 0);
});

test("synthetic QI-09C907-style intakes never reach pricing, Printavo reads or the writer", async () => {
  const { d, calls } = deps({ record: soccerPalooza({ synthetic: true, reference: "QI-09C907" }) });
  const { readiness } = await checkReadiness(d, INTAKE_ID);
  assert.equal(readiness.eligibleForMock, false);
  assert.ok(failing(readiness.checks).includes("intake_real"));
  assert.equal(calls.customer, 0);
  assert.equal(calls.prepare, 0);
  const writer = createMockQuoteWriter();
  await assert.rejects(runHandoff(d, writer, INTAKE_ID, confirm), /synthetic test data/);
  assert.equal(writer.calls.length, 0);
});

test("production (published) environments refuse", async () => {
  const { d } = deps({ enabled: false });
  const writer = createMockQuoteWriter();
  await assert.rejects(runHandoff(d, writer, INTAKE_ID, confirm), /development-only/);
  assert.equal(writer.calls.length, 0);
});

test("a customer/contact that is missing or not unique blocks the write", async () => {
  const { d, calls } = deps({ customer: { code: "customer_contact", ok: false, message: '2 contacts named "Tyler Gauthier" exist on this customer; the contact is not unique.' } });
  const { readiness } = await checkReadiness(d, INTAKE_ID);
  assert.ok(failing(readiness.checks).includes("customer_contact"));
  assert.equal(calls.prepare, 0);
  await assert.rejects(runHandoff(d, createMockQuoteWriter(), INTAKE_ID, confirm), /not unique/);
});

test("missing verified product or pricing (existing Hub rules) blocks the write", async () => {
  const { d } = deps({ prepareError: new Error("ST350 does not have a verified product selection.") });
  const { readiness } = await checkReadiness(d, INTAKE_ID);
  assert.ok(failing(readiness.checks).includes("product_pricing"));
  const writer = createMockQuoteWriter();
  await assert.rejects(runHandoff(d, writer, INTAKE_ID, confirm), /verified product selection/);
  assert.equal(writer.calls.length, 0);
});

test("a draft that drifted from the spoken request blocks the write", async () => {
  const drifted = reviewedDraft();
  drifted.garments[0]!.sizes = [{ size: "S", quantity: 12 }, { size: "M", quantity: 12 }, { size: "L", quantity: 75 }];
  drifted.dueDate = "2026-12-12";
  drifted.decorations[1]!.colorCount = 2;
  const { d } = deps({ draft: { id: DRAFT_ID, status: "draft", revision: 3, draft: drifted } });
  const { readiness } = await checkReadiness(d, INTAKE_ID);
  const msg = readiness.checks.find((c) => c.code === "request_preserved")!;
  assert.equal(msg.ok, false);
  assert.match(msg.message, /L:75/);
  assert.match(msg.message, /2026-12-12/);
  assert.match(msg.message, /Back\/Screen print\/2/);
});

test("open questions or a draft already sent through AI Quote Drafts block the write", async () => {
  const open = deps({ record: soccerPalooza({ status: "needs_info", missing: [{ code: "size_breakdown", message: "sizes" }] }) });
  assert.ok(failing((await checkReadiness(open.d, INTAKE_ID)).readiness.checks).includes("intake_complete"));
  const used = deps({ draft: { id: DRAFT_ID, status: "created", revision: 3, draft: reviewedDraft() } });
  assert.ok(failing((await checkReadiness(used.d, INTAKE_ID)).readiness.checks).includes("draft_open"));
});

test("a definitive rejection releases the claim; an uncertain result stays locked", async () => {
  const rejected = deps();
  await assert.rejects(runHandoff(rejected.d, createMockQuoteWriter("reject"), INTAKE_ID, confirm), /nothing was created/);
  assert.equal(rejected.mem.rows.size, 0);
  const ok = await runHandoff(rejected.d, createMockQuoteWriter("succeed"), INTAKE_ID, confirm);
  assert.equal(ok.outcome, "mock_created");

  const uncertain = deps();
  await assert.rejects(runHandoff(uncertain.d, createMockQuoteWriter("uncertain"), INTAKE_ID, confirm), /uncertain result/);
  assert.equal([...uncertain.mem.rows.values()][0]!.status, "unknown");
  const writer = createMockQuoteWriter("succeed");
  await assert.rejects(runHandoff(uncertain.d, writer, INTAKE_ID, confirm), /stays locked/);
  assert.equal(writer.calls.length, 0);
});

test("the writer refuses anything other than a single quoteCreate with unset goods status and no status", () => {
  assert.doesNotThrow(() => assertQuoteCreateOnly(exactMutation()));
  assert.throws(() => assertQuoteCreateOnly(exactMutation().replace("productStatus: null", "productStatus: need_ordering")), /goods status must be unset/);
  assert.throws(() => assertQuoteCreateOnly(exactMutation().replace("nickname:", 'status: { id: "1" }, nickname:')), /must not set a status/);
  assert.throws(() => assertQuoteCreateOnly(`mutation { statusUpdate(parentId: "1", statusId: "2") { id } }`));
  assert.throws(() => assertQuoteCreateOnly(`${exactMutation().replace(/\}\s*$/, "")} statusUpdate(parentId: "1", statusId: "2") { id } }`));
});

test("unknown intake is not found", async () => {
  const { d } = deps();
  await assert.rejects(checkReadiness(d, "33333333-3333-4333-8333-333333333333"), (e: unknown) => e instanceof IntakeError && e.code === "not_found");
});

// ---------------------------------------------------------------------------
// The one live pilot (mock Printavo writer/reader only).
// ---------------------------------------------------------------------------

const EVIDENCE: SafeStateEvidence = {
  verifiedAt: "2026-12-08", verifiedBy: "test", startingStatusId: "23946", startingStatusName: "Quote",
  noAutomationsOnStartingStatus: true, notListedInCustomerPortal: true, noProductionRouting: true, notes: "test fixture",
};
const OPEN_ENV = { [LIVE_PILOT_FLAG]: LIVE_PILOT_FLAG_VALUE };

function pilotRecord(overrides: Partial<IntakeRecord> = {}) {
  return soccerPalooza({ sourceKind: "hub_pilot", sourceRef: PILOT.sourceRef, reference: "QI-P1LOT1", ...overrides });
}
function pilotDraft(customerId: string = PILOT.customerId, contactId: string = PILOT.contactId): DraftView {
  const draft = reviewedDraft();
  draft.selectedCustomer = { ...draft.selectedCustomer!, customerId, contactId };
  return { id: DRAFT_ID, status: "draft", revision: 3, draft };
}

function liveWriter(behavior: "succeed" | "reject" | "uncertain" = "succeed"): LiveQuoteWriter & { calls: string[] } {
  const calls: string[] = [];
  return {
    mode: "live", calls,
    async createQuote(request) {
      calls.push(request);
      assertQuoteCreateOnly(request);
      if (behavior === "reject") throw new WriterRejectedError("HTTP 400");
      if (behavior === "uncertain") throw new Error("socket hang up");
      return { quoteId: "pv-new", visualId: 23999 };
    },
  };
}

function reader(orders: PilotCandidate[] = [], opts: { complete?: boolean; status?: { id: string; name: string } } = {}): PilotReader & { scans: string[] } {
  const scans: string[] = [];
  return {
    scans,
    async recentOrders(since) { scans.push(since); return { complete: opts.complete ?? true, orders }; },
    async quoteStatus() { return opts.status ?? { id: "23946", name: "Quote" }; },
  };
}

/** Open gate + reviewed pilot. Returns what the admin saw at review. */
async function reviewedPilot(extra: DepsOpts = {}) {
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV, productionDueAt: null, ...extra });
  const preview = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness;
  assert.ok(preview.preview, "preview built with the reviewed production due time");
  await reviewPilot(h.d, INTAKE_ID, { expectedRevision: 3, productionDueAt: PRODUCTION_DUE, requestDigest: preview.preview!.requestDigest, total: "943.00", actor: "tyler@test" });
  return { ...h, requestDigest: preview.preview!.requestDigest };
}

const liveInput = (requestDigest: string) => ({ confirmation: LIVE_CONFIRMATION_PHRASE, expectedRevision: 3, requestDigest, actor: "tyler@test" });

test("live gate: closed by default (switch unset, no evidence) and in production", () => {
  assert.equal(liveGateBlockers({}, true, null).length, 2);
  assert.match(liveGateBlockers({}, true, EVIDENCE).join(" "), /switch QUOTE_INTAKE_LIVE_PILOT is off/);
  assert.match(liveGateBlockers({ [LIVE_PILOT_FLAG]: "true" }, true, EVIDENCE).join(" "), /is off/);
  assert.match(liveGateBlockers(OPEN_ENV, true, null).join(" "), /evidence has not been recorded/);
  assert.match(liveGateBlockers(OPEN_ENV, false, EVIDENCE).join(" "), /development-only/);
  assert.deepEqual(liveGateBlockers(OPEN_ENV, true, EVIDENCE), []);
});

test("live pilot with today's defaults is refused before any read or write", async () => {
  const h = deps({ record: pilotRecord(), draft: pilotDraft() });
  const w = liveWriter();
  await assert.rejects(runLiveHandoff(h.d, w, reader(), INTAKE_ID, liveInput("0".repeat(64))), /Live Printavo creation is off/);
  assert.equal(h.calls.load, 0);
  assert.equal(h.calls.prepare, 0);
  assert.equal(w.calls.length, 0);
  const { readiness } = await checkReadiness(h.d, INTAKE_ID, undefined, "live");
  assert.equal(readiness.eligibleForLive, false);
  assert.ok(failing(readiness.checks).includes("live_gate"));
});

test("live pilot: one quoteCreate for the pinned customer with the reviewed request, status read back, replays are duplicates", async () => {
  const h = await reviewedPilot();
  const { readiness } = await checkReadiness(h.d, INTAKE_ID, undefined, "live");
  assert.deepEqual(failing(readiness.checks), [], JSON.stringify(readiness.checks.filter((c) => !c.ok)));
  assert.equal(readiness.eligibleForLive, true);

  const w = liveWriter();
  const r = reader();
  const out = await runLiveHandoff(h.d, w, r, INTAKE_ID, liveInput(h.requestDigest));
  assert.equal(out.outcome, "live_created");
  assert.equal(w.calls.length, 1);
  assert.equal(digest(w.calls[0]!), h.requestDigest);
  assert.match(w.calls[0]!, new RegExp(`contact: \\{ id: "${PILOT.contactId}" \\}`));
  assert.match(w.calls[0]!, /productStatus: null/);
  assert.doesNotMatch(w.calls[0]!, /need_ordering|statusUpdate|\bstatus\s*:/);
  if (out.outcome === "live_created") {
    assert.deepEqual(out.status, { id: "23946", name: "Quote" });
    assert.equal(out.statusWarning, null);
  }
  assert.ok(h.mem.events.some((e) => e.kind === "printavo_live_created"));

  const again = await runLiveHandoff(h.d, w, r, INTAKE_ID, liveInput(h.requestDigest));
  assert.equal(again.outcome, "duplicate");
  assert.equal(w.calls.length, 1);
  assert.equal(r.scans.length, 0, "no reconciliation scan on a clean success");
});

test("live pilot: a different starting status is reported, never changed", async () => {
  const h = await reviewedPilot();
  const out = await runLiveHandoff(h.d, liveWriter(), reader([], { status: { id: "999", name: "🤞 QUOTE - Sent" } }), INTAKE_ID, liveInput(h.requestDigest));
  assert.equal(out.outcome, "live_created");
  if (out.outcome === "live_created") assert.match(out.statusWarning!, /not the verified default "Quote"/);
});

test("live pilot is pinned to Beercelona / Tyler Gauthier and the pilot intake", async () => {
  for (const [record, draft] of [
    [pilotRecord(), pilotDraft("999", PILOT.contactId)],
    [pilotRecord(), pilotDraft(PILOT.customerId, "2976480")],
    [soccerPalooza(), pilotDraft()],
  ] as const) {
    const h = deps({ record, draft, evidence: EVIDENCE, env: OPEN_ENV });
    const { readiness } = await checkReadiness(h.d, INTAKE_ID, undefined, "live");
    assert.ok(failing(readiness.checks).includes("pilot_target"));
    const w = liveWriter();
    await assert.rejects(runLiveHandoff(h.d, w, reader(), INTAKE_ID, liveInput(readiness.preview!.requestDigest)), /approved pilot/);
    assert.equal(w.calls.length, 0);
  }
});

test("live pilot needs an admin review of the exact digest, total, revision and production time", async () => {
  // No review at all.
  const none = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV });
  const p = (await checkReadiness(none.d, INTAKE_ID, undefined, "live")).readiness;
  await assert.rejects(runLiveHandoff(none.d, liveWriter(), reader(), INTAKE_ID, liveInput(p.preview!.requestDigest)), /no admin review/);

  // Price moved after review: digest and total no longer match.
  const price = { value: 9.43 };
  const moved = await reviewedPilot({ price });
  price.value = 9.99;
  const w = liveWriter();
  await assert.rejects(runLiveHandoff(moved.d, w, reader(), INTAKE_ID, liveInput(moved.requestDigest)), /request changed since it was reviewed.*reviewed total 943.00 ≠ current 999.00/);
  assert.equal(w.calls.length, 0);

  // Review refuses a stale digest or total.
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV });
  await assert.rejects(reviewPilot(h.d, INTAKE_ID, { expectedRevision: 3, productionDueAt: PRODUCTION_DUE, requestDigest: "f".repeat(64), total: "943.00", actor: "a" }), /request changed/);
  const fresh = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness.preview!.requestDigest;
  await assert.rejects(reviewPilot(h.d, INTAKE_ID, { expectedRevision: 3, productionDueAt: PRODUCTION_DUE, requestDigest: fresh, total: "900.00", actor: "a" }), /total changed/);
});

test("live pilot is one-shot across every intake", async () => {
  const h = await reviewedPilot();
  await h.mem.ledger.claim({ intakeId: "another", draftId: "d", draftRevision: 1, mode: "live", requestDigest: "x", requestPreview: "x", actor: "a" });
  const w = liveWriter();
  await assert.rejects(runLiveHandoff(h.d, w, reader(), INTAKE_ID, liveInput(h.requestDigest)), /already used by another request/);
  assert.equal(w.calls.length, 0);
});

test("live pilot: a definitive refusal releases the claim; nothing is retried automatically", async () => {
  const h = await reviewedPilot();
  const w = liveWriter("reject");
  await assert.rejects(runLiveHandoff(h.d, w, reader(), INTAKE_ID, liveInput(h.requestDigest)), /refused the request before creating anything/);
  assert.equal(w.calls.length, 1);
  assert.equal(await h.mem.ledger.getLive(), null);
});

const order = (o: Partial<PilotCandidate>): PilotCandidate => ({
  id: "x", visualId: 1, kind: "quote", nickname: PILOT.nickname, customerId: PILOT.customerId, contactId: PILOT.contactId,
  createdAt: "2026-12-07T16:00:05Z", statusName: "Quote", ...o,
});

test("uncertain live result: reconciliation matches only the new quote on the exact account, never the historical same-name job", async () => {
  const h = await reviewedPilot();
  const w = liveWriter("uncertain");
  const r = reader([
    order({ id: "old-same-name", visualId: 19000, createdAt: "2025-06-01T12:00:00Z" }),       // historical Soccer Palooza on Beercelona
    order({ id: "other-customer", visualId: 23998, customerId: "4242" }),                        // same name, other account
    order({ id: "other-job", visualId: 23997, nickname: "Pickleball Tees" }),                     // same account, other job
    order({ id: "pv-new", visualId: 23999 }),                                                     // the pilot
  ]);
  const out = await runLiveHandoff(h.d, w, r, INTAKE_ID, liveInput(h.requestDigest));
  assert.equal(out.outcome, "live_created");
  assert.equal(w.calls.length, 1, "never retried");
  assert.equal(r.scans[0], "2026-12-07T15:58:00.000Z", "window starts at the claim minus 2 minutes");
  assert.equal(out.handoff.resultQuoteId, "pv-new");
  assert.ok(h.mem.events.some((e) => e.kind === "pilot_reconciled"));
});

test("uncertain live result with no match, several matches, or an incomplete scan stays locked", async () => {
  for (const [orders, complete, msg] of [
    [[order({ id: "old", createdAt: "2025-06-01T12:00:00Z" })], true, /No matching quote was found yet/],
    [[order({ id: "a" }), order({ id: "b" })], true, /2 matching quotes/],
    [[order({ id: "a" })], false, /could not reach the attempt time/],
  ] as const) {
    const h = await reviewedPilot();
    const w = liveWriter("uncertain");
    await assert.rejects(runLiveHandoff(h.d, w, reader([...orders], { complete }), INTAKE_ID, liveInput(h.requestDigest)), msg);
    assert.equal((await h.mem.ledger.getLive())!.status, "unknown");
    // Locked: a second click never writes.
    await assert.rejects(runLiveHandoff(h.d, liveWriter(), reader(), INTAKE_ID, liveInput(h.requestDigest)), /stays locked/);
    // A later read-only reconcile can still resolve it once the quote is visible.
    const later = await reconcileLivePilot(h.d, reader([order({ id: "pv-new", visualId: 23999 })]), INTAKE_ID, "tyler@test");
    assert.equal(later.outcome, "reconciled");
  }
});

// ---------------------------------------------------------------------------
// Review flow regressions: preview-only time, review availability, refusals.
// ---------------------------------------------------------------------------

test("a typed production time is kept per request, never saved, and the mock is not offered on it", async () => {
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV, productionDueAt: null });
  h.d.requestedProductionDueAt = async () => "2026-12-09T17:00:00-05:00";
  // Plain check: the default rule supplies the time (customer due 2026-12-11 → Dec 9, 5 p.m. Eastern), not saved.
  const plain = (await checkReadiness(h.d, INTAKE_ID, undefined, "live")).readiness;
  assert.equal(plain.productionDueAt, "2026-12-09T17:00:00-05:00");
  assert.equal(plain.productionDueSource, "default");
  assert.equal(plain.customerDueDate, "2026-12-11");
  assert.equal(plain.productionDueIsPreview, true);
  assert.ok(plain.preview);
  assert.deepEqual(plain.reviewBlockers, []);
  assert.ok(!plain.checks.find((c) => c.code === "pilot_review")!.ok, "a default is never a review");
  // A typed override: review available, the mock is not (the time is not saved).
  const previewed = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness;
  assert.equal(previewed.productionDueSource, "override");
  assert.deepEqual(previewed.reviewBlockers, []);
  assert.equal(previewed.eligibleForMock, false);
  // Re-checking with the same time returns the identical request (stable digest).
  const again = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness;
  assert.equal(again.preview!.requestDigest, previewed.preview!.requestDigest);
  assert.equal(h.mem.events.length, 0);
  // Recording the review saves the override; a plain recheck keeps it.
  await reviewPilot(h.d, INTAKE_ID, { expectedRevision: 3, productionDueAt: PRODUCTION_DUE, requestDigest: previewed.preview!.requestDigest, total: "943.00", actor: "tyler@test" });
  assert.equal((h.mem.events[0]!.detail as { customerDueDate?: string }).customerDueDate, "2026-12-11");
  const after = (await checkReadiness(h.d, INTAKE_ID, undefined, "live")).readiness;
  assert.equal(after.productionDueAt, PRODUCTION_DUE);
  assert.equal(after.productionDueSource, "reviewed");
  assert.equal(after.productionDueIsPreview, false);
  assert.ok(after.checks.find((c) => c.code === "pilot_review")!.ok);
  assert.deepEqual(after.reviewBlockers, ["This exact request is already reviewed."]);
});

test("default production time: two calendar days before the customer due date at 5 p.m. Eastern, DST and weekends", () => {
  assert.equal(defaultProductionDueAt("2026-12-11"), "2026-12-09T17:00:00-05:00"); // the Beercelona pilot's approved time
  assert.equal(defaultProductionDueAt("2026-07-15"), "2026-07-13T17:00:00-04:00"); // summer, EDT
  // Weekends count as calendar days: Monday → Saturday, Sunday → Friday.
  assert.equal(defaultProductionDueAt("2026-12-14"), "2026-12-12T17:00:00-05:00");
  assert.equal(defaultProductionDueAt("2026-12-13"), "2026-12-11T17:00:00-05:00");
  // DST edges (2026: starts Sun Mar 8, ends Sun Nov 1).
  assert.equal(defaultProductionDueAt("2026-03-10"), "2026-03-08T17:00:00-04:00");
  assert.equal(defaultProductionDueAt("2026-03-09"), "2026-03-07T17:00:00-05:00");
  assert.equal(defaultProductionDueAt("2026-11-03"), "2026-11-01T17:00:00-05:00");
  assert.equal(defaultProductionDueAt("2026-11-02"), "2026-10-31T17:00:00-04:00");
  // Month, year and leap-day boundaries.
  assert.equal(defaultProductionDueAt("2027-01-01"), "2026-12-30T17:00:00-05:00");
  assert.equal(defaultProductionDueAt("2028-03-01"), "2028-02-28T17:00:00-05:00");
  assert.equal(defaultProductionDueAt("2028-03-02"), "2028-02-29T17:00:00-05:00");
  // Missing or invalid dates never produce a default.
  for (const bad of [null, undefined, "", "2026-02-30", "12/11/2026", "2026-12-11T00:00:00Z"]) assert.equal(defaultProductionDueAt(bad), null);
});

test("a default that has already passed fails closed with instructions; a later override can be reviewed", async () => {
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV, productionDueAt: null, now: "2026-12-09T22:00:00Z" });
  const r = (await checkReadiness(h.d, INTAKE_ID, undefined, "live")).readiness;
  const prod = r.checks.find((c) => c.code === "production_date")!;
  assert.equal(prod.ok, false);
  assert.match(prod.message, /2026-12-09T17:00:00-05:00 \(default.*\) has already passed\. Type a later production due time/);
  assert.equal(r.preview, null, "no request is built with a past time");
  assert.equal(r.eligibleForMock, false);
  await assert.rejects(runHandoff(h.d, createMockQuoteWriter(), INTAKE_ID, confirm), /already passed/);
  // A past typed time fails the same way; a future one works.
  const past = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", "2026-12-09T16:00:00-05:00")).readiness;
  assert.equal(past.preview, null);
  const later = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", "2026-12-10T17:00:00-05:00")).readiness;
  assert.ok(later.preview);
  assert.deepEqual(later.reviewBlockers, []);
});

test("changing the customer due date invalidates a review and resets the time to the new default", async () => {
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV, productionDueAt: null });
  const p = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness;
  await reviewPilot(h.d, INTAKE_ID, { expectedRevision: 3, productionDueAt: PRODUCTION_DUE, requestDigest: p.preview!.requestDigest, total: "943.00", actor: "tyler@test" });
  // Same intake, customer date moved to Dec 12 on both request and draft.
  const draft = pilotDraft();
  draft.draft.dueDate = "2026-12-12";
  const rec = pilotRecord();
  rec.request = { ...rec.request, dueDate: "2026-12-12" };
  const moved = { ...h.d, loadIntake: async () => ({ record: rec, draft }) };
  const r = (await checkReadiness(moved, INTAKE_ID, undefined, "live")).readiness;
  assert.equal(r.productionDueAt, "2026-12-10T17:00:00-05:00");
  assert.equal(r.productionDueSource, "default");
  const review = r.checks.find((c) => c.code === "pilot_review")!;
  assert.equal(review.ok, false);
  assert.match(review.message, /customer due date changed from 2026-12-11 to 2026-12-12/);
  assert.match(r.checks.find((c) => c.code === "production_date")!.message, /reset to the default/);
  // And the live write refuses until it is reviewed again.
  await assert.rejects(runLiveHandoff(moved, liveWriter(), reader(), INTAKE_ID, liveInput(p.preview!.requestDigest)), /review/);
  // Changing only the production time (override vs reviewed) also needs a new review.
  const o = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", "2026-12-10T15:00:00-05:00")).readiness;
  assert.ok(!o.checks.find((c) => c.code === "pilot_review")!.ok);
  assert.equal(o.productionDueSource, "override");
});

test("Beercelona pilot: default equals the approved Dec 9, 5 p.m. Eastern time and still needs the signed-in review", async () => {
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV, productionDueAt: null });
  const r = (await checkReadiness(h.d, INTAKE_ID, undefined, "live")).readiness;
  assert.equal(r.productionDueAt, "2026-12-09T17:00:00-05:00");
  assert.match(r.preview!.requestPreview, /dueAt: "2026-12-09T17:00:00-05:00"/);
  assert.equal(r.eligibleForLive, false);
  const w = liveWriter();
  await assert.rejects(runLiveHandoff(h.d, w, reader(), INTAKE_ID, liveInput(r.preview!.requestDigest)), /no admin review/);
  assert.equal(w.calls.length, 0);
});

test("review blockers list every failing review check; a non-pilot intake names the pilot target", async () => {
  const h = deps({ record: soccerPalooza(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV });
  const r = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness;
  assert.ok(r.preview);
  assert.ok(r.reviewBlockers.some((b) => /approved pilot/.test(b)));
  const c = deps({ record: pilotRecord(), draft: pilotDraft(), customer: { code: "customer_contact", ok: false, message: "2 Printavo customers are named X" } });
  const rc = (await checkReadiness(c.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness;
  assert.ok(rc.reviewBlockers.includes("2 Printavo customers are named X"));
});

test("a digest refusal names the changed part and still requires exact equality", async () => {
  const price = { value: 9.43 };
  const h = deps({ record: pilotRecord(), draft: pilotDraft(), evidence: EVIDENCE, env: OPEN_ENV, productionDueAt: null, price });
  const seen = (await checkReadiness(h.d, INTAKE_ID, undefined, "live", PRODUCTION_DUE)).readiness.preview!;
  price.value = 9.44;
  await assert.rejects(
    reviewPilot(h.d, INTAKE_ID, { expectedRevision: 3, productionDueAt: PRODUCTION_DUE, requestDigest: seen.requestDigest, requestPreview: seen.requestPreview, total: "943.00", actor: "a" }),
    (e: unknown) => e instanceof IntakeError && e.code === "conflict" && /you viewed: ".*9\.43.*"; now: ".*9\.44.*"/.test(e.message),
  );
  // A viewed text that does not match the submitted digest is never used to explain or accept anything.
  assert.match(describeRequestChange("tampered", seen.requestDigest, "x"), /not available to compare/);
  // The revision refusal names both revisions.
  price.value = 9.43;
  await assert.rejects(
    reviewPilot(h.d, INTAKE_ID, { expectedRevision: 2, productionDueAt: PRODUCTION_DUE, requestDigest: seen.requestDigest, total: "943.00", actor: "a" }),
    /you saw revision 2, it is now 3/,
  );
  assert.equal(h.mem.events.length, 0);
});
