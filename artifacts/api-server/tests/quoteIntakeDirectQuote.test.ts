/**
 * Direct unsent-quote path — MOCK ONLY. No database, no network, no Printavo.
 * The quoteCreate text comes from the real @workspace/printavo builder so the
 * shape checks run against the exact request.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { quoteCreateMutation } from "@workspace/printavo";
import type { AiQuoteCustomerCandidate, AiQuoteDraftData } from "@workspace/db";
import {
  CREATE_SCOPE, DIRECT_CREATE_FLAG, DIRECT_CREATE_FLAG_VALUE, PREVIEW_SCOPE, createUnsentQuote, directGateBlockers, payloadDigest, previewDirectQuote,
  type DirectCaller, type DirectDeps, type DirectPreview,
} from "../src/lib/quoteIntake/directQuote";
import {
  WriterRejectedError, type HandoffLedger, type HandoffRow, type LiveQuoteWriter, type PilotCandidate, type SafeStateEvidence,
} from "../src/lib/quoteIntake/printavoHandoff";
import { createDirectQuoteTools } from "../src/lib/quoteIntake/contextTools";
import { IntakeError, type IntakeEvent, type IntakeRecord, type IntakeStore, type IntakeTx } from "../src/lib/quoteIntake/types";

const EVIDENCE: SafeStateEvidence = {
  verifiedAt: "2026-12-08", verifiedBy: "test", startingStatusId: "23946", startingStatusName: "Quote",
  noAutomationsOnStartingStatus: true, notListedInCustomerPortal: true, noProductionRouting: true, notes: "fixture",
};
const OPEN_ENV = { [DIRECT_CREATE_FLAG]: DIRECT_CREATE_FLAG_VALUE };
const NOW = "2026-12-07T15:00:00Z";

const TYRONE: DirectCaller = { consumerId: "c-tyrone", name: "Tyrone", tier: "internal", scopes: [PREVIEW_SCOPE, CREATE_SCOPE] };

function request(overrides: Record<string, unknown> = {}) {
  return {
    requestRef: "tyrone-req-0001",
    customer: { printavoCustomerId: "900001", name: "Acme Soccer Club" },
    contact: { printavoContactId: "800001", name: "Pat Rivera" },
    nickname: "Spring Kickoff",
    customerDueDate: "2026-12-18",
    garments: [{ brand: "Sport-Tek", style: "ST350", color: "Maroon", sizes: [{ size: "M", quantity: 20 }, { size: "L", quantity: 30 }] }],
    decorations: [{ location: "Front", method: "Screen print", colorCount: 2 }],
    instruction: "Tyrone, create the Spring Kickoff quote for Acme Soccer Club exactly as previewed.",
    ...overrides,
  };
}

function memory() {
  const records = new Map<string, IntakeRecord>();
  const events: Array<IntakeEvent & { intakeId: string }> = [];
  const drafts = new Map<string, { id: string; status: string; revision: number; draft: AiQuoteDraftData }>();
  const rows = new Map<string, HandoffRow>();
  let seq = 0;
  const tx: IntakeTx = {
    async findBySource(kind, ref) { return [...records.values()].find((r) => r.sourceKind === kind && r.sourceRef === ref) ?? null; },
    async findByReference(reference) { return [...records.values()].find((r) => r.reference === reference) ?? null; },
    async findById(id) { return records.get(id) ?? null; },
    async insert(rec) { const r = { ...rec, id: `i${++seq}`, createdAt: NOW, updatedAt: NOW } as IntakeRecord; records.set(r.id, r); return r; },
    async update(r) { records.set(r.id, r); return r; },
    async promoteFromSynthetic(id) { const r = records.get(id); if (!r?.synthetic) return null; r.synthetic = false; return r; },
    async addEvent(intakeId, e) { events.push({ ...e, intakeId, createdAt: NOW }); return true; },
    async hasEvent() { return false; },
    async getDraft(id) { const d = drafts.get(id); return d ? { id: d.id, status: d.status, revision: d.revision } : null; },
    async createDraft(input) { const d = { id: `d${++seq}`, status: "draft", revision: 1, draft: input.draft }; drafts.set(d.id, d); return { id: d.id, status: d.status, revision: d.revision }; },
    async updateDraftIfRevision() { return null; },
  };
  const store: IntakeStore = {
    async run(_k, fn) { return fn(tx); },
    async list() { return [...records.values()]; },
    async get(id) {
      const record = records.get(id); if (!record) return null;
      return { record, events: events.filter((e) => e.intakeId === id), draft: null };
    },
  };
  const ledger: HandoffLedger = {
    async get(intakeId, mode) { return [...rows.values()].find((r) => r.intakeId === intakeId && r.mode === mode) ?? null; },
    async getLive() { return null; },
    async claim() { throw new Error("generic claim must not be used by the direct path"); },
    async claimDirect(input, max, opts) {
      // No await between check and insert: atomic like the advisory-locked SQL version.
      const mode = opts?.mode ?? "direct";
      const mine = [...rows.values()].find((r) => r.intakeId === input.intakeId && r.mode === mode);
      if (mine) return { claimed: false, existing: mine, capReached: false };
      if ([...rows.values()].filter((r) => r.mode === mode && (!opts?.since || Date.parse(r.createdAt) >= opts.since.getTime())).length >= max) return { claimed: false, existing: null, capReached: true };
      const row: HandoffRow = { ...input, mode, id: `h${++seq}`, status: "claimed", resultQuoteId: null, resultVisualId: null, error: null, createdAt: "2026-12-07T16:00:00.000Z", updatedAt: "2026-12-07T16:00:00.000Z" };
      rows.set(row.id, row);
      return { claimed: true, row };
    },
    async complete(id, result) { const r = rows.get(id)!; Object.assign(r, { status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId }); return r; },
    async markUnknown(id, error) { Object.assign(rows.get(id)!, { status: "unknown", error }); },
    async resolveUnknown(id, result) { const r = rows.get(id)!; Object.assign(r, { status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId }); return r; },
    async latestReview() { return null; },
    async release(id) { rows.delete(id); },
    async addEvent(intakeId, kind, actor, detail) { events.push({ intakeId, kind: kind as IntakeEvent["kind"], actor, detail, messageRef: null, createdAt: NOW }); },
  };
  return { records, events, drafts, rows, store, ledger };
}

interface Opts {
  env?: NodeJS.ProcessEnv; evidence?: SafeStateEvidence | null; enabled?: boolean;
  trust?: { createdByEmail: string | null; active?: boolean; revoked?: boolean; scopes?: string[] } | null;
  writer?: "succeed" | "reject" | "uncertain"; status?: { id: string; name: string } | null;
  customerName?: string; contactName?: string; price?: { value: number };
  recent?: { complete: boolean; orders: PilotCandidate[] };
}

function harness(o: Opts = {}) {
  const m = memory();
  const calls = { write: [] as string[], verify: 0, build: 0, statusReads: 0 };
  const writer: LiveQuoteWriter = {
    mode: "live",
    async createQuote(req) {
      calls.write.push(req);
      if (o.writer === "reject") throw new WriterRejectedError("bad request");
      if (o.writer === "uncertain") throw new Error("socket hang up");
      return { quoteId: `q${calls.write.length}`, visualId: 30000 + calls.write.length };
    },
  };
  const deps: DirectDeps = {
    enabled: () => o.enabled ?? true,
    env: () => o.env ?? OPEN_ENV,
    evidence: () => (o.evidence === undefined ? EVIDENCE : o.evidence),
    now: () => new Date(NOW),
    store: m.store,
    async consumerTrust(id) {
      if (o.trust === null) return null;
      const t = o.trust ?? { createdByEmail: "tyler@mintprintworks.com" };
      return id === "c-tyrone" || id === "c-other" ? { createdByEmail: t.createdByEmail, active: t.active ?? true, revoked: t.revoked ?? false, scopes: t.scopes ?? [PREVIEW_SCOPE, CREATE_SCOPE] } : null;
    },
    async verifyCustomer(sel: AiQuoteCustomerCandidate) {
      calls.verify++;
      return { ...sel, companyName: o.customerName ?? "Acme Soccer Club", contactName: o.contactName ?? "Pat Rivera" };
    },
    async buildDraft(facts, selected) {
      calls.build++;
      return {
        customerQuery: facts.companyCustomerName ?? "", contactQuery: facts.contactName, customerCandidates: [], selectedCustomer: selected,
        nickname: facts.nickname!, dueDate: facts.dueDate, markup: 1.75, garmentPriceBasis: "regular", customerNote: "", productionNote: facts.productionNote,
        garments: facts.garments.map((g, i) => ({ id: `g${i}`, ...g, productOptions: [], selectedProduct: { vendor: "sanmar", styleName: g.style, brand: g.brand, title: "Tee", color: g.color, garmentCost: 3.1, image: null } as never })),
        decorations: facts.decorations.map((d, i) => ({ id: `d${i}`, ...d, matrixId: "m", matrixColumnIndex: 1 })),
        pricing: [{ garmentId: "g0", quantity: 50, garmentCost: 3.1, garmentMarkup: 5.43, decorationCost: 4, unitPrice: 9.43, total: 471.5 }],
        uncertainties: [], warnings: [],
      } as AiQuoteDraftData;
    },
    handoff: {
      enabled: () => o.enabled ?? true,
      async loadIntake(id) {
        const r = m.records.get(id); if (!r) return null;
        const d = r.draftId ? m.drafts.get(r.draftId) : undefined;
        return { record: r, draft: d ? { id: d.id, status: d.status, revision: d.revision, draft: d.draft } : null };
      },
      async verifyCustomerContact() { return { code: "customer_contact", ok: true, message: "unique in mirror" }; },
      async prepare(draftId, _rev, productionDueAt, options) {
        const d = m.drafts.get(draftId)!;
        const price = o.price?.value ?? 9.43;
        const fresh = { ...d.draft, pricing: d.draft.pricing.map((p) => ({ ...p, unitPrice: price, total: Math.round(price * p.quantity * 100) / 100 })) };
        const mutation = productionDueAt ? quoteCreateMutation({
          contactId: fresh.selectedCustomer!.contactId!, customerDueAt: fresh.dueDate!, dueAt: productionDueAt, nickname: fresh.nickname,
          productionNote: "Front — Screen print — 2 color",
          lineItemGroups: [{ position: 1, lineItems: [{ position: 1, itemNumber: "ST350", productId: "p1", description: "Tee", color: "Maroon", price, markupPercentage: 175, productStatus: null, sizes: fresh.garments[0]!.sizes.map((z) => ({ size: `size_${z.size.toLowerCase()}`, count: z.quantity })) } as never],
            imprints: [{ details: "Front — Screen print — 2 color", pricingMatrixColumnId: "col-2" }] }],
          ...(options?.discountDollars ? { discountDollars: options.discountDollars } : {}),
        }) : null;
        return { freshDraft: fresh, mutation };
      },
      async productionDueAt() { return null; },
      safeStateEvidence: () => (o.evidence === undefined ? EVIDENCE : o.evidence),
      liveGateBlockers: () => [],
      now: () => Date.parse(NOW),
      ledger: m.ledger,
    },
    writer,
    reader: {
      async recentOrders() { return o.recent ?? { complete: true, orders: [] }; },
      async quoteStatus() { calls.statusReads++; return o.status === undefined ? { id: "23946", name: "Quote" } : o.status; },
      async quoteTotals() {
        // Printavo arithmetic as observed on 424 mirrored orders: total = Σ(whole-cent price × qty) − dollar discount (no sales tax).
        const req = calls.write[calls.write.length - 1] ?? "";
        const price = Number(/price: (\d+\.\d{2})/.exec(req)?.[1] ?? 0);
        const qty = [...req.matchAll(/count: (\d+)/g)].reduce((t, m) => t + Number(m[1]), 0);
        const discount = Number(/discount: (\d+\.\d{2})/.exec(req)?.[1] ?? 0);
        const subtotal = Math.round(price * 100) * qty / 100;
        return { subtotal, discount, discountAsPercentage: discount ? false : null, salesTax: 0, salesTaxAmount: 0, total: Math.round((subtotal - discount) * 100) / 100 };
      },
    },
    newReference: () => "QI-D1RECT",
  };
  return { deps, m, calls };
}


const approve = (p: DirectPreview, extra: Record<string, unknown> = {}) => ({
  requestRef: "tyrone-req-0001", previewDigest: p.preview!.requestDigest, previewTotal: p.preview!.total,
  instruction: "Yes, create it.", ...extra,
});

async function rejects(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (e: unknown) => e instanceof IntakeError && re.test(e.message));
}

// ── Intake + preview (read-only except the Hub draft) ──────────────────────

test("preview: real customer, exact ids, Hub draft only, no Printavo write", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  assert.equal(p.outcome, "previewed");
  assert.equal(p.readyToCreate, true, JSON.stringify(p.createBlockers));
  assert.equal(p.preview!.total, "471.50");
  assert.equal(p.preview!.productionDueAt, "2026-12-16T17:00:00-05:00", "default: 2 calendar days earlier, 5 p.m. Eastern");
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.m.drafts.size, 1);
  const rec = [...h.m.records.values()][0]!;
  assert.equal(rec.sourceKind, "direct_request");
  assert.equal(rec.synthetic, false);
  const audit = h.m.events.find((e) => e.kind === "direct_requested")!;
  assert.equal(audit.detail!.consumerId, "c-tyrone");
  assert.equal(audit.detail!.scope, PREVIEW_SCOPE);
  assert.match(String(audit.detail!.instruction), /Spring Kickoff/);
  assert.ok(h.m.events.some((e) => e.kind === "direct_preview"));
});

test("preview: explicit production due time is used as given", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request({ productionDueAt: "2026-12-15T12:00:00-05:00" }));
  assert.equal(p.preview!.productionDueAt, "2026-12-15T12:00:00-05:00");
});

test("preview: missing details are refused by the schema (no draft)", async () => {
  for (const drop of ["customerDueDate", "contact", "garments", "decorations", "instruction"]) {
    const h = harness();
    const r = request(); delete (r as Record<string, unknown>)[drop];
    await assert.rejects(previewDirectQuote(h.deps, TYRONE, r));
    assert.equal(h.m.drafts.size, 0, drop);
  }
});

test("preview: customer or contact name mismatch with the mirror is refused", async () => {
  await rejects(previewDirectQuote(harness({ customerName: "Acme Soccer Club North" }).deps, TYRONE, request()), /not "Acme Soccer Club"/);
  await rejects(previewDirectQuote(harness({ contactName: "Pat Rivers" }).deps, TYRONE, request()), /not "Pat Rivera"/);
});

test("preview: a past production date blocks create", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request({ customerDueDate: "2026-12-08" }));
  assert.equal(p.readyToCreate, false);
  assert.ok(p.createBlockers.some((b) => /already passed/.test(b)));
});

test("preview: same requestRef + same details is idempotent; different details refused", async () => {
  const h = harness();
  const a = await previewDirectQuote(h.deps, TYRONE, request());
  const b = await previewDirectQuote(h.deps, TYRONE, request({ instruction: "different words, same facts" }));
  assert.equal(b.outcome, "duplicate");
  assert.equal(b.intakeId, a.intakeId);
  assert.equal(h.m.drafts.size, 1);
  await rejects(previewDirectQuote(h.deps, TYRONE, request({ nickname: "Other Job" })), /already used/);
  await rejects(previewDirectQuote(h.deps, { ...TYRONE, consumerId: "c-other" }, request()), /different assistant token/);
});

test("payload digest ignores key order and the free-text instruction", () => {
  const r = request();
  const reordered = { instruction: "x", decorations: r.decorations, garments: r.garments, nickname: r.nickname, requestRef: "zzzzzz", customerDueDate: r.customerDueDate, contact: r.contact, customer: r.customer };
  assert.equal(payloadDigest(r as never), payloadDigest(reordered as never));
});

// ── Trusted authorization ──────────────────────────────────────────────────

test("authorization: no token, external tier, wildcard, or missing scope are refused", async () => {
  const h = harness();
  await rejects(previewDirectQuote(h.deps, { ...TYRONE, consumerId: null }, request()), /token-authenticated/);
  await rejects(previewDirectQuote(h.deps, { ...TYRONE, tier: "external" }, request()), /internal-tier/);
  await rejects(previewDirectQuote(h.deps, { ...TYRONE, scopes: ["*"] }, request()), /wildcard/);
  await rejects(previewDirectQuote(h.deps, { ...TYRONE, scopes: ["submit_quote_intake", "answer_quote_intake"] }, request()), /preview_direct_quote/);
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  await rejects(createUnsentQuote(h.deps, { ...TYRONE, scopes: [PREVIEW_SCOPE] }, approve(p)), /create_unsent_quote/);
  await rejects(createUnsentQuote(h.deps, { ...TYRONE, scopes: ["*", CREATE_SCOPE] }, approve(p)), /wildcard/);
  assert.equal(h.calls.write.length, 0);
});

test("authorization: preview-only token sees the missing create scope as a blocker", async () => {
  const p = await previewDirectQuote(harness().deps, { ...TYRONE, scopes: [PREVIEW_SCOPE] }, request());
  assert.equal(p.readyToCreate, false);
  assert.ok(p.createBlockers.some((b) => /create_unsent_quote/.test(b)));
});

test("authorization: token not created by the approver, revoked, or a different consumer is refused", async () => {
  for (const [trust, re] of [
    [{ createdByEmail: "someone@else.com" }, /approved requester/],
    [{ createdByEmail: "tyler@mintprintworks.com", revoked: true }, /not active/],
    [{ createdByEmail: "tyler@mintprintworks.com", scopes: ["*"] }, /Wildcard/],
  ] as const) {
    const h = harness({ trust });
    const p = await previewDirectQuote(h.deps, TYRONE, request());
    await rejects(createUnsentQuote(h.deps, TYRONE, approve(p)), re);
    assert.equal(h.calls.write.length, 0);
    assert.ok(h.m.events.some((e) => e.kind === "direct_create_refused"));
  }
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  await rejects(createUnsentQuote(h.deps, { ...TYRONE, consumerId: "c-other" }, approve(p)), /Only the assistant token that previewed/);
  assert.equal(h.calls.write.length, 0);
});

// ── Capability switch defaults OFF ─────────────────────────────────────────

test("capability: off by default; missing evidence or production keeps it off", async () => {
  assert.ok(directGateBlockers({ enabled: () => true, env: () => ({}), evidence: () => EVIDENCE }).some((b) => b.includes(DIRECT_CREATE_FLAG)));
  assert.ok(directGateBlockers({ enabled: () => true, env: () => ({ [DIRECT_CREATE_FLAG]: "true" }), evidence: () => EVIDENCE }).length === 1, "only the exact value opens it");
  assert.ok(directGateBlockers({ enabled: () => true, env: () => OPEN_ENV, evidence: () => null }).some((b) => /safe starting-state/.test(b)));
  assert.ok(directGateBlockers({ enabled: () => false, env: () => OPEN_ENV, evidence: () => EVIDENCE }).some((b) => /development-only/.test(b)));
  for (const o of [{ env: {} }, { evidence: null }] as Opts[]) {
    const h = harness(o);
    const p = await previewDirectQuote(h.deps, TYRONE, request());
    assert.equal(p.readyToCreate, false);
    await rejects(createUnsentQuote(h.deps, TYRONE, approve(p)), /Direct creation is off/);
    assert.equal(h.calls.write.length, 0);
  }
  await rejects(previewDirectQuote(harness({ enabled: false }).deps, TYRONE, request()), /development-only/);
});

// ── Create: explicit request is the approval ───────────────────────────────

test("create: one unsent quote, no status/send ops, goods status unset, Quote read back, audited", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  const out = await createUnsentQuote(h.deps, TYRONE, approve(p));
  assert.equal(out.outcome, "created");
  assert.equal(h.calls.write.length, 1);
  const req = h.calls.write[0]!;
  assert.match(req, /^\s*mutation\s*\{\s*quoteCreate\(input:/);
  assert.doesNotMatch(req, /\bstatus\s*:/);
  assert.doesNotMatch(req, /statusUpdate|Send|email|invoice/i);
  assert.match(req, /productStatus:\s*null/);
  assert.match(req, /dueAt: "2026-12-16T17:00:00-05:00"/);
  if (out.outcome === "created") { assert.equal(out.status?.name, "Quote"); assert.equal(out.statusWarning, null); }
  const kinds = h.m.events.map((e) => e.kind);
  for (const k of ["direct_requested", "direct_preview", "direct_create_authorized", "direct_created", "direct_status_readback"]) assert.ok(kinds.includes(k as never), k);
  const auth = h.m.events.find((e) => e.kind === "direct_create_authorized")!;
  assert.equal(auth.detail!.requestDigest, p.preview!.requestDigest);
  assert.equal(auth.detail!.instruction, "Yes, create it.");
});

test("create: replay returns the same quote and never writes again", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  const a = await createUnsentQuote(h.deps, TYRONE, approve(p));
  const b = await createUnsentQuote(h.deps, TYRONE, approve(p));
  assert.equal(b.outcome, "duplicate");
  assert.equal(a.outcome === "created" && b.quoteId, a.outcome === "created" && a.quoteId);
  assert.equal(h.calls.write.length, 1);
});

test("create: concurrent calls write at most once", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  const results = await Promise.allSettled([1, 2, 3].map(() => createUnsentQuote(h.deps, TYRONE, approve(p))));
  assert.equal(h.calls.write.length, 1);
  assert.ok(results.some((r) => r.status === "fulfilled"));
});

test("create: trial cap allows one direct quote across requests", async () => {
  const h = harness();
  const p1 = await previewDirectQuote(h.deps, TYRONE, request());
  await createUnsentQuote(h.deps, TYRONE, approve(p1));
  const p2 = await previewDirectQuote(h.deps, TYRONE, request({ requestRef: "tyrone-req-0002", nickname: "Second Job" }));
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p2, { requestRef: "tyrone-req-0002" })), /trial limit/);
  assert.equal(h.calls.write.length, 1);
});

test("create: digest or total that differ from the current request are refused", async () => {
  const h = harness();
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p, { previewDigest: "0".repeat(64) })), /differs from the preview/);
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p, { previewTotal: "1.00" })), /differs from the preview|total changed/);
  const price = { value: 9.43 };
  const h2 = harness({ price });
  const p2 = await previewDirectQuote(h2.deps, TYRONE, request());
  price.value = 9.99;
  await rejects(createUnsentQuote(h2.deps, TYRONE, approve(p2)), /differs from the preview|total changed/);
  assert.equal(h.calls.write.length + h2.calls.write.length, 0);
});

test("create: unknown request reference is refused", async () => {
  const h = harness();
  await rejects(createUnsentQuote(h.deps, TYRONE, { requestRef: "never-previewed", previewDigest: "a".repeat(64), previewTotal: "1.00", instruction: "create" }), /No previewed direct request/);
});

test("create: definitive rejection releases the claim; nothing recorded as created", async () => {
  const h = harness({ writer: "reject" });
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p)), /refused the request before creating/);
  assert.equal(h.m.rows.size, 0);
  assert.ok(h.m.events.some((e) => e.kind === "direct_rejected"));
});

test("create: uncertain result is locked, reconciled read-only, never retried", async () => {
  const h = harness({ writer: "uncertain" });
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p)), /uncertain result and is locked/);
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p)), /uncertain result and is locked until reconciled/);
  assert.equal(h.calls.write.length, 1);
  const row = [...h.m.rows.values()][0]!;
  assert.equal(row.status, "unknown");
});

test("create: uncertain result resolved when exactly one matching quote exists", async () => {
  const h = harness({ writer: "uncertain", recent: { complete: true, orders: [
    { id: "q-found", visualId: 31234, kind: "quote", nickname: "Spring Kickoff", customerId: "900001", contactId: "800001", createdAt: "2026-12-07T16:00:05Z", statusName: "Quote" },
    { id: "q-old", visualId: 20000, kind: "quote", nickname: "Spring Kickoff", customerId: "900001", contactId: "800001", createdAt: "2025-01-01T00:00:00Z", statusName: "Quote" },
  ] } });
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  const out = await createUnsentQuote(h.deps, TYRONE, approve(p));
  assert.equal(out.outcome, "created");
  assert.equal(out.outcome === "created" && out.quoteId, "q-found");
  assert.equal(h.calls.write.length, 1);
});

test("create: a status other than Quote is reported and never changed", async () => {
  const h = harness({ status: { id: "1", name: "Approved" } });
  const p = await previewDirectQuote(h.deps, TYRONE, request());
  const out = await createUnsentQuote(h.deps, TYRONE, approve(p));
  assert.equal(out.outcome, "created");
  assert.match(out.outcome === "created" ? out.statusWarning ?? "" : "", /not the required "Quote".*did not change/);
  assert.equal(h.calls.write.length, 1, "no follow-up status write");
});

// ── Tool registration ──────────────────────────────────────────────────────

test("tools: both need explicit scopes, internal tier, never cached; refusals come back as data", async () => {
  const h = harness({ env: {} });
  const tools = createDirectQuoteTools(() => h.deps);
  assert.deepEqual(tools.map((t) => t.name), [PREVIEW_SCOPE, CREATE_SCOPE]);
  for (const t of tools) {
    assert.equal(t.requiresExplicitScope, true);
    assert.deepEqual(t.allowedTiers, ["internal"]);
    assert.equal(t.cacheTtlSeconds, 0);
  }
  const preview = (await tools[0]!.handler(request(), { ...TYRONE, rateLimitPerMin: 60 })) as DirectPreview;
  const created = (await tools[1]!.handler(approve(preview), { ...TYRONE, rateLimitPerMin: 60 })) as { outcome: string; message: string };
  assert.equal(created.outcome, "rejected");
  assert.match(created.message, /Direct creation is off/);
  assert.equal(h.calls.write.length, 0);
});

// ── Mint print rule on the direct (assistant/voice) path — mock only ───────
const beer = (decorations: unknown[], requestRef: string) => request({
  requestRef,
  customer: { printavoCustomerId: "900777", name: "Beercelona" },
  contact: { printavoContactId: "800777", name: "Tyler Gauthier" },
  nickname: "Beercelona shirts",
  customerDueDate: "2027-01-01",
  garments: [{ brand: "Gildan", style: "2000", color: "Red", sizes: [{ size: "M", quantity: 100 }] }],
  decorations,
});

test("print rule (direct): 'print' + white → screen print, 2 billable colors, ink kept as white, reason in preview, no write", async () => {
  const h = harness({ customerName: "Beercelona", contactName: "Tyler Gauthier" });
  const p = await previewDirectQuote(h.deps, TYRONE, beer([{ location: "Front", method: "print", inks: ["white"] }], "beer-direct-0001"));
  const d = [...h.m.drafts.values()][0]!.draft.decorations[0]!;
  assert.deepEqual([d.method, d.colorCount, d.details], ["Screen print", 2, "Ink: White"]);
  assert.ok(p.preview!.printRule.some((n) => /read as screen print/.test(n)));
  assert.ok(p.preview!.printRule.some((n) => /printed twice/.test(n)));
  assert.equal(p.checks.find((c) => c.code === "request_preserved")?.ok, true, JSON.stringify(p.checks));
  const rec = [...h.m.records.values()][0]!;
  assert.deepEqual(rec.request.decorations[0], { location: "Front", method: "print", colorCount: null, inks: ["white"], details: null }, "stored request keeps facts as given");
  assert.equal(h.calls.write.length, 0);
});

test("print rule (direct): explicit two-pass count not doubled; black = 1; DTF honored; low count conflict refused before any draft", async () => {
  const a = harness({ customerName: "Beercelona", contactName: "Tyler Gauthier" });
  await previewDirectQuote(a.deps, TYRONE, beer([{ location: "Front", method: "Screen print", colorCount: 2, inks: ["White"] }], "beer-direct-0002"));
  assert.equal([...a.m.drafts.values()][0]!.draft.decorations[0]!.colorCount, 2);
  const b = harness({ customerName: "Beercelona", contactName: "Tyler Gauthier" });
  await previewDirectQuote(b.deps, TYRONE, beer([{ location: "Front", method: "print", inks: ["black"] }], "beer-direct-0003"));
  assert.equal([...b.m.drafts.values()][0]!.draft.decorations[0]!.colorCount, 1);
  const c = harness({ customerName: "Beercelona", contactName: "Tyler Gauthier" });
  await previewDirectQuote(c.deps, TYRONE, beer([{ location: "Front", method: "DTF", inks: ["white"] }], "beer-direct-0004"));
  const dtf = [...c.m.drafts.values()][0]!.draft.decorations[0]!;
  assert.deepEqual([dtf.method, dtf.colorCount], ["DTF", null]);
  const d = harness({ customerName: "Beercelona", contactName: "Tyler Gauthier" });
  await rejects(previewDirectQuote(d.deps, TYRONE, beer([{ location: "Front", method: "print", inks: ["white"], colorCount: 1 }], "beer-direct-0005")), /Which billable count is right/);
  assert.equal(d.m.drafts.size, 0);
  assert.equal(d.m.records.size, 0);
  // Existing explicit-method requests are unchanged by the rule.
  const e = harness();
  const p = await previewDirectQuote(e.deps, TYRONE, request({ requestRef: "plain-0001" }));
  assert.deepEqual(p.preview!.printRule, []);
  assert.equal([...e.m.drafts.values()][0]!.draft.decorations[0]!.colorCount, 2);
});

// ── Adopting the existing Missive request QI-493F1C (pinned) ───────────────

import { ADOPTABLE_MISSIVE_INTAKES, roundingDiscountFor, type AdoptablePin } from "../src/lib/quoteIntake/directQuote";
import { requestPreserved, statedBillableColors } from "../src/lib/quoteIntake/printavoHandoff";
import { classifyComment } from "../src/lib/quoteIntake/missiveComments";

// Test pin: the real pin's ids with a whole-cent total, so the happy path can run.
const PIN: AdoptablePin = { ...ADOPTABLE_MISSIVE_INTAKES[0], expectedTotal: "850.00", roundingDiscount: undefined };
const BEER_PRICE = { value: 8.5 }; // 100 × 8.50 = 850.00

function seedMissive(h: ReturnType<typeof harness>, o: { synthetic?: boolean; method?: string; draftStatus?: string; selected?: string } = {}) {
  const draft = {
    customerQuery: "Beercelona", contactQuery: "Tyler Gauthier", customerCandidates: [],
    selectedCustomer: { customerId: o.selected ?? PIN.customerId, companyName: "Beercelona", contactId: PIN.contactId, contactName: "Tyler Gauthier", contactEmail: null, matchType: "exact" },
    nickname: "Beercelona shirts", dueDate: "2027-01-01", markup: 1.75, garmentPriceBasis: "regular", customerNote: "", productionNote: "",
    garments: [{ id: "g0", brand: "Gildan", style: "2000", description: null, color: "Red", sizes: [{ size: "M", quantity: 100 }], productOptions: [],
      selectedProduct: { vendor: "sanmar", styleName: "2000", brand: "Gildan", title: "Tee", color: "Red", garmentCost: 3.45, image: null } }],
    decorations: [{ id: "d0", location: "Front", method: "Screen print", colorCount: 2, details: "Ink: White — white ink, two passes, price as 2 colors", matrixId: "m", matrixColumnIndex: 1 }],
    pricing: [{ garmentId: "g0", quantity: 100, garmentCost: 3.45, garmentMarkup: 6.04, decorationCost: 2.46, unitPrice: 8.4975, total: 849.75 }],
    uncertainties: [], warnings: [],
  } as unknown as AiQuoteDraftData;
  h.m.drafts.set(PIN.draftId, { id: PIN.draftId, status: o.draftStatus ?? "draft", revision: 3, draft });
  h.m.records.set(PIN.intakeId, {
    id: PIN.intakeId, reference: PIN.reference, sourceKind: "missive_comment", sourceRef: PIN.conversationId, threadRef: PIN.conversationId,
    synthetic: o.synthetic ?? true, status: "handed_off", shortJobName: "Beercelona shirts", missing: [], reorder: null, approval: null, clarificationPreview: null,
    draftId: PIN.draftId, draftRevision: 3, revision: 4, submittedBy: "hub:tyler@mintprintworks.com", createdAt: NOW, updatedAt: NOW,
    request: {
      customer: { name: "Beercelona", customerId: null }, contact: { name: "Tyler Gauthier", email: null },
      garments: [{ style: "Gildan 2000", description: null, color: "Red", sizes: [{ size: "M", quantity: 100 }], totalQuantity: null }],
      decorations: [{ location: "Front", method: "screen print", colorCount: null, details: "white ink, two passes, price as 2 colors" }],
      dueDate: "2027-01-01", reorder: { isReorder: false, priorJobRef: null, sameAsBefore: null, changes: [] }, referenceNotes: [],
    },
  } as unknown as IntakeRecord);
  PIN.commentIds.forEach((commentId, i) => h.m.events.push({
    intakeId: PIN.intakeId, kind: (i === 0 ? "submitted" : "answer_applied") as IntakeEvent["kind"], messageRef: commentId, actor: "hub:tyler@mintprintworks.com", createdAt: NOW,
    detail: { verification: { method: o.method ?? "hub_connector", ownerUserId: PIN.ownerUserId, commentId, commentCreatedAt: NOW } },
  }));
}

const adopt = (extra: Record<string, unknown> = {}) => ({
  requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C",
  customer: { printavoCustomerId: "2055118", name: "Beercelona" }, contact: { printavoContactId: "2055118", name: "Tyler Gauthier" },
  expectedTotal: "850.00", instruction: "Tyler (live call): format my Missive comment as a quote and send it to Printavo.", ...extra,
});
const beerHarness = (o: Opts & { pin?: typeof PIN } = {}) => {
  const h = harness({ customerName: "Beercelona", contactName: "Tyler Gauthier", price: BEER_PRICE, ...o });
  h.deps.adoptablePins = () => [o.pin ?? PIN];
  return h;
};

test("adopt: reuses QI-493F1C and its draft, promotes only it, one unsent quote, duplicates write nothing", async () => {
  const h = beerHarness();
  seedMissive(h);
  const p = await previewDirectQuote(h.deps, TYRONE, adopt());
  assert.equal(p.intakeReference, "QI-493F1C");
  assert.equal(p.draftId, PIN.draftId);
  assert.equal(p.preview!.total, "850.00");
  assert.equal(p.preview!.productionDueAt, "2026-12-30T17:00:00-05:00");
  assert.equal(p.readyToCreate, true, JSON.stringify(p.createBlockers));
  assert.equal(h.m.records.size, 1, "no new intake");
  assert.equal(h.m.drafts.size, 1, "no new draft");
  assert.equal(h.m.records.get(PIN.intakeId)!.synthetic, false);
  const audit = h.m.events.find((e) => e.kind === "direct_requested")!;
  assert.equal(audit.detail!.promotedFromSynthetic, true);
  assert.deepEqual(audit.detail!.sourceComments, [...PIN.commentIds]);
  assert.equal(h.calls.write.length, 0, "preview never writes to Printavo");
  const again = await previewDirectQuote(h.deps, TYRONE, adopt({ instruction: "same, repeated" }));
  assert.equal(again.outcome, "duplicate");
  const c = await createUnsentQuote(h.deps, TYRONE, approve(p, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" }));
  assert.equal(c.outcome, "created");
  assert.equal(h.calls.write.length, 1);
  assert.match(h.calls.write[0]!, /^\s*mutation\s*\{\s*quoteCreate/);
  assert.match(h.calls.write[0]!, /productStatus:\s*null/);
  assert.doesNotMatch(h.calls.write[0]!, /\bstatus\s*:/);
  if (c.outcome === "created") assert.deepEqual(c.status, { id: "23946", name: "Quote" });
  const dup = await createUnsentQuote(h.deps, TYRONE, approve(p, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" }));
  assert.equal(dup.outcome, "duplicate");
  assert.equal(h.calls.write.length, 1, "no second write");
});

test("adopt: refuses unpinned refs, wrong ids, wrong total, unverified comments, closed drafts — nothing promoted", async () => {
  const cases: Array<[string, (h: ReturnType<typeof harness>) => void, Record<string, unknown>, RegExp, Opts?]> = [
    ["unpinned", (h) => seedMissive(h), { intakeReference: "QI-19FED1" }, /not an existing request approved/],
    ["customer id", (h) => seedMissive(h), { customer: { printavoCustomerId: "999", name: "Beercelona" } }, /pinned Beercelona/],
    ["confirmed total", (h) => seedMissive(h), { expectedTotal: "659.75" }, /not the approved 850.00/],
    ["price drift", (h) => seedMissive(h), {}, /current total is 660.00/, { price: { value: 6.6 } }],
    ["assistant-attested comment", (h) => seedMissive(h, { method: "assistant_attested" }), {}, /verified Missive check/],
    ["closed draft", (h) => seedMissive(h, { draftStatus: "created" }), {}, /no longer open/],
    ["draft customer", (h) => seedMissive(h, { selected: "1" }), {}, /selected customer/],
    ["mirror name", (h) => seedMissive(h), {}, /could not be verified/, { customerName: "Beercelona North" }],
  ];
  for (const [name, seed, extra, re, o] of cases) {
    const h = beerHarness(o);
    seed(h);
    await assert.rejects(previewDirectQuote(h.deps, TYRONE, adopt(extra)), (e: unknown) => e instanceof IntakeError && re.test(e.message), name);
    assert.equal(h.m.records.get(PIN.intakeId)!.synthetic, true, `${name}: still test data`);
    assert.equal(h.calls.write.length, 0, name);
  }
});

test("adopt (real pin): $849.75 kept with a $0.25 dollar discount; price, product, quantity and tax unchanged; one quote reads back 849.75", async () => {
  const real: AdoptablePin = { ...ADOPTABLE_MISSIVE_INTAKES[0] };
  assert.equal(real.expectedTotal, "849.75");
  assert.equal(real.roundingDiscount, "0.25");
  const h = beerHarness({ pin: real, price: { value: 8.4975 } });
  seedMissive(h);
  const p = await previewDirectQuote(h.deps, TYRONE, adopt({ expectedTotal: "849.75" }));
  assert.equal(p.readyToCreate, true, JSON.stringify(p.createBlockers));
  assert.equal(p.preview!.total, "849.75");
  assert.deepEqual({ ...p.preview!.printavoTotals!, note: undefined }, { lineTotal: "850.00", discount: "0.25", total: "849.75", note: undefined });
  assert.equal(h.calls.write.length, 0);
  const c = await createUnsentQuote(h.deps, TYRONE, approve(p, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" }));
  assert.equal(c.outcome, "created");
  assert.equal(h.calls.write.length, 1);
  const req = h.calls.write[0]!;
  assert.match(req, /price: 8\.50,/);
  assert.match(req, /count: 100 /);
  assert.match(req, /discount: 0\.25, discountAsPercentage: false/);
  assert.doesNotMatch(req, /salesTax\s*:/);
  assert.doesNotMatch(req, /fees\s*:/);
  assert.doesNotMatch(req, /\bstatus\s*:/);
  if (c.outcome === "created") assert.equal(c.statusWarning, null, "status Quote and total 849.75 read back");
  const back = h.m.events.find((e) => e.kind === "direct_totals_readback")!;
  assert.equal((back.detail as { totals: { total: number } }).totals.total, 849.75);
  const dup = await createUnsentQuote(h.deps, TYRONE, approve(p, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" }));
  assert.equal(dup.outcome, "duplicate");
  assert.equal(h.calls.write.length, 1);
});

test("rounding discount: only the exact rounding gain, never a real price cut", () => {
  const d = (unitPrice: number, quantity: number) => ({ pricing: [{ unitPrice, quantity, total: unitPrice * quantity }] }) as unknown as AiQuoteDraftData;
  assert.deepEqual(roundingDiscountFor({ expectedTotal: "849.75", roundingDiscount: "0.25" }, d(8.4975, 100)), { discount: 0.25, printavoLineTotal: "850.00" });
  assert.match((roundingDiscountFor({ expectedTotal: "849.75" }, d(8.4975, 100)) as { error: string }).error, /would show 850.00/);
  assert.match((roundingDiscountFor({ expectedTotal: "849.50", roundingDiscount: "0.25" }, d(8.4975, 100)) as { error: string }).error, /not the approved rounding discount/);
  assert.match((roundingDiscountFor({ expectedTotal: "849.00", roundingDiscount: "1.00" }, d(8.4975, 100)) as { error: string }).error, /larger than whole-cent rounding|not the approved/);
  assert.match((roundingDiscountFor({ expectedTotal: "850.00", roundingDiscount: "0.25" }, d(8.50, 100)) as { error: string }).error, /not needed/);
});

test("rounding discount: the real pin refuses when the Hub price drifts off 849.75, or when a non-adopted request carries a discount", async () => {
  const real: AdoptablePin = { ...ADOPTABLE_MISSIVE_INTAKES[0] };
  const h = beerHarness({ pin: real, price: { value: 8.49 } });
  seedMissive(h);
  await rejects(previewDirectQuote(h.deps, TYRONE, adopt({ expectedTotal: "849.75" })), /current total is 849.00/);
  assert.equal(h.m.records.get(PIN.intakeId)!.synthetic, true);
  assert.throws(() => quoteCreateMutation({ contactId: "1", customerDueAt: "2027-01-01", dueAt: "2026-12-30T17:00:00-05:00", nickname: "x", lineItemGroups: [], discountDollars: 0.255 }), /whole-cent/);
  assert.doesNotMatch(quoteCreateMutation({ contactId: "1", customerDueAt: "2027-01-01", dueAt: "2026-12-30T17:00:00-05:00", nickname: "x", lineItemGroups: [] }), /discount/);
});

test("adopt: needs the approved token with both scopes; other tokens and refs cannot reuse the adoption", async () => {
  const a = beerHarness(); seedMissive(a);
  await rejects(previewDirectQuote(a.deps, { ...TYRONE, scopes: [PREVIEW_SCOPE] }, adopt()), /create_unsent_quote scope/);
  const b = beerHarness({ trust: { createdByEmail: "someone@mintprintworks.com" } }); seedMissive(b);
  await rejects(previewDirectQuote(b.deps, TYRONE, adopt()), /approved requester/);
  assert.equal(b.m.records.get(PIN.intakeId)!.synthetic, true);
  const h = beerHarness(); seedMissive(h);
  const p = await previewDirectQuote(h.deps, TYRONE, adopt());
  await rejects(previewDirectQuote(h.deps, TYRONE, adopt({ requestRef: "dot-qi493f1c-0002" })), /already adopted under request reference/);
  await rejects(previewDirectQuote(h.deps, { ...TYRONE, consumerId: "c-other" }, adopt()), /different assistant token/);
  await rejects(createUnsentQuote(h.deps, TYRONE, approve(p, { requestRef: "dot-qi493f1c-0002", intakeReference: "QI-493F1C" })), /has not been adopted under/);
  await rejects(createUnsentQuote(h.deps, { ...TYRONE, consumerId: "c-other" }, approve(p, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" })), /Only the assistant token that previewed/);
  assert.equal(h.calls.write.length, 0);
});

test("adopt: switch off or uncertain result — no retry, read-only reconciliation", async () => {
  const off = beerHarness({ env: {} }); seedMissive(off);
  const po = await previewDirectQuote(off.deps, TYRONE, adopt());
  assert.equal(po.readyToCreate, false);
  await rejects(createUnsentQuote(off.deps, TYRONE, approve(po, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" })), /capability switch/);
  assert.equal(off.calls.write.length, 0);
  const h = beerHarness({ writer: "uncertain", recent: { complete: true, orders: [] } }); seedMissive(h);
  const p = await previewDirectQuote(h.deps, TYRONE, adopt());
  const args = approve(p, { requestRef: "dot-qi493f1c-0001", intakeReference: "QI-493F1C" });
  await rejects(createUnsentQuote(h.deps, TYRONE, args), /uncertain result and is locked/);
  await rejects(createUnsentQuote(h.deps, TYRONE, args), /uncertain result and is locked/);
  assert.equal(h.calls.write.length, 1, "never retried");
});

test("request matching: brand + style, stated billable count; Missive author guard unchanged", () => {
  assert.equal(statedBillableColors("white ink, two passes, price as 2 colors"), 2);
  assert.equal(statedBillableColors("white ink, two passes"), null);
  const h = beerHarness(); seedMissive(h);
  const rec = h.m.records.get(PIN.intakeId)!;
  const draft = h.m.drafts.get(PIN.draftId)!.draft;
  assert.equal(requestPreserved(rec, draft).ok, true, requestPreserved(rec, draft).message);
  const bella = structuredClone(draft); bella.garments[0]!.selectedProduct!.brand = "Bella+Canvas";
  assert.equal(requestPreserved(rec, bella).ok, false, "Bella 2000 is not Gildan 2000");
  const three = structuredClone(draft); three.decorations[0]!.colorCount = 3;
  assert.equal(requestPreserved(rec, three).ok, false);
  const owner = { userId: PIN.ownerUserId, email: "tyler@mintprintworks.com" };
  const ctx = { owner, conversationId: PIN.conversationId, now: new Date("2026-12-08T15:00:00Z") };
  const base = { id: "c1", conversationId: PIN.conversationId, createdAt: new Date("2026-12-08T14:00:00Z") };
  assert.equal(classifyComment({ ...base, authorUserId: "someone-else", text: "@tyrone please create a quote" }, ctx).kind, "ignored");
  assert.equal(classifyComment({ ...base, authorUserId: PIN.ownerUserId, text: "Looks good, thanks!" }, ctx).kind, "ignored");
  assert.equal(classifyComment({ ...base, authorUserId: PIN.ownerUserId, text: "@tyrone please create a quote" }, ctx).kind, "ignored", "no TyroneQuote label seen → no request");
  assert.equal(classifyComment({ ...base, authorUserId: PIN.ownerUserId, text: "@tyrone please create a quote" }, { ...ctx, labeled: true }).kind, "request");
});

// ── Voice Quote Queue (Tyler, 2026-12-08) ─────────────────────────────────
import {
  QUEUE_DAILY_MAX, QUEUE_SWITCH, QUEUE_SWITCH_VALUE, createFromQueueComment, easternDayStart, queueGateBlockers,
} from "../src/lib/quoteIntake/directQuote";
import {
  VOICE_QUOTE_QUEUE, BREEZY_QUOTE_QUEUE, QUOTE_QUEUES, parseProductionDue, parseQueueComment, queueFingerprint, runQueueCheck, type QueuePorts, type QueueRowUpdate,
} from "../src/lib/quoteIntake/quoteQueue";
import { TYRONE_QUOTE_LABEL } from "../src/lib/quoteIntake/labelTrigger";
import type { QueueNotice } from "../src/lib/quoteIntake/quoteQueue";
import { buildQueueNoticeEmail } from "../src/lib/quoteIntake/queueNotice";

const QUEUE_ENV = { [QUEUE_SWITCH]: QUEUE_SWITCH_VALUE };
const SELECTED: AiQuoteCustomerCandidate = { customerId: "900001", companyName: "Acme Soccer Club", contactId: "800001", contactName: "Pat Rivera", contactEmail: null, matchType: "exact" };
const COMMENT_TEXT = [
  "Customer: Acme Soccer Club", "Contact: Pat Rivera", "Job: Spring Kickoff", "Style: Sport-Tek ST350", "Color: Maroon",
  "Sizes: M 20, L 30", "Decoration: Front, screen print, 2 colors", "Due: Dec 18 2026",
].join("\n");

function queueInput() {
  const parsed = parseQueueComment(COMMENT_TEXT, new Date(NOW));
  assert.deepEqual(parsed.problems, []);
  return {
    ...parsed.input!, requestRef: "queue:c-1",
    customer: { printavoCustomerId: SELECTED.customerId, name: SELECTED.companyName },
    contact: { printavoContactId: SELECTED.contactId!, name: SELECTED.contactName! },
  };
}

test("queue parse: labeled comment becomes one garment and one decoration, brand split from style", () => {
  const p = parseQueueComment(COMMENT_TEXT, new Date(NOW));
  assert.equal(p.customerName, "Acme Soccer Club");
  assert.equal(p.contactName, "Pat Rivera");
  assert.equal(p.input!.nickname, "Spring Kickoff");
  assert.equal(p.input!.customerDueDate, "2026-12-18");
  assert.deepEqual(p.input!.garments[0], { brand: "Sport-Tek", style: "ST350", color: "Maroon", sizes: [{ size: "M", quantity: 20 }, { size: "L", quantity: 30 }] });
  assert.equal(p.input!.decorations[0]!.colorCount, 2);
  assert.equal(p.input!.productionDueAt, undefined);
  assert.equal(p.repeatOk, false);
});

test("queue parse: missing fields are listed, never guessed", () => {
  const p = parseQueueComment("Customer: Acme Soccer Club\nStyle: ST350", new Date(NOW));
  assert.equal(p.input, null);
  for (const m of ["Color", "Sizes"]) assert.ok(p.problems.some((x) => x.includes(m)), m);
  assert.ok(!p.problems.some((x) => /Customer|Contact|Job|Due|decoration/i.test(x)), "customer, job, due and decoration are not required");
  assert.ok(parseQueueComment("Style: ST350", new Date(NOW)).problems.some((x) => /Customer, Contact or Email/.test(x)));
});

test("queue parse: two style lines, reorders and unreadable production times are held", () => {
  assert.ok(parseQueueComment(`${COMMENT_TEXT}\nStyle: G500`, new Date(NOW)).problems.some((x) => /one garment/.test(x)));
  assert.ok(parseQueueComment(`${COMMENT_TEXT}\nReorder: #12345`, new Date(NOW)).problems.some((x) => /Reorders/.test(x)));
  assert.ok(parseQueueComment(`${COMMENT_TEXT}\nProduction: sometime soon`, new Date(NOW)).problems.some((x) => /production due/.test(x)));
});

test("queue parse: explicit production time and Repeat: yes", () => {
  const p = parseQueueComment(`${COMMENT_TEXT}\nProduction: Dec 16 2026 3pm\nRepeat: yes`, new Date(NOW));
  assert.equal(p.input!.productionDueAt, "2026-12-16T15:00:00-05:00");
  assert.equal(p.repeatOk, true);
  assert.equal(parseProductionDue("2026-07-01 17:30", new Date(NOW)), "2026-07-01T17:30:00-04:00");
});

test("queue fingerprint ignores size order and letter case, changes with quantities", () => {
  const i = queueInput();
  const a = queueFingerprint("900001", i);
  const b = queueFingerprint("900001", { ...i, garments: [{ ...i.garments[0]!, color: "MAROON", sizes: [...i.garments[0]!.sizes].reverse() }] });
  const c = queueFingerprint("900001", { ...i, garments: [{ ...i.garments[0]!, sizes: [{ size: "M", quantity: 21 }, { size: "L", quantity: 30 }] }] });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("queue gate: development only, explicit switch, evidence recorded", () => {
  const h = harness({ env: {} });
  assert.ok(queueGateBlockers(h.deps).some((x) => x.includes(QUEUE_SWITCH)));
  assert.deepEqual(queueGateBlockers(harness({ env: QUEUE_ENV }).deps), []);
  assert.ok(queueGateBlockers(harness({ env: QUEUE_ENV, enabled: false }).deps).length > 0);
  // The direct-create switch alone does not turn the queue on.
  assert.ok(queueGateBlockers(harness({ env: OPEN_ENV }).deps).length > 0);
});

test("queue create: one comment → one unsent quote, no token or preview echo needed", async () => {
  const h = harness({ env: QUEUE_ENV });
  const out = await createFromQueueComment(h.deps, { commentId: "c-1", conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input: queueInput(), selected: SELECTED });
  assert.equal(out.outcome, "created");
  assert.equal(h.calls.write.length, 1);
  assert.match(h.calls.write[0]!, /^\s*mutation\s*\{\s*quoteCreate/);
  const rec = [...h.m.records.values()][0]!;
  assert.equal(rec.sourceKind, "queue_comment");
  assert.equal(rec.sourceRef, "c-1");
  assert.equal(rec.synthetic, false);
  assert.equal([...h.m.rows.values()][0]!.mode, "queue");
  // The same comment again writes nothing.
  const again = await createFromQueueComment(h.deps, { commentId: "c-1", conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input: queueInput(), selected: SELECTED });
  assert.equal(again.outcome, "duplicate");
  assert.equal(h.calls.write.length, 1);
});

test("queue create: switch off writes nothing", async () => {
  const h = harness({ env: OPEN_ENV });
  await rejects(createFromQueueComment(h.deps, { commentId: "c-1", conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input: queueInput(), selected: SELECTED }), /QUOTE_QUEUE_MONITOR/);
  assert.equal(h.calls.write.length, 0);
});

test("queue create: an uncertain result is locked and never retried", async () => {
  const h = harness({ env: QUEUE_ENV, writer: "uncertain" });
  await rejects(createFromQueueComment(h.deps, { commentId: "c-1", conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input: queueInput(), selected: SELECTED }), /uncertain result/);
  assert.equal(h.calls.write.length, 1);
  assert.equal([...h.m.rows.values()][0]!.status, "unknown");
});

test("queue create: daily cap stops further writes; the direct trial cap is separate", async () => {
  const h = harness({ env: QUEUE_ENV });
  for (let i = 0; i < QUEUE_DAILY_MAX; i++) {
    const out = await createFromQueueComment(h.deps, { commentId: `c-${i}`, conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input: queueInput(), selected: SELECTED });
    assert.equal(out.outcome, "created");
  }
  await rejects(createFromQueueComment(h.deps, { commentId: "c-over", conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input: queueInput(), selected: SELECTED }), /daily queue limit/);
  assert.equal(h.calls.write.length, QUEUE_DAILY_MAX);
});

test("easternDayStart is local midnight in New York", () => {
  assert.equal(easternDayStart(new Date("2026-12-08T03:00:00Z")).toISOString(), "2026-12-07T05:00:00.000Z");
  assert.equal(easternDayStart(new Date("2026-07-08T15:00:00Z")).toISOString(), "2026-07-08T04:00:00.000Z");
});

// ── Monitor loop with fake ports ───────────────────────────────────────────

function queuePorts(o: { aiRead?: QueueAiReader | null; posts?: Array<{ id: string; text?: string; at?: string }>; comments?: Array<{ id: string; author?: string; text?: string; at?: string }>; subject?: string; labels?: string[]; gate?: string[]; createThrows?: Error; marker?: string; lookup?: (email: string) => CustomerEmailLookup; convId?: string; commentConvId?: string; notifyThrows?: boolean } = {}) {
  const convId = o.convId ?? VOICE_QUOTE_QUEUE.conversationId;
  const commentConvId = o.commentConvId ?? convId;
  const claimed = new Map<string, QueueRowUpdate | "processing">();
  const creates: string[] = [];
  const notices: QueueNotice[] = [];
  const ports: QueuePorts = {
    now: () => new Date(NOW),
    gate: () => o.gate ?? [],
    async owner() { return { userId: "u-tyler", email: "tyler@mintprintworks.com", account: { label: "tyler", token: "x" } }; },
    async conversation() { return { id: convId, subject: o.subject ?? "Voice Quote Queue ", labelIds: o.labels ?? [TYRONE_QUOTE_LABEL.id] }; },
    async comments() {
      return (o.comments ?? []).map((c) => ({ id: c.id, conversationId: commentConvId, authorUserId: c.author ?? "u-tyler", authorName: null, createdAt: new Date(c.at ?? "2026-12-07T14:59:00Z"), text: c.text ?? COMMENT_TEXT }));
    },
    async posts() {
      return (o.posts ?? []).map((c) => ({ id: c.id, conversationId: commentConvId, authorUserId: null, authorName: null, createdAt: new Date(c.at ?? "2026-12-07T14:59:00Z"), text: c.text ?? COMMENT_TEXT, kind: "post" as const }));
    },
    async startMarker() { return new Date(o.marker ?? "2026-12-07T12:00:00Z"); },
    async recordCheck() {},
    async claim(c) { if (claimed.has(c.id)) return false; claimed.set(c.id, "processing"); return true; },
    async finish(id, u) { claimed.set(id, u); },
    async recentLookalike(fp, _since, except) {
      for (const [id, u] of claimed) if (id !== except && u !== "processing" && u.status === "created" && u.fingerprint === fp) return { commentId: id, visualId: u.visualId ?? null, intakeReference: u.intakeReference ?? null };
      return null;
    },
    async resolveCustomer(name, contact) {
      if (name === "Acme Soccer Club") return contact && contact !== "Pat Rivera" ? { selected: SELECTED, note: `no contact named exactly "${contact}"; the primary contact Pat Rivera was used.` } : { selected: SELECTED };
      if (!name && contact === "Pat Rivera") return { selected: SELECTED };
      return { problem: name ? `No Printavo customer is named exactly "${name}".` : `No Printavo customer has a contact named exactly "${contact}".` };
    },
    notify: async (n) => { notices.push(n); if (o.notifyThrows) throw new Error("resend down"); },
    async create(args) {
      if (o.createThrows) throw o.createThrows;
      creates.push(args.commentId);
      return { outcome: "created", intakeReference: `QI-${creates.length}`, quoteId: `q${creates.length}`, visualId: 40000 + creates.length, status: { id: "23946", name: "Quote" }, statusWarning: null, note: "", total: "471.50", intakeId: `i${creates.length}`, draftId: `d${creates.length}` };
    },
    async intakeFor() { return null; },
    aiRead: o.aiRead ?? null,
    lookupEmail: o.lookup ? async (email) => o.lookup!(email) : null,
    async resolveIds(customerId, contactId, customerName, contactName) {
      return customerId === "700001" && contactId === "600002" ? { selected: { customerId, companyName: customerName, contactId, contactName, contactEmail: "sam.second@harborlight.invalid", matchType: "exact" } } : { problem: "not in mirror" };
    },
  };
  return { ports, claimed, creates, notices };
}

test("monitor: creates once per comment; a second check reads it again but does nothing", async () => {
  const q = queuePorts({ comments: [{ id: "c-1" }] });
  const first = await runQueueCheck(q.ports);
  assert.equal(first.processed[0]!.status, "created");
  const second = await runQueueCheck(q.ports);
  assert.equal(second.processed.length, 0);
  assert.deepEqual(q.creates, ["c-1"]);
});

test("monitor: comments before the start marker and from other people are never used", async () => {
  const q = queuePorts({ comments: [{ id: "old", at: "2026-12-07T11:00:00Z" }, { id: "dot", author: "u-dot" }] });
  const r = await runQueueCheck(q.ports);
  assert.deepEqual(q.creates, []);
  assert.equal(q.claimed.has("old"), false);
  assert.equal((q.claimed.get("dot") as QueueRowUpdate).status, "ignored");
  assert.equal(r.processed.length, 1);
});

test("monitor: look-alike within 24 hours is held as possible duplicate unless Repeat: yes", async () => {
  const q = queuePorts({ comments: [{ id: "c-1", at: "2026-12-07T14:00:00Z" }, { id: "c-2", at: "2026-12-07T14:30:00Z" }, { id: "c-3", text: `${COMMENT_TEXT}\nRepeat: yes` }] });
  await runQueueCheck(q.ports);
  assert.equal((q.claimed.get("c-2") as QueueRowUpdate).status, "duplicate");
  assert.match((q.claimed.get("c-2") as QueueRowUpdate).reason!, /Possible duplicate/);
  assert.deepEqual(q.creates, ["c-1", "c-3"]);
});

test("monitor: unknown customer and incomplete comments are held without a write", async () => {
  const q = queuePorts({ comments: [{ id: "c-1", text: COMMENT_TEXT.replace("Acme Soccer Club", "Acme Socer") }, { id: "c-2", text: "Customer: Acme Soccer Club" }] });
  await runQueueCheck(q.ports);
  assert.equal((q.claimed.get("c-1") as QueueRowUpdate).status, "held");
  assert.equal((q.claimed.get("c-2") as QueueRowUpdate).status, "held");
  assert.deepEqual(q.creates, []);
});

test("monitor: wrong subject, missing label or switch off processes nothing", async () => {
  for (const o of [{ subject: "Something else" }, { labels: [] }, { gate: ["off"] }]) {
    const q = queuePorts({ comments: [{ id: "c-1" }], ...o });
    const r = await runQueueCheck(q.ports);
    assert.equal(r.ran, false);
    assert.equal(q.claimed.size, 0);
  }
});

test("monitor: an uncertain write marks the comment failed and it is never retried", async () => {
  const q = queuePorts({ comments: [{ id: "c-1" }], createThrows: new IntakeError("conflict", "The write returned an uncertain result and is locked; it will not be retried.") });
  await runQueueCheck(q.ports);
  assert.equal((q.claimed.get("c-1") as QueueRowUpdate).status, "failed");
  await runQueueCheck(q.ports);
  assert.equal((q.claimed.get("c-1") as QueueRowUpdate).status, "failed");
});

const VOICE_POST = "**Voice quote request: Pickleball**\n\n- Customer: Acme Soccer Club\n- Contact: Pat Rivera\n- Garment: Comfort Colors 1717, Ivory\n- Quantity: 37 total (12 Small, 25 Large)\n- Decoration: Six-color front screen print\n- Customer due: January 17, 2027\n- Production due: January 15, 2027, 5:00 p.m. Eastern\n- Requested outcome: one unsent Printavo quote. Do not notify the customer.";

test("queue parse: voice-assistant wording (Garment / Quantity (sizes) / Six-color … / Customer due / heading job)", () => {
  const p = parseQueueComment(VOICE_POST, new Date(NOW));
  assert.deepEqual(p.problems, []);
  assert.equal(p.input!.nickname, "Pickleball");
  assert.deepEqual(p.input!.garments[0], { brand: "Comfort Colors", style: "1717", color: "Ivory", sizes: [{ size: "S", quantity: 12 }, { size: "L", quantity: 25 }] });
  assert.equal(p.input!.decorations[0]!.location, "Front");
  assert.equal(p.input!.decorations[0]!.colorCount, 6);
  assert.equal(p.input!.customerDueDate, "2027-01-17");
  assert.equal(p.input!.productionDueAt, "2027-01-15T17:00:00-05:00");
});

test("queue parse: voice wording whose sizes do not add up is held", () => {
  const p = parseQueueComment(VOICE_POST.replace("37 total", "40 total"), new Date(NOW));
  assert.equal(p.input, null);
  assert.ok(p.problems.some((x) => /add up to 37, not the stated 40/.test(x)));
});

test("monitor: app-added posts (no author) are treated like Tyler's comments, once each", async () => {
  const q = queuePorts({ posts: [{ id: "p-1", text: VOICE_POST }] });
  const r = await runQueueCheck(q.ports);
  assert.equal(r.processed[0]!.status, "created");
  await runQueueCheck(q.ports);
  assert.deepEqual(q.creates, ["p-1"]);
});

// ── AI fallback with strict checks (Tyler, 2026-12-08) ─────────────────────
import { verifyAiReading, type AiReading, type QueueAiReader } from "../src/lib/quoteIntake/queueAiReader";

const ODD_WORDING = "New one for Acme Soccer Club, Pat Rivera is the contact. Call it Spring Kickoff. They want Sport-Tek ST350 tees in Maroon: twenty mediums (20) and thirty larges (30), 50 pieces. Two color print on the front, screen print. Needs to be in hand by Dec 18 2026.";
const GOOD_READING: AiReading = {
  customer: "Acme Soccer Club", contact: "Pat Rivera", job: "Spring Kickoff", brand: null, style: "Sport-Tek ST350", color: "Maroon",
  sizes: [{ sizeText: "mediums", quantity: 20 }, { sizeText: "larges", quantity: 30 }], statedTotal: 50,
  decoration: { location: "front", method: "screen print", colorCountText: "Two color", inks: [] },
  customerDueText: "Dec 18 2026", productionDueText: null, garmentCount: 1, isReorder: false, repeatRequested: false, ambiguities: [],
};

test("AI reading: accepted only when every value is quoted from the request; rewritten into the standard format", () => {
  const ok = verifyAiReading(ODD_WORDING, GOOD_READING, new Date(NOW), parseProductionDue);
  assert.ok("canonical" in ok, JSON.stringify(ok));
  assert.match(ok.canonical, /^Customer: Acme Soccer Club\nContact: Pat Rivera\nJob: Spring Kickoff/);
  const bad = (patch: Partial<AiReading>) => verifyAiReading(ODD_WORDING, { ...GOOD_READING, ...patch }, new Date(NOW), parseProductionDue);
  assert.match((bad({ color: "Cardinal" }) as { problem: string }).problem, /not in the request's own words/);
  assert.match((bad({ sizes: [{ sizeText: "mediums", quantity: 25 }, { sizeText: "larges", quantity: 25 }] }) as { problem: string }).problem, /quantity 25/);
  assert.match((bad({ statedTotal: 60 }) as { problem: string }).problem, /total 60 is not in the request/);
  assert.match((bad({ ambiguities: ["maroon or navy"] }) as { problem: string }).problem, /unclear/);
  assert.match((bad({ garmentCount: 2 }) as { problem: string }).problem, /one garment/);
  assert.match((bad({ isReorder: true }) as { problem: string }).problem, /Reorders/);
  assert.match((bad({ customerDueText: "next Friday" }) as { problem: string }).problem, /not in the request/);
});

test("monitor: unfamiliar wording is read by AI, re-checked by the fixed rules, and marked read by AI", async () => {
  const q = queuePorts({ comments: [{ id: "c-ai", text: ODD_WORDING }], aiRead: async () => GOOD_READING });
  const r = await runQueueCheck(q.ports);
  assert.equal(r.processed[0]!.status, "created", r.processed[0]!.reason ?? "");
  const row = q.claimed.get("c-ai") as QueueRowUpdate;
  assert.equal((row.detail as { readBy: string }).readBy, "ai");
  assert.match((row.detail as { canonical: string }).canonical, /Sizes: M 20, L 30/);
  assert.match((row.detail as { canonical: string }).canonical, /Decoration: front, screen print, 2 colors/);
});

test("monitor: AI reading that fails a check is held; AI off holds; policy holds never reach the AI", async () => {
  let aiCalls = 0;
  const q = queuePorts({ comments: [{ id: "c-bad", text: ODD_WORDING }], aiRead: async () => { aiCalls++; return { ...GOOD_READING, color: "Navy" }; } });
  await runQueueCheck(q.ports);
  assert.equal((q.claimed.get("c-bad") as QueueRowUpdate).status, "held");
  assert.match((q.claimed.get("c-bad") as QueueRowUpdate).reason!, /AI reading was not accepted/);
  const off = queuePorts({ comments: [{ id: "c-off", text: ODD_WORDING }] });
  await runQueueCheck(off.ports);
  assert.equal((off.claimed.get("c-off") as QueueRowUpdate).status, "held");
  const policy = queuePorts({ comments: [{ id: "c-sum", text: VOICE_POST.replace("37 total", "40 total") }], aiRead: async () => { aiCalls++; return GOOD_READING; } });
  await runQueueCheck(policy.ports);
  assert.equal((policy.claimed.get("c-sum") as QueueRowUpdate).status, "held");
  assert.equal(aiCalls, 1);
  assert.deepEqual([...q.creates, ...off.creates, ...policy.creates], []);
});

test("monitor: an AI error holds the request without a write", async () => {
  const q = queuePorts({ comments: [{ id: "c-err", text: ODD_WORDING }], aiRead: async () => { throw new Error("timeout"); } });
  await runQueueCheck(q.ports);
  assert.equal((q.claimed.get("c-err") as QueueRowUpdate).status, "held");
  assert.deepEqual(q.creates, []);
});

// ── Voice Quote Queue: exact customer email instead of Customer/Contact ─────
import type { CustomerEmailLookup } from "../src/lib/quoteIntake/customerEmailLookup";
const EMAIL_TEXT = COMMENT_TEXT.replace("Customer: Acme Soccer Club\nContact: Pat Rivera", "Email: Sam.Second@HarborLight.invalid");
const CHOICE = { customerId: "700001", customerName: "Harbor Light Running Co", contactId: "600002", contactName: "Sam Second", role: "secondary" as const };
const lookups: Record<string, CustomerEmailLookup> = {
  matched: { status: "matched", email: "sam.second@harborlight.invalid", choice: CHOICE, mirrorAsOf: "2026-12-09T14:00:00.000Z", mirrorFresh: true, message: "matched" },
  choices: { status: "choices", email: "sam.second@harborlight.invalid", choices: [CHOICE, { ...CHOICE, customerId: "700009", customerName: "Other Co" }], mirrorAsOf: "x", mirrorFresh: true, message: "belongs to more than one Printavo customer" },
  none: { status: "none", email: "sam.second@harborlight.invalid", mirrorAsOf: "x", mirrorFresh: true, message: "No Printavo customer has a primary or secondary contact with the email sam.second@harborlight.invalid" },
  stale: { status: "unverified", email: "sam.second@harborlight.invalid", reason: "stale", mirrorAsOf: "x", message: "not a confirmed no-match" },
};

test("queue: an Email line with one exact Printavo match creates the quote for that customer and contact", async () => {
  assert.deepEqual(parseQueueComment(EMAIL_TEXT, new Date(NOW)).problems, []);
  const seen: string[] = [];
  const q = queuePorts({ comments: [{ id: "c-e1", text: EMAIL_TEXT }], lookup: (e) => { seen.push(e); return lookups.matched!; } });
  await runQueueCheck(q.ports);
  assert.deepEqual(seen, ["sam.second@harborlight.invalid"], "trimmed + lowercased before lookup");
  assert.deepEqual(q.creates, ["c-e1"]);
});

test("queue: an email-only request is held when the email is on several customers, or cannot be found", async () => {
  for (const [k, re] of [["choices", /more than one Printavo customer.*Customer: line/], ["none", /profile must be created first; the Hub did not create one/], ["stale", /not a confirmed no-match/]] as const) {
    const q = queuePorts({ comments: [{ id: `c-${k}`, text: EMAIL_TEXT }], lookup: () => lookups[k]! });
    await runQueueCheck(q.ports);
    const row = q.claimed.get(`c-${k}`) as QueueRowUpdate;
    assert.equal(row.status, "held", k);
    assert.match(row.reason!, re);
    assert.match(row.reason!, /Nothing was created/);
    assert.deepEqual(q.creates, []);
  }
});

test("queue: a Customer line picks the right customer when the email is on several", async () => {
  const text = EMAIL_TEXT.replace("Email:", "Customer: Harbor Light Running Co\nEmail:");
  const q = queuePorts({ comments: [{ id: "c-n", text }], lookup: () => lookups.choices! });
  await runQueueCheck(q.ports);
  assert.deepEqual(q.creates, ["c-n"]);
});

test("queue: a named customer that differs from the email's customer is used, with a note", async () => {
  const text = EMAIL_TEXT.replace("Email:", "Customer: Acme Soccer Club\nEmail:");
  const q = queuePorts({ comments: [{ id: "c-x", text }], lookup: () => lookups.matched! });
  await runQueueCheck(q.ports);
  const row = q.claimed.get("c-x") as QueueRowUpdate;
  assert.equal(row.status, "created");
  assert.equal(row.customerLabel, "Acme Soccer Club");
  assert.match(row.reason!, /the named customer was used/);
});

test("queue: Customer only, Contact only, or an unfound email plus a Customer line each create the quote", async () => {
  const customerOnly = COMMENT_TEXT.replace("\nContact: Pat Rivera", "");
  const contactOnly = COMMENT_TEXT.replace("Customer: Acme Soccer Club\n", "");
  const emailMiss = COMMENT_TEXT.replace("Contact: Pat Rivera", "Email: nobody@nowhere.invalid");
  const wrongContact = COMMENT_TEXT.replace("Pat Rivera", "Lee Someone");
  const q = queuePorts({ comments: [
    { id: "c-cust", text: customerOnly, at: "2026-12-07T14:00:00Z" },
    { id: "c-cont", text: `${contactOnly}\nRepeat: yes`, at: "2026-12-07T14:10:00Z" },
    { id: "c-miss", text: `${emailMiss}\nRepeat: yes`, at: "2026-12-07T14:20:00Z" },
    { id: "c-wc", text: `${wrongContact}\nRepeat: yes`, at: "2026-12-07T14:30:00Z" },
  ], lookup: () => lookups.none! });
  await runQueueCheck(q.ports);
  assert.deepEqual(q.creates, ["c-cust", "c-cont", "c-miss", "c-wc"]);
  assert.match((q.claimed.get("c-miss") as QueueRowUpdate).reason!, /Email not used/);
  assert.match((q.claimed.get("c-wc") as QueueRowUpdate).reason!, /primary contact Pat Rivera was used/);
  const unknown = queuePorts({ comments: [{ id: "c-u", text: COMMENT_TEXT.replace("Customer: Acme Soccer Club\nContact: Pat Rivera", "Contact: Nobody Known") }] });
  await runQueueCheck(unknown.ports);
  assert.equal((unknown.claimed.get("c-u") as QueueRowUpdate).status, "held", "nothing findable in Printavo");
});

test("AI reading: any one of customer, contact or email is enough; none is held", () => {
  const noContact = verifyAiReading(ODD_WORDING, { ...GOOD_READING, contact: null }, new Date(NOW), parseProductionDue);
  assert.ok("canonical" in noContact && !/Contact:/.test(noContact.canonical) && /^Customer: Acme Soccer Club\nJob:/.test(noContact.canonical));
  const none = verifyAiReading(ODD_WORDING, { ...GOOD_READING, customer: null, contact: null }, new Date(NOW), parseProductionDue);
  assert.match((none as { problem: string }).problem, /no customer, contact or email/);
});

// ── Minimum request: customer + style + color + sizes (Tyler, 2026-12-10) ──
import { businessDaysOut } from "../src/lib/quoteIntake/quoteQueue";
const MINIMAL = "Customer: Acme Soccer Club\nStyle: Sport-Tek ST350\nColor: Maroon\nSizes: M 20, L 30";

test("minimum request: job TBD, due 14 business days out, no imprint, each default noted", () => {
  const p = parseQueueComment(MINIMAL, new Date(NOW));
  assert.deepEqual(p.problems, []);
  assert.equal(p.input!.nickname, "TBD");
  assert.equal(p.input!.customerDueDate, businessDaysOut(new Date(NOW), 14));
  assert.deepEqual(p.input!.decorations, []);
  assert.equal(p.input!.notes!.length, 3);
  assert.match(p.input!.notes!.join(" "), /nickname set to "TBD".*14 business days.*No decoration given/);
});

test("business days skip weekends (Thu Dec 10 2026 + 14 = Wed Dec 30)", () => {
  assert.equal(businessDaysOut(new Date("2026-12-10T15:00:00Z"), 14), "2026-12-30");
  assert.equal(businessDaysOut(new Date("2026-12-12T15:00:00Z"), 1), "2026-12-14", "Saturday → Monday");
  assert.equal(businessDaysOut(new Date("2026-12-11T04:30:00Z"), 1), "2026-12-11", "late Dec 10 in New York counts from Dec 10");
});

test("minimum request: an incomplete decoration adds no imprint and keeps the words as a note", () => {
  const p = parseQueueComment(`${MINIMAL}\nDecoration: Front, screen print`, new Date(NOW));
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.input!.decorations, []);
  assert.match(p.input!.notes!.join(" "), /no imprint was added. As written: .*screen print/i);
  const full = parseQueueComment(`${MINIMAL}\nDecoration: Front, screen print, 2 colors\nJob: Spring\nDue: Dec 18 2026`, new Date(NOW));
  assert.equal(full.input!.decorations.length, 1);
  assert.equal(full.input!.notes, undefined);
  assert.ok(parseQueueComment("Customer: Acme Soccer Club\nStyle: ST350\nSizes: M 2", new Date(NOW)).problems.some((x) => /Color/.test(x)), "color is still required");
});

test("minimum request: the queue creates the quote and the result lists the defaults", async () => {
  const q = queuePorts({ comments: [{ id: "c-min", text: MINIMAL }] });
  await runQueueCheck(q.ports);
  const row = q.claimed.get("c-min") as QueueRowUpdate;
  assert.equal(row.status, "created", row.reason ?? "");
  assert.match(row.reason!, /TBD.*business days.*No decoration/);
});

test("minimum request: the create path accepts zero decorations and puts the notes on the production note", async () => {
  const h = harness({ env: QUEUE_ENV });
  const parsed = parseQueueComment(MINIMAL, new Date(NOW));
  const input = { ...parsed.input!, requestRef: "queue:c-min", customer: { printavoCustomerId: SELECTED.customerId, name: SELECTED.companyName }, contact: { printavoContactId: SELECTED.contactId!, name: SELECTED.contactName! } };
  const out = await createFromQueueComment(h.deps, { commentId: "c-min", conversationId: VOICE_QUOTE_QUEUE.conversationId, ownerUserId: "u-tyler", input, selected: SELECTED });
  assert.equal(out.outcome, "created");
  assert.equal(h.calls.write.length, 1);
});

test("AI reading: style, color and sizes are enough; partial decoration becomes an imprint note", () => {
  const r = verifyAiReading(ODD_WORDING, { ...GOOD_READING, job: null, customerDueText: null, decoration: { location: "front", method: null, colorCountText: null, inks: [] } }, new Date(NOW), parseProductionDue);
  assert.ok("canonical" in r, JSON.stringify(r));
  assert.doesNotMatch(r.canonical, /Job:|Due:|Decoration:/);
  assert.match(r.canonical, /Imprint note: front/);
  const p = parseQueueComment(r.canonical, new Date(NOW));
  assert.deepEqual(p.problems, []);
  assert.equal(p.input!.nickname, "TBD");
  assert.match(p.input!.notes!.join(" "), /As written: front/);
  assert.match((verifyAiReading(ODD_WORDING, { ...GOOD_READING, color: null }, new Date(NOW), parseProductionDue) as { problem: string }).problem, /no color/);
});

// ── Result email (Tyler, 2026-12-10) ───────────────────────────────────────

test("result email: one per processed request to the submitter; ignored comments get none; send failures change nothing", async () => {
  const q = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Breezy Quote Queue", comments: [{ id: "b-ok", at: "2026-12-07T14:00:00Z" }, { id: "b-held", text: "Customer: Acme Soccer Club" }, { id: "b-dot", author: "u-dot" }], notifyThrows: true });
  await runQueueCheck(q.ports, BREEZY_QUOTE_QUEUE);
  assert.deepEqual(q.notices.map((n) => [n.commentId, n.outcome.status, n.to]), [["b-ok", "created", "tyler@mintprintworks.com"], ["b-held", "held", "tyler@mintprintworks.com"]]);
  assert.equal((q.claimed.get("b-ok") as QueueRowUpdate).status, "created");
  assert.deepEqual(q.creates, ["b-ok"]);
  const again = await runQueueCheck(q.ports, BREEZY_QUOTE_QUEUE);
  assert.equal(again.processed.length, 0);
  assert.equal(q.notices.length, 2, "never re-sent");
});

test("result email: title, Missive link, summary, result and the Printavo link only on success", async () => {
  const q = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Breezy Quote Queue", comments: [{ id: "b-ok", at: "2026-12-07T14:00:00Z" }, { id: "b-held", text: "Customer: Acme Soccer Club" }] });
  await runQueueCheck(q.ports, BREEZY_QUOTE_QUEUE);
  const ok = buildQueueNoticeEmail(q.notices[0]!, "Hub <noreply@x.invalid>");
  assert.equal(ok.subject, "Breezy Quote- Acme Soccer Club");
  assert.match(ok.text, /Success: unsent quote created in Printavo/);
  assert.match(ok.text, new RegExp(`https://mail\\.missiveapp\\.com/#inbox/conversations/${BREEZY_QUOTE_QUEUE.conversationId}`));
  assert.match(ok.text, /Printavo: https:\/\/www\.printavo\.com\/invoices\/40001/);
  assert.match(ok.text, /Style: Sport-Tek ST350/);
  assert.match(ok.html, /Open quote #40001 in Printavo/);
  const held = buildQueueNoticeEmail(q.notices[1]!, "Hub <noreply@x.invalid>");
  assert.equal(held.subject, "Breezy Quote- Acme Soccer Club");
  assert.match(held.text, /Not created: held/);
  assert.match(held.text, /Reason: .*Missing: Color/);
  assert.doesNotMatch(held.text, /printavo\.com/);
});

// ── Breezy Quote Queue (added to the watch list 2026-12-10) ────────────────

test("watch list: exactly the Voice and Breezy queue conversations, distinct ids and state rows", () => {
  assert.deepEqual(QUOTE_QUEUES.map((q) => q.subject), ["Voice Quote Queue", "Breezy Quote Queue"]);
  assert.equal(new Set(QUOTE_QUEUES.map((q) => q.conversationId)).size, 2);
  assert.equal(new Set(QUOTE_QUEUES.map((q) => q.stateId)).size, 2);
});

test("breezy queue: Tyler's comment and a post each create one quote, recorded on that conversation", async () => {
  const q = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Breezy Quote Queue", comments: [{ id: "b-1" }], posts: [{ id: "b-2", text: `${COMMENT_TEXT}\nRepeat: yes` }] });
  const r = await runQueueCheck(q.ports, BREEZY_QUOTE_QUEUE);
  assert.equal(r.ran, true);
  assert.deepEqual(q.creates, ["b-1", "b-2"]);
});

test("breezy queue: wrong title, missing label, or the other queue's conversation process nothing", async () => {
  const wrongTitle = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Voice Quote Queue", comments: [{ id: "b-1" }] });
  assert.match((await runQueueCheck(wrongTitle.ports, BREEZY_QUOTE_QUEUE)).message, /not "Breezy Quote Queue"/);
  const noLabel = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Breezy Quote Queue", labels: [], comments: [{ id: "b-1" }] });
  assert.match((await runQueueCheck(noLabel.ports, BREEZY_QUOTE_QUEUE)).message, /Breezy Quote Queue no longer carries the TyroneQuote label/);
  const otherConv = queuePorts({ subject: "Breezy Quote Queue", comments: [{ id: "b-1" }] });
  assert.match((await runQueueCheck(otherConv.ports, BREEZY_QUOTE_QUEUE)).message, /could not be read/);
  const strayComment = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Breezy Quote Queue", commentConvId: VOICE_QUOTE_QUEUE.conversationId, comments: [{ id: "v-1" }] });
  await runQueueCheck(strayComment.ports, BREEZY_QUOTE_QUEUE);
  for (const x of [wrongTitle, noLabel, otherConv, strayComment]) assert.deepEqual(x.creates, []);
});

test("breezy queue: other people's comments are ignored and old comments are never read", async () => {
  const q = queuePorts({ convId: BREEZY_QUOTE_QUEUE.conversationId, subject: "Breezy Quote Queue", comments: [{ id: "old", at: "2026-12-07T11:00:00Z" }, { id: "dot", author: "u-dot" }] });
  await runQueueCheck(q.ports, BREEZY_QUOTE_QUEUE);
  assert.equal(q.claimed.has("old"), false);
  assert.equal((q.claimed.get("dot") as QueueRowUpdate).status, "ignored");
  assert.deepEqual(q.creates, []);
});
