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
  assertQuoteCreateOnly, checkReadiness, createMockQuoteWriter, runHandoff,
  type CheckItem, type DraftView, type HandoffDeps, type HandoffLedger, type HandoffRow, type QuoteWriter,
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

const exactMutation = () => quoteCreateMutation({
  contactId: "contact-test", customerDueAt: "2026-12-11", dueAt: "2026-12-11T17:00:00-05:00", nickname: "Soccer Palooza",
  productionNote: "Front — Screen print — 2 color\nBack — Screen print — 1 color",
  lineItemGroups: [{ position: 1,
    lineItems: [{ position: 1, itemNumber: "ST350", productId: "prod-test", description: "PosiCharge Competitor Tee", color: "Maroon", price: 9.43, markupPercentage: 175,
      sizes: [{ size: "size_s", count: 12 }, { size: "size_m", count: 12 }, { size: "size_l", count: 76 }] } as never],
    imprints: [{ details: "Front — Screen print — 2 color", pricingMatrixColumnId: "col-2" }, { details: "Back — Screen print — 1 color", pricingMatrixColumnId: "col-1" }] }],
});

function memLedger() {
  const rows = new Map<string, HandoffRow>();
  const events: Array<{ kind: string; detail: Record<string, unknown> }> = [];
  let seq = 0;
  const ledger: HandoffLedger = {
    async get(intakeId, mode) { return [...rows.values()].find((r) => r.intakeId === intakeId && r.mode === mode) ?? null; },
    async claim(input) {
      const existing = await ledger.get(input.intakeId, input.mode);
      if (existing) return { claimed: false, existing };
      const row: HandoffRow = { ...input, id: `h${++seq}`, status: "claimed", resultQuoteId: null, resultVisualId: null, error: null, createdAt: "t", updatedAt: "t" };
      rows.set(row.id, row);
      return { claimed: true, row };
    },
    async complete(id, result) { const r = rows.get(id)!; Object.assign(r, { status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId }); return r; },
    async markUnknown(id, error) { Object.assign(rows.get(id)!, { status: "unknown", error }); },
    async release(id) { rows.delete(id); },
    async addEvent(_i, kind, _a, detail) { events.push({ kind, detail }); },
  };
  return { ledger, rows, events };
}

function deps(opts: { record?: IntakeRecord; draft?: DraftView | null; customer?: CheckItem; prepareError?: Error; enabled?: boolean } = {}) {
  const mem = memLedger();
  const calls = { prepare: 0, customer: 0 };
  const d: HandoffDeps = {
    enabled: () => opts.enabled ?? true,
    async loadIntake(id) {
      if (id !== INTAKE_ID) return null;
      return { record: opts.record ?? soccerPalooza(), draft: opts.draft === undefined ? { id: DRAFT_ID, status: "draft", revision: 3, draft: reviewedDraft() } : opts.draft };
    },
    async verifyCustomerContact() { calls.customer++; return opts.customer ?? { code: "customer_contact", ok: true, message: "verified" }; },
    async prepare() { calls.prepare++; if (opts.prepareError) throw opts.prepareError; return { freshDraft: reviewedDraft(), mutation: exactMutation() }; },
    safeStateEvidence: () => null,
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
  assert.deepEqual(failing(readiness.checks), ["safe_initial_state", "live_writer"]);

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
  assert.equal(mem.events[0]!.kind, "printavo_mock_created");

  // Replays and double clicks never write twice.
  const again = await runHandoff(d, writer, INTAKE_ID, confirm);
  assert.equal(again.outcome, "duplicate");
  assert.equal(writer.calls.length, 1);
  assert.equal(mem.rows.size, 1);
});

test("a live writer is refused before anything is read or written", async () => {
  const { d, calls } = deps();
  const live: QuoteWriter = { mode: "live", async createQuote() { throw new Error("must not be called"); } };
  await assert.rejects(runHandoff(d, live, INTAKE_ID, confirm), /safe starting state has not been verified/);
  assert.equal(calls.prepare, 0);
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

test("the writer refuses anything other than a single quoteCreate", () => {
  assert.doesNotThrow(() => assertQuoteCreateOnly(exactMutation()));
  assert.throws(() => assertQuoteCreateOnly(`mutation { statusUpdate(parentId: "1", statusId: "2") { id } }`));
  assert.throws(() => assertQuoteCreateOnly(`${exactMutation().replace(/\}\s*$/, "")} statusUpdate(parentId: "1", statusId: "2") { id } }`));
});

test("unknown intake is not found", async () => {
  const { d } = deps();
  await assert.rejects(checkReadiness(d, "33333333-3333-4333-8333-333333333333"), (e: unknown) => e instanceof IntakeError && e.code === "not_found");
});
