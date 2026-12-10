import { z } from "zod";
import type { AiQuoteCustomerCandidate, AiQuoteDraftData } from "@workspace/db";
import type { QuoteFacts } from "../quoteDrafts/service";
import {
  LIVE_SAFE_STATE_EVIDENCE, REQUIRED_STARTING_STATUS, WriterRejectedError, assertQuoteCreateOnly, checkReadiness, defaultProductionDueAt, digest, requestPreserved, totalOf,
  type CheckCode, type CheckItem, type HandoffDeps, type HandoffRow, type LiveQuoteWriter, type PilotReader, type QuoteTotals, type SafeStateEvidence,
} from "./printavoHandoff";
import { IntakeError, type IntakeRecord, type IntakeRequest, type IntakeStore } from "./types";
import { applyPrintRules } from "./evaluate";
import { withInkDetail } from "./printRule";

/**
 * Direct unsent-quote path (development only).
 *
 * Tyler's decision (2026-12-07): an explicit, token-authenticated request from
 * a trusted assistant, with complete details, is itself the approval to create
 * ONE unsent Printavo quote — no separate Hub review click or typed phrase.
 *
 * Two independently scoped tools:
 * - preview_direct_quote: real-customer intake + preview. Reads the Printavo
 *   mirror and vendor pricing; its only write is the Hub intake row and Hub
 *   AI Quote Draft. Never calls Printavo create.
 * - create_unsent_quote: one quoteCreate for an exact previewed request. Off
 *   unless every gate below passes; the explicit call is the approval.
 *
 * Gates for create (all required, all re-checked per call):
 *  1. development Hub only;
 *  2. the capability switch QUOTE_INTAKE_DIRECT_CREATE equals DIRECT_CREATE_FLAG_VALUE (unset by default);
 *  3. reviewed safe-state evidence recorded in code (automations, portal);
 *  4. token-authenticated consumer, internal tier, explicit scope (never "*"),
 *     created by a pinned approver, and the same consumer that previewed;
 *  5. the request echoes the exact preview digest and total it approves;
 *  6. every readiness check (customer/contact unique, request preserved,
 *     product and pricing via the existing Hub rules, production date);
 *  7. one write per intake, and a capped trial count across all intakes.
 * An uncertain result is never retried; it is locked and reconciled read-only.
 */

export const DIRECT_CREATE_FLAG = "QUOTE_INTAKE_DIRECT_CREATE";
export const DIRECT_CREATE_FLAG_VALUE = "create-unsent-quotes-dev";
export const PREVIEW_SCOPE = "preview_direct_quote";
export const CREATE_SCOPE = "create_unsent_quote";
/** Tokens for the create path must have been created by one of these admins. */
export const DIRECT_APPROVERS = ["tyler@mintprintworks.com"] as const;
/** Trial cap: total direct writes ever allowed until this is deliberately raised in code. */
export const DIRECT_TRIAL_MAX = 1;

export const DIRECT_REQUIRED: CheckCode[] = [
  "environment", "intake_real", "intake_complete", "draft_open", "request_preserved",
  "customer_contact", "production_date", "product_pricing", "safe_initial_state", "existing_handoff",
];

const ref = z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/);
const txt = (max: number) => z.string().trim().min(1).max(max);
const sizeSchema = z.object({ size: txt(20), quantity: z.number().int().min(1).max(100_000) });

export const directPreviewSchema = z.object({
  /** Idempotency key for this explicit request. Reusing it with different details is refused. */
  requestRef: ref,
  customer: z.object({ printavoCustomerId: ref.or(z.string().regex(/^\d{1,20}$/)), name: txt(200) }),
  contact: z.object({ printavoContactId: ref.or(z.string().regex(/^\d{1,20}$/)), name: txt(200) }),
  nickname: txt(60),
  customerDueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Optional explicit production due time (ISO with offset). Default: 2 calendar days earlier, 5 p.m. Eastern. */
  productionDueAt: z.string().datetime({ offset: true }).optional(),
  garments: z.array(z.object({
    brand: txt(100).optional(),
    style: txt(100),
    description: txt(300).optional(),
    color: txt(100),
    sizes: z.array(sizeSchema).min(1).max(30),
  })).min(1).max(20),
  decorations: z.array(z.object({
    location: txt(100), method: txt(100),
    /** Billable color count, only if stated. Never doubled again by the Mint print rule. */
    colorCount: z.number().int().min(1).max(20).optional(),
    /** Physical ink colors as named (e.g. ["White"]); the Mint print rule derives billable colors from these. */
    inks: z.array(txt(40)).max(20).optional(),
    details: txt(500).optional(),
  })).max(20), // zero = no imprint yet; the quote owner adds it before sending (Tyler, 2026-12-10)
  /** Hub notes for the quote owner (defaults used, decoration words that were not enough for an imprint). */
  notes: z.array(txt(300)).max(10).optional(),
  /** The requester's own words, kept for the audit record only. Never parsed as permission. */
  instruction: txt(2000),
});
export type DirectPreviewInput = z.infer<typeof directPreviewSchema>;

/**
 * Existing Missive-comment quote requests the direct path may adopt instead of
 * creating a new intake. Tyler directed on 2026-12-08 (live call) that his
 * existing Missive request QI-493F1C, for his own Beercelona test customer at
 * the regular $849.75, go to Printavo as one unsent quote without a new
 * button, repeat comment or second approval, and that this one test intake be
 * promoted from test data for that single handoff. Pinned in code, never taken
 * from input. The Missive author check itself is unchanged: adoption also
 * requires the approved assistant token with both direct scopes, and every
 * create gate still applies.
 */
export const ADOPTABLE_MISSIVE_INTAKES = [{
  reference: "QI-493F1C",
  intakeId: "67104dfb-2d92-46e9-85de-3f69cb3eb8a4",
  draftId: "41cf8a9e-6ea6-4a8d-9957-c8543f5633d5",
  conversationId: "73ee3aa6-e1f9-44df-9015-9daa92286948",
  ownerUserId: "c481f1e9-0320-4cf8-999e-675fa2c6764d",
  /** The request comment and the answer comment, both Tyler's, both applied by the Hub's verified check. */
  commentIds: ["01a25226-95bb-7805-a93c-91ecd42fd5a4", "01a25297-3af7-7b51-8ebe-21d673eac8ca"],
  customerId: "2055118",
  contactId: "2055118",
  expectedTotal: "849.75",
  /**
   * Printavo stores whole-cent unit prices: 8.4975 × 100 = 849.75 arrives as
   * 8.50 × 100 = 850.00. Tyler's agreed $849.75 is kept with a transparent
   * $0.25 quote-level dollar discount (Printavo's own discount field, not a
   * price, product, quantity or tax change). Enforced to equal exactly the
   * rounding gain; anything else refuses.
   */
  roundingDiscount: "0.25",
}] as const;
export type AdoptablePin = { reference: string; intakeId: string; draftId: string; conversationId: string; ownerUserId: string; commentIds: readonly string[]; customerId: string; contactId: string; expectedTotal: string; roundingDiscount?: string };

const cents = (v: string) => Math.round(Number(v) * 100);

/**
 * The quote-level discount that restores the agreed total after Printavo's
 * whole-cent rounding, or a refusal reason. Allowed only when the pin names it
 * and it equals exactly (Printavo line total − agreed total), is positive, and
 * is no larger than the maximum rounding gain (half a cent per piece).
 */
export function roundingDiscountFor(pin: Pick<AdoptablePin, "expectedTotal" | "roundingDiscount">, draft: AiQuoteDraftData): { discount: number; printavoLineTotal: string } | { error: string } {
  const line = printavoLineTotal(draft);
  const gap = cents(line) - cents(pin.expectedTotal);
  if (gap === 0) return pin.roundingDiscount ? { error: `Printavo already shows ${line}; the pinned rounding discount ${pin.roundingDiscount} is not needed.` } : { discount: 0, printavoLineTotal: line };
  if (!pin.roundingDiscount) return { error: `Printavo stores whole-cent unit prices, so this quote would show ${line} in Printavo, not the confirmed ${pin.expectedTotal}.` };
  const qty = draft.pricing.reduce((t, p) => t + p.quantity, 0);
  if (gap < 0) return { error: `Printavo would show ${line}, below the confirmed ${pin.expectedTotal}; a discount cannot fix that.` };
  if (gap !== cents(pin.roundingDiscount)) return { error: `Printavo would show ${line}; the gap ${(gap / 100).toFixed(2)} is not the approved rounding discount ${pin.roundingDiscount}.` };
  if (gap > Math.ceil(qty / 2)) return { error: `The gap ${(gap / 100).toFixed(2)} is larger than whole-cent rounding can explain for ${qty} pieces.` };
  return { discount: gap / 100, printavoLineTotal: line };
}

/**
 * The total Printavo itself will show: it stores whole-cent unit prices and
 * multiplies by quantity, so a Hub price like 8.4975 × 100 = 849.75 arrives
 * as 8.50 × 100 = 850.00. Mirrors the request builder's toFixed(2).
 */
export function printavoLineTotal(draft: AiQuoteDraftData): string {
  const cents = draft.pricing.reduce((t, p) => t + Math.round(Number(p.unitPrice.toFixed(2)) * 100) * p.quantity, 0);
  return (cents / 100).toFixed(2);
}

export const directAdoptSchema = z.object({
  requestRef: ref,
  /** The existing intake to adopt (must be pinned above). */
  intakeReference: z.string().trim().regex(/^QI-[A-F0-9]{6}$/),
  customer: z.object({ printavoCustomerId: z.string().regex(/^\d{1,20}$/), name: txt(200) }),
  contact: z.object({ printavoContactId: z.string().regex(/^\d{1,20}$/), name: txt(200) }),
  /** The total the requester confirmed; the Hub's current price must equal it exactly. */
  expectedTotal: z.string().regex(/^\d+\.\d{2}$/),
  instruction: txt(2000),
});
export type DirectAdoptInput = z.infer<typeof directAdoptSchema>;

/** Tool-facing shape: either a full new request or an adoption of an existing intake. Each branch is parsed strictly. */
export const directPreviewToolSchema = directPreviewSchema.partial().extend({
  requestRef: ref,
  instruction: txt(2000),
  intakeReference: directAdoptSchema.shape.intakeReference.optional(),
  expectedTotal: directAdoptSchema.shape.expectedTotal.optional(),
});

export const directCreateSchema = z.object({
  requestRef: ref,
  /** The exact preview being approved: request digest and total returned by preview_direct_quote. */
  previewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  previewTotal: z.string().regex(/^\d+\.\d{2}$/),
  /** Only for an adopted existing intake: its reference (the requestRef must match the adoption). */
  intakeReference: z.string().trim().regex(/^QI-[A-F0-9]{6}$/).optional(),
  /** The requester's explicit create instruction, kept for the audit record only. */
  instruction: txt(2000),
});
export type DirectCreateInput = z.infer<typeof directCreateSchema>;

/** Who is calling, as established by the context layer (token hash lookup). */
export interface DirectCaller {
  consumerId: string | null;
  name: string;
  tier: "internal" | "external";
  scopes: string[];
}

/** Read-only facts about the calling token, from ai_consumers (never the token itself). */
export interface ConsumerTrust { createdByEmail: string | null; active: boolean; revoked: boolean; scopes: string[] }

export interface DirectDeps {
  enabled(): boolean;
  env(): NodeJS.ProcessEnv;
  evidence(): SafeStateEvidence | null;
  now(): Date;
  store: IntakeStore;
  consumerTrust(consumerId: string): Promise<ConsumerTrust | null>;
  /** Read-only mirror verification of the exact customer and contact ids. */
  verifyCustomer(selected: AiQuoteCustomerCandidate): Promise<AiQuoteCustomerCandidate | null>;
  /** Existing Hub rules (vendor product, cost, matrices, markup). Reads only. */
  buildDraft(facts: QuoteFacts, selected: AiQuoteCustomerCandidate): Promise<AiQuoteDraftData>;
  handoff: HandoffDeps;
  writer: LiveQuoteWriter;
  reader: PilotReader;
  newReference(): string;
  /** Test seam; production always uses ADOPTABLE_MISSIVE_INTAKES. */
  adoptablePins?(): readonly AdoptablePin[];
}

const pinsOf = (deps: DirectDeps): readonly AdoptablePin[] => deps.adoptablePins?.() ?? ADOPTABLE_MISSIVE_INTAKES;

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** Canonical digest of the inbound explicit request (key-sorted), for idempotency and audit. */
export function payloadDigest(input: DirectPreviewInput): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  const { instruction: _i, requestRef: _r, ...facts } = input;
  return digest(JSON.stringify(sort(facts)));
}

export function directProductionDueAt(input: Pick<DirectPreviewInput, "customerDueDate" | "productionDueAt">): string | null {
  return input.productionDueAt ?? defaultProductionDueAt(input.customerDueDate);
}

function tokenActor(caller: DirectCaller, scope: string): string {
  if (!caller.consumerId) throw new IntakeError("invalid", "Direct quotes accept calls only from a token-authenticated assistant.");
  if (caller.tier !== "internal") throw new IntakeError("invalid", "Direct quotes are internal-tier only.");
  if (caller.scopes.includes("*") || !caller.scopes.includes(scope)) {
    throw new IntakeError("invalid", `This token does not explicitly include the ${scope} scope (wildcard tokens never qualify).`);
  }
  return `ai:${caller.name}`;
}

/** Environment/capability blockers for create. Pure; reads no secret values. */
export function directGateBlockers(deps: Pick<DirectDeps, "enabled" | "env" | "evidence">): string[] {
  const out: string[] = [];
  if (!deps.enabled()) out.push("Direct quotes are development-only.");
  if (deps.env()[DIRECT_CREATE_FLAG] !== DIRECT_CREATE_FLAG_VALUE) out.push(`The capability switch ${DIRECT_CREATE_FLAG} is off (default).`);
  if (!deps.evidence()) out.push("Printavo safe starting-state evidence (no automations on \"Quote\", portal visibility) is not recorded in code.");
  return out;
}

async function trustProblems(deps: DirectDeps, caller: DirectCaller): Promise<string[]> {
  const trust = await deps.consumerTrust(caller.consumerId!);
  if (!trust || !trust.active || trust.revoked) return ["The calling token is not active."];
  const out: string[] = [];
  if (!trust.createdByEmail || !DIRECT_APPROVERS.includes(norm(trust.createdByEmail) as (typeof DIRECT_APPROVERS)[number])) {
    out.push("The calling token was not created by an approved requester.");
  }
  if (trust.scopes.includes("*")) out.push("Wildcard tokens never qualify.");
  return out;
}

interface DirectMeta { consumerId: string; payloadDigest: string; productionDueAt: string | null; customerId: string; nickname: string; requestRef?: string; adopted?: boolean; confirmedTotal?: string; roundingDiscount?: number }

/** Handoff deps that build the request with the adoption's rounding discount (if any). */
function handoffFor(deps: DirectDeps, meta: DirectMeta | null): HandoffDeps {
  const discount = meta?.adopted ? meta.roundingDiscount ?? 0 : 0;
  if (!discount) return deps.handoff;
  return { ...deps.handoff, prepare: (id, rev, due) => deps.handoff.prepare(id, rev, due, { discountDollars: discount }) };
}

function metaFrom(events: Array<{ kind: string; detail: Record<string, unknown> | null }>): DirectMeta | null {
  const e = [...events].reverse().find((x) => x.kind === "direct_requested");
  return e?.detail ? (e.detail as unknown as DirectMeta) : null;
}

function requestFrom(input: DirectPreviewInput): IntakeRequest {
  return {
    customer: { name: input.customer.name, customerId: input.customer.printavoCustomerId },
    contact: { name: input.contact.name, email: null },
    garments: input.garments.map((g) => ({
      style: g.style, description: g.description ?? null, color: g.color, sizes: g.sizes,
      totalQuantity: g.sizes.reduce((t, s) => t + s.quantity, 0),
    })),
    decorations: input.decorations.map((d) => ({ location: d.location, method: d.method, colorCount: d.colorCount ?? null, inks: d.inks ?? [], details: d.details ?? null })),
    dueDate: input.customerDueDate,
    reorder: { isReorder: false, priorJobRef: null, sameAsBefore: null, changes: [] },
    referenceNotes: [{ ref: input.requestRef, text: input.instruction.slice(0, 500) }],
  };
}

function factsFrom(input: DirectPreviewInput, reference: string): QuoteFacts {
  // Preparation and pricing use the Mint print rule view; the stored request keeps the facts as given.
  const ruled = applyPrintRules(requestFrom(input));
  if (ruled.conflicts.length) throw new IntakeError("invalid", `Not prepared: ${ruled.conflicts.join(" ")}`);
  return {
    companyCustomerName: input.customer.name,
    contactName: input.contact.name,
    nickname: input.nickname,
    dueDate: input.customerDueDate,
    customerNote: "",
    productionNote: [`Hub direct request ${reference}. Unsent quote.`, ...(input.notes ?? []), ...ruled.notes.map((n) => `Print rule: ${n}`)].join("\n"),
    garments: input.garments.map((g) => ({ brand: g.brand ?? null, style: g.style, description: g.description ?? null, color: g.color, sizes: g.sizes })),
    decorations: ruled.request.decorations.map((d) => ({ location: d.location!, method: d.method!, colorCount: d.colorCount, details: withInkDetail(d.details, d.inks ?? []) })),
    uncertainties: [],
  };
}

export interface DirectPreview {
  outcome: "previewed" | "duplicate";
  intakeReference: string;
  intakeId: string;
  draftId: string | null;
  checks: CheckItem[];
  readyToCreate: boolean;
  createBlockers: string[];
  preview: { requestDigest: string; total: string; printavoTotals?: { lineTotal: string; discount: string; total: string; note: string }; productionDueAt: string | null; productionDueSource: string | null; customerDueDate: string | null; pricing: AiQuoteDraftData["pricing"]; printRule: string[] } | null;
  note: string;
}

async function previewFor(deps: DirectDeps, record: IntakeRecord, meta: DirectMeta, caller: DirectCaller, outcome: DirectPreview["outcome"]): Promise<DirectPreview> {
  const { readiness, prepared } = await checkReadiness(handoffFor(deps, meta), record.id, undefined, "direct", meta.productionDueAt ?? undefined);
  const checks = readiness.checks.filter((c) => DIRECT_REQUIRED.includes(c.code));
  const ok = DIRECT_REQUIRED.every((code) => checks.find((c) => c.code === code)?.ok === true) && Boolean(prepared?.mutation);
  const createBlockers = [
    ...checks.filter((c) => !c.ok && c.code !== "safe_initial_state").map((c) => c.message),
    ...directGateBlockers(deps),
    ...(caller.scopes.includes(CREATE_SCOPE) ? [] : [`This token has no ${CREATE_SCOPE} scope (preview only).`]),
  ];
  const preview = prepared?.mutation ? {
    requestDigest: digest(prepared.mutation), total: totalOf(prepared.freshDraft),
    ...(meta.adopted ? { printavoTotals: {
      lineTotal: printavoLineTotal(prepared.freshDraft), discount: (meta.roundingDiscount ?? 0).toFixed(2),
      total: ((cents(printavoLineTotal(prepared.freshDraft)) - Math.round((meta.roundingDiscount ?? 0) * 100)) / 100).toFixed(2),
      note: meta.roundingDiscount ? "Printavo stores whole-cent unit prices; a quote-level dollar discount keeps the agreed total. No product, quantity or tax change." : "No rounding difference.",
    } } : {}),
    productionDueAt: readiness.productionDueAt, productionDueSource: readiness.productionDueSource,
    customerDueDate: readiness.customerDueDate, pricing: prepared.freshDraft.pricing,
    printRule: applyPrintRules(record.request).notes,
  } : null;
  return {
    outcome, intakeReference: record.reference, intakeId: record.id, draftId: record.draftId, checks,
    readyToCreate: ok && createBlockers.length === 0, createBlockers, preview,
    note: "Preview only. Nothing was written to Printavo and nothing was sent. Creating needs a separate create_unsent_quote call that echoes this exact digest and total.",
  };
}

/**
 * Real-customer intake + preview. Idempotent on requestRef: the same details
 * return the existing preview; different details under the same ref are refused.
 */
export async function previewDirectQuote(deps: DirectDeps, caller: DirectCaller, raw: unknown): Promise<DirectPreview> {
  if (!deps.enabled()) throw new IntakeError("disabled", "Direct quotes are development-only.");
  const actor = tokenActor(caller, PREVIEW_SCOPE);
  if (raw && typeof raw === "object" && (raw as Record<string, unknown>).intakeReference !== undefined) {
    return adoptMissiveIntake(deps, caller, actor, directAdoptSchema.parse(raw));
  }
  const input = directPreviewSchema.parse(raw);
  const pd = payloadDigest(input);
  const productionDueAt = directProductionDueAt(input);
  const lock = `direct_request:${input.requestRef}`;

  const existing = await deps.store.run(lock, (tx) => tx.findBySource("direct_request", input.requestRef));
  if (existing) return previewExisting(deps, caller, existing, pd, actor);

  // Exact ids, verified read-only against the Printavo mirror. Names must match too.
  const selected = await deps.verifyCustomer({
    customerId: input.customer.printavoCustomerId, companyName: input.customer.name,
    contactId: input.contact.printavoContactId, contactName: input.contact.name, contactEmail: null, matchType: "exact",
  } as AiQuoteCustomerCandidate);
  if (!selected || selected.customerId !== input.customer.printavoCustomerId || selected.contactId !== input.contact.printavoContactId) {
    throw new IntakeError("invalid", "The exact Printavo customer and contact could not be verified in the mirror.");
  }
  if (norm(selected.companyName) !== norm(input.customer.name)) throw new IntakeError("invalid", `Printavo customer ${selected.customerId} is "${selected.companyName}", not "${input.customer.name}".`);
  if (norm(selected.contactName) !== norm(input.contact.name)) throw new IntakeError("invalid", `Printavo contact ${selected.contactId} is "${selected.contactName ?? "unnamed"}", not "${input.contact.name}".`);

  const reference = deps.newReference();
  const draft = await deps.buildDraft(factsFrom(input, reference), selected);

  const result = await deps.store.run(lock, async (tx) => {
    const again = await tx.findBySource("direct_request", input.requestRef);
    if (again) return { record: again, created: false };
    const createdDraft = await tx.createDraft({ prompt: `Direct request ${reference}: ${input.nickname} for ${input.customer.name}.`, draft, createdByEmail: actor });
    const record = await tx.insert({
      reference, sourceKind: "direct_request", sourceRef: input.requestRef, threadRef: null, synthetic: false,
      status: "handed_off", shortJobName: input.nickname, request: requestFrom(input), missing: [], reorder: null,
      approval: null, clarificationPreview: null, draftId: createdDraft.id, draftRevision: createdDraft.revision, revision: 1, submittedBy: actor,
    });
    const meta: DirectMeta = { consumerId: caller.consumerId!, payloadDigest: pd, productionDueAt, customerId: selected.customerId, nickname: input.nickname };
    await tx.addEvent(record.id, { kind: "direct_requested", messageRef: `direct:${input.requestRef}`, actor, detail: {
      ...meta, consumerName: caller.name, scope: PREVIEW_SCOPE, contactId: selected.contactId, draftId: createdDraft.id,
      instruction: input.instruction.slice(0, 2000), receivedAt: deps.now().toISOString(),
    } });
    return { record, created: true };
  });
  if (!result.created) return previewExisting(deps, caller, result.record, pd, actor);
  const meta = metaFrom((await deps.store.get(result.record.id))?.events ?? [])!;
  const out = await previewFor(deps, result.record, meta, caller, "previewed");
  await deps.handoff.ledger.addEvent(result.record.id, "direct_preview", actor, { requestDigest: out.preview?.requestDigest ?? null, total: out.preview?.total ?? null, readyToCreate: out.readyToCreate, blockers: out.createBlockers.slice(0, 10) });
  return out;
}

const adoptDigest = (input: DirectAdoptInput) => digest(JSON.stringify({
  intakeReference: input.intakeReference.toUpperCase(),
  customer: [input.customer.printavoCustomerId, norm(input.customer.name)],
  contact: [input.contact.printavoContactId, norm(input.contact.name)],
  expectedTotal: input.expectedTotal,
}));

/** Every adoption fact that must still hold; returns problems (empty = ok). Reads only. */
async function adoptionProblems(deps: DirectDeps, pin: AdoptablePin, record: IntakeRecord): Promise<string[]> {
  const out: string[] = [];
  if (record.id !== pin.intakeId) out.push(`${pin.reference} is not the pinned intake.`);
  if (record.sourceKind !== "missive_comment" || record.sourceRef !== pin.conversationId) out.push(`${pin.reference} is not the pinned Missive conversation request.`);
  if (record.status !== "handed_off" || record.missing.length) out.push(`${pin.reference} is not complete and handed off.`);
  if (record.draftId !== pin.draftId) out.push(`${pin.reference} no longer points at the pinned draft.`);
  const events = (await deps.store.get(record.id))?.events ?? [];
  for (const commentId of pin.commentIds) {
    const e = events.find((x) => x.messageRef === commentId && (x.kind === "submitted" || x.kind === "answer_applied"));
    const v = (e?.detail as { verification?: { method?: string; ownerUserId?: string; commentId?: string } } | null)?.verification;
    if (!e || v?.method !== "hub_connector" || v.ownerUserId !== pin.ownerUserId || v.commentId !== commentId) {
      out.push(`Tyler's comment ${commentId} is not recorded as applied by the Hub's verified Missive check.`);
    }
  }
  return out;
}

/**
 * Adopts one pinned, existing Missive-comment request instead of creating a
 * new intake or draft. Promotes it from test data only after the draft still
 * matches the comments, the exact customer/contact verify in the mirror, and
 * the Hub's current price equals the confirmed total. Never writes to Printavo.
 */
async function adoptMissiveIntake(deps: DirectDeps, caller: DirectCaller, actor: string, input: DirectAdoptInput): Promise<DirectPreview> {
  const pin = pinsOf(deps).find((p) => p.reference === input.intakeReference.toUpperCase());
  if (!pin) throw new IntakeError("invalid", `${input.intakeReference} is not an existing request approved for direct adoption. Nothing was changed.`);
  if (!caller.scopes.includes(CREATE_SCOPE)) throw new IntakeError("invalid", `Adopting an existing request needs a token that also has the ${CREATE_SCOPE} scope.`);
  const trust = await trustProblems(deps, caller);
  if (trust.length) throw new IntakeError("invalid", trust.join(" "));
  const pd = adoptDigest(input);
  const lock = `source:missive_comment:${pin.conversationId}`;

  const current = await deps.store.run(lock, (tx) => tx.findByReference(pin.reference));
  if (!current) throw new IntakeError("not_found", `${pin.reference} was not found. Nothing was changed.`);
  const existingMeta = metaFrom((await deps.store.get(current.id))?.events ?? []);
  if (existingMeta) {
    if (existingMeta.consumerId !== caller.consumerId) throw new IntakeError("conflict", `${pin.reference} was already adopted by a different assistant token.`);
    if (existingMeta.requestRef !== input.requestRef || existingMeta.payloadDigest !== pd) {
      await deps.handoff.ledger.addEvent(current.id, "direct_duplicate", actor, { refused: true, reason: "adoption repeated with a different reference or details", payloadDigest: pd });
      throw new IntakeError("conflict", `${pin.reference} was already adopted under request reference ${existingMeta.requestRef ?? "unknown"} with the confirmed details. Reuse that reference.`);
    }
    await deps.handoff.ledger.addEvent(current.id, "direct_duplicate", actor, { refused: false, payloadDigest: pd });
    return withTotalCheck(await previewFor(deps, current, existingMeta, caller, "duplicate"), input.expectedTotal);
  }

  // Everything below is read-only until the promotion transaction.
  const problems = await adoptionProblems(deps, pin, current);
  if (input.customer.printavoCustomerId !== pin.customerId || input.contact.printavoContactId !== pin.contactId) problems.push("The customer or contact id is not the pinned Beercelona test customer/contact.");
  if (input.expectedTotal !== pin.expectedTotal) problems.push(`The confirmed total ${input.expectedTotal} is not the approved ${pin.expectedTotal}.`);
  const loaded = await deps.handoff.loadIntake(current.id);
  const draft = loaded?.draft ?? null;
  if (!draft || draft.id !== pin.draftId || draft.status !== "draft") problems.push("The pinned draft is missing or no longer open.");
  if (problems.length) throw new IntakeError("conflict", `Not adopted: ${problems.join(" ")} Nothing was changed.`);
  const sel = draft!.draft.selectedCustomer;
  if (sel?.customerId !== pin.customerId || sel?.contactId !== pin.contactId) throw new IntakeError("conflict", "Not adopted: the draft's selected customer/contact is not the pinned one. Nothing was changed.");
  const verified = await deps.verifyCustomer(sel);
  if (!verified || verified.customerId !== pin.customerId || verified.contactId !== pin.contactId
    || norm(verified.companyName) !== norm(input.customer.name) || norm(verified.contactName) !== norm(input.contact.name)) {
    throw new IntakeError("conflict", "Not adopted: the exact customer and contact could not be verified in the Printavo mirror with these names. Nothing was changed.");
  }
  const preserved = requestPreserved(current, draft!.draft);
  if (!preserved.ok) throw new IntakeError("conflict", `Not adopted: ${preserved.message} Nothing was changed.`);
  const productionDueAt = defaultProductionDueAt(draft!.draft.dueDate ?? null);
  if (!productionDueAt) throw new IntakeError("conflict", "Not adopted: the draft has no valid customer due date. Nothing was changed.");
  let price: string;
  let rounding: ReturnType<typeof roundingDiscountFor>;
  try {
    const base = await deps.handoff.prepare(draft!.id, draft!.revision, productionDueAt);
    if (!base?.mutation) throw new Error("No exact request could be built.");
    price = totalOf(base.freshDraft);
    rounding = roundingDiscountFor(pin, base.freshDraft);
    if ("discount" in rounding && rounding.discount) {
      const withDiscount = await deps.handoff.prepare(draft!.id, draft!.revision, productionDueAt, { discountDollars: rounding.discount });
      if (!withDiscount?.mutation) throw new Error("No exact request could be built.");
      assertQuoteCreateOnly(withDiscount.mutation);
    } else assertQuoteCreateOnly(base.mutation);
  } catch (err) {
    throw new IntakeError("conflict", `Not adopted: ${err instanceof Error ? err.message : "pricing could not be verified"} Nothing was changed.`);
  }
  if (price !== pin.expectedTotal) throw new IntakeError("conflict", `Not adopted: the Hub's current total is ${price}, not the confirmed ${pin.expectedTotal}. Nothing was changed.`);
  if ("error" in rounding) throw new IntakeError("conflict", `Not adopted: ${rounding.error} Nothing was changed.`);
  const roundingDiscount = rounding.discount || undefined;

  const adopted = await deps.store.run(lock, async (tx) => {
    const again = await tx.findByReference(pin.reference);
    if (!again || again.id !== pin.intakeId || again.draftId !== pin.draftId || again.revision !== current.revision) {
      throw new IntakeError("conflict", `${pin.reference} changed while it was being checked. Nothing was changed; preview again.`);
    }
    const wasSynthetic = again.synthetic;
    const record = wasSynthetic ? await tx.promoteFromSynthetic(again.id) : again;
    if (!record || record.synthetic) throw new IntakeError("conflict", `${pin.reference} could not be promoted. Nothing was changed.`);
    const meta: DirectMeta = { consumerId: caller.consumerId!, payloadDigest: pd, productionDueAt, customerId: pin.customerId, nickname: draft!.draft.nickname, requestRef: input.requestRef, adopted: true, confirmedTotal: pin.expectedTotal, ...(roundingDiscount ? { roundingDiscount } : {}) };
    const fresh = await tx.addEvent(record.id, { kind: "direct_requested", messageRef: `direct:${input.requestRef}`, actor, detail: {
      ...meta, consumerName: caller.name, scope: PREVIEW_SCOPE, contactId: pin.contactId, draftId: pin.draftId, draftRevision: draft!.revision,
      intakeReference: pin.reference, sourceComments: [...pin.commentIds], promotedFromSynthetic: wasSynthetic, printavoLineTotal: rounding.printavoLineTotal,
      instruction: input.instruction.slice(0, 2000), receivedAt: deps.now().toISOString(),
    } });
    if (!fresh) throw new IntakeError("conflict", "This request reference was already recorded. Nothing new was changed.");
    return { record, meta };
  });
  const out = withTotalCheck(await previewFor(deps, adopted.record, adopted.meta, caller, "previewed"), input.expectedTotal);
  await deps.handoff.ledger.addEvent(adopted.record.id, "direct_preview", actor, { requestDigest: out.preview?.requestDigest ?? null, total: out.preview?.total ?? null, readyToCreate: out.readyToCreate, blockers: out.createBlockers.slice(0, 10), adopted: true });
  return out;
}

function withTotalCheck(p: DirectPreview, expected: string): DirectPreview {
  if (!p.preview || p.preview.total === expected) return p;
  // (The whole-cent Printavo total is enforced before adoption.)
  return { ...p, readyToCreate: false, createBlockers: [...p.createBlockers, `The current total ${p.preview.total} is not the confirmed ${expected}.`] };
}

/** The adopted intake for a create call: pinned, adopted under exactly this requestRef. */
async function adoptedRecord(deps: DirectDeps, intakeReference: string, requestRef: string): Promise<IntakeRecord | null> {
  const pin = pinsOf(deps).find((p) => p.reference === intakeReference.toUpperCase());
  if (!pin) throw new IntakeError("invalid", `${intakeReference} is not an existing request approved for direct adoption.`);
  const record = await deps.store.run(`source:missive_comment:${pin.conversationId}`, (tx) => tx.findByReference(pin.reference));
  if (!record) return null;
  const meta = metaFrom((await deps.store.get(record.id))?.events ?? []);
  if (!meta?.adopted || meta.requestRef !== requestRef) throw new IntakeError("not_found", `${pin.reference} has not been adopted under request reference ${requestRef}. Call preview_direct_quote first.`);
  const problems = await adoptionProblems(deps, pin, record);
  if (problems.length) throw new IntakeError("conflict", problems.join(" "));
  return record;
}

async function previewExisting(deps: DirectDeps, caller: DirectCaller, record: IntakeRecord, pd: string, actor: string): Promise<DirectPreview> {
  const meta = metaFrom((await deps.store.get(record.id))?.events ?? []);
  if (!meta) throw new IntakeError("conflict", "This request reference belongs to an intake without a direct-request record.");
  if (meta.consumerId !== caller.consumerId) throw new IntakeError("conflict", "This request reference belongs to a different assistant token.");
  if (meta.payloadDigest !== pd) {
    await deps.handoff.ledger.addEvent(record.id, "direct_duplicate", actor, { refused: true, reason: "requestRef reused with different details", payloadDigest: pd });
    throw new IntakeError("conflict", `Request reference already used for ${record.reference} with different details. Use a new reference for a different request.`);
  }
  await deps.handoff.ledger.addEvent(record.id, "direct_duplicate", actor, { refused: false, payloadDigest: pd });
  return previewFor(deps, record, meta, caller, "duplicate");
}

export type DirectCreateOutcome =
  | { outcome: "created"; intakeReference: string; quoteId: string; visualId: number | null; status: { id: string; name: string } | null; statusWarning: string | null; note: string; total?: string }
  | { outcome: "duplicate"; intakeReference: string; quoteId: string | null; visualId: number | null; note: string };

const RECONCILE_SKEW_MS = 2 * 60 * 1000;

/**
 * One quoteCreate for an exact previewed request. The explicit, authenticated
 * call is the approval; every gate is re-checked here before any write.
 */
export async function createUnsentQuote(deps: DirectDeps, caller: DirectCaller, raw: unknown): Promise<DirectCreateOutcome> {
  const actor = tokenActor(caller, CREATE_SCOPE);
  const input = directCreateSchema.parse(raw);
  const record = input.intakeReference
    ? await adoptedRecord(deps, input.intakeReference, input.requestRef)
    : await deps.store.run(`direct_request:${input.requestRef}`, (tx) => tx.findBySource("direct_request", input.requestRef));
  if (!record) throw new IntakeError("not_found", "No previewed direct request with this reference. Call preview_direct_quote first.");
  const refuse = async (reason: string): Promise<never> => {
    await deps.handoff.ledger.addEvent(record.id, "direct_create_refused", actor, { reason: reason.slice(0, 1000), consumerId: caller.consumerId, instruction: input.instruction.slice(0, 2000) });
    throw new IntakeError("conflict", reason);
  };

  // Idempotency first: a recorded write is returned, an uncertain one stays locked.
  const existing = await deps.handoff.ledger.get(record.id, "direct");
  if (existing?.status === "created") return duplicate(record, existing);
  if (existing) return refuse(existing.status === "unknown" ? "An earlier attempt has an uncertain result and is locked until reconciled." : "A create for this request is already in progress.");

  const gate = directGateBlockers(deps);
  if (gate.length) return refuse(`Direct creation is off. ${gate.join(" ")}`);
  const trust = await trustProblems(deps, caller);
  if (trust.length) return refuse(trust.join(" "));
  const meta = metaFrom((await deps.store.get(record.id))?.events ?? []);
  if (!meta) return refuse("This intake has no direct-request record.");
  if (meta.consumerId !== caller.consumerId) return refuse("Only the assistant token that previewed this request can create it.");

  return executeWrite(deps, record, meta, actor, refuse, {
    mode: "direct", max: DIRECT_TRIAL_MAX, approve: { digest: input.previewDigest, total: input.previewTotal },
    authorized: { consumerId: caller.consumerId, consumerName: caller.name, scope: CREATE_SCOPE, instruction: input.instruction.slice(0, 2000) },
  });
}

interface WriteOptions {
  mode: "direct" | "queue";
  max: number;
  /** Count only writes at/after this instant against `max` (daily cap). */
  since?: Date;
  /** Direct path: the preview being approved must match exactly. Queue: the comment itself is the approval. */
  approve?: { digest: string; total: string };
  authorized: Record<string, unknown>;
}

/**
 * Shared write step for the direct and queue paths: readiness, exact request
 * shape, one claim per intake (plus cap), ONE quoteCreate, never retried when
 * uncertain, then status/total read-back. Every gate is re-checked here.
 */
async function executeWrite(deps: DirectDeps, record: IntakeRecord, meta: DirectMeta, actor: string, refuse: (reason: string) => Promise<never>, opts: WriteOptions): Promise<DirectCreateOutcome> {
  const { readiness, prepared } = await checkReadiness(handoffFor(deps, meta), record.id, undefined, opts.mode, meta.productionDueAt ?? undefined);
  const blocked = readiness.checks.filter((c) => DIRECT_REQUIRED.includes(c.code) && !c.ok);
  if (blocked.length || !prepared?.mutation) return refuse(`Not ready: ${blocked.map((c) => c.message).join(" ") || "no request could be built."}`);
  const requestDigest = digest(prepared.mutation);
  const total = totalOf(prepared.freshDraft);
  if (opts.approve && requestDigest !== opts.approve.digest) return refuse("The request differs from the preview being approved. Preview again and approve the new digest.");
  if (opts.approve && total !== opts.approve.total) return refuse(`The total changed since the preview (now ${total}). Preview again.`);
  try { assertQuoteCreateOnly(prepared.mutation); } catch (err) { return refuse(err instanceof Error ? err.message : "Request shape refused."); }
  let expectedPrintavoTotal: string | null = null;
  if (meta.adopted) {
    const pin = pinsOf(deps).find((p) => p.reference === record.reference);
    if (!pin || meta.confirmedTotal !== pin.expectedTotal) return refuse("The adopted request no longer matches its pinned approval.");
    const r = roundingDiscountFor(pin, prepared.freshDraft);
    if ("error" in r) return refuse(r.error);
    if (Math.round(r.discount * 100) !== Math.round((meta.roundingDiscount ?? 0) * 100)) return refuse("The rounding discount differs from the preview. Preview again.");
    const hasDiscount = /\bdiscount:\s*\d/.test(prepared.mutation);
    if (Boolean(r.discount) !== hasDiscount || (r.discount && !prepared.mutation.includes(`discount: ${r.discount.toFixed(2)}, discountAsPercentage: false`))) return refuse("The request's discount is not the approved whole-cent rounding discount.");
    expectedPrintavoTotal = pin.expectedTotal;
  } else if (/\bdiscount\s*:/.test(prepared.mutation)) return refuse("Only a pinned adopted request may carry a discount.");

  const row = { intakeId: record.id, draftId: readiness.draftId!, draftRevision: readiness.draftRevision!, requestDigest, requestPreview: prepared.mutation, actor };
  if (!deps.handoff.ledger.claimDirect) return refuse("The ledger cannot claim direct writes.");
  const claim = await deps.handoff.ledger.claimDirect(row, opts.max, { mode: opts.mode, since: opts.since });
  if (!claim.claimed) {
    if (claim.existing?.status === "created" && claim.existing.intakeId === record.id) return duplicate(record, claim.existing);
    return refuse(claim.capReached
      ? opts.mode === "queue" ? `The daily queue limit (${opts.max} quotes) has been reached.` : `The direct-create trial limit (${opts.max}) has been reached.`
      : "A create for this request is already claimed.");
  }
  await deps.handoff.ledger.addEvent(record.id, "direct_create_authorized", actor, {
    handoffId: claim.row.id, ...opts.authorized, mode: opts.mode,
    requestDigest, total, productionDueAt: readiness.productionDueAt, at: deps.now().toISOString(),
  });

  let result: { quoteId: string; visualId: number | null };
  try {
    result = await deps.writer.createQuote(prepared.mutation);
  } catch (err) {
    const message = (err instanceof Error ? err.message : "Unknown error").slice(0, 1000);
    if (err instanceof WriterRejectedError) {
      await deps.handoff.ledger.release(claim.row.id);
      await deps.handoff.ledger.addEvent(record.id, "direct_rejected", actor, { reason: message.slice(0, 500) });
      throw new IntakeError("invalid", `Printavo refused the request before creating anything. ${message}`);
    }
    await deps.handoff.ledger.markUnknown(claim.row.id, message);
    await deps.handoff.ledger.addEvent(record.id, "direct_unknown", actor, { reason: message.slice(0, 500) });
    const rec = await reconcileDirect(deps, record.id, actor, opts.mode).catch((e: unknown) => ({ outcome: "unresolved" as const, message: e instanceof Error ? e.message : "Reconciliation failed." }));
    if (rec.outcome === "reconciled") {
      return { outcome: "created", intakeReference: record.reference, quoteId: rec.handoff.resultQuoteId!, visualId: rec.handoff.resultVisualId, status: null, statusWarning: "Created (found by read-only reconciliation after an uncertain response).", note: NOTE, total };
    }
    throw new IntakeError("conflict", `The write returned an uncertain result and is locked; it will not be retried. ${rec.message}`);
  }
  const done = await deps.handoff.ledger.complete(claim.row.id, result);
  await deps.handoff.ledger.addEvent(record.id, "direct_created", actor, { handoffId: done.id, quoteId: result.quoteId, visualId: result.visualId, requestDigest, total, mode: opts.mode });
  let status: { id: string; name: string } | null = null;
  let statusWarning: string | null = null;
  try {
    status = await deps.reader.quoteStatus(result.quoteId);
    if (!status) statusWarning = "The new quote's status could not be read back.";
    else if (status.id !== REQUIRED_STARTING_STATUS.id) statusWarning = `The new quote is in "${status.name}", not the required "${REQUIRED_STARTING_STATUS.name}". The Hub did not change it; check Printavo now.`;
  } catch (err) {
    statusWarning = `Status read-back failed: ${err instanceof Error ? err.message : "unknown error"}`;
  }
  await deps.handoff.ledger.addEvent(record.id, "direct_status_readback", actor, { quoteId: result.quoteId, status, warning: statusWarning });
  if (expectedPrintavoTotal && deps.reader.quoteTotals) {
    let totals: QuoteTotals | null = null;
    let totalsWarning: string | null = null;
    try {
      totals = await deps.reader.quoteTotals(result.quoteId);
      if (!totals || totals.total === null) totalsWarning = "The new quote's total could not be read back.";
      else if (Math.round(totals.total * 100) !== cents(expectedPrintavoTotal)) totalsWarning = `Printavo shows ${totals.total.toFixed(2)}, not the agreed ${expectedPrintavoTotal}. The Hub changed nothing; check Printavo now.`;
    } catch (err) { totalsWarning = `Total read-back failed: ${err instanceof Error ? err.message : "unknown error"}`; }
    await deps.handoff.ledger.addEvent(record.id, "direct_totals_readback", actor, { quoteId: result.quoteId, totals, expected: expectedPrintavoTotal, warning: totalsWarning });
    if (totalsWarning) statusWarning = statusWarning ? `${statusWarning} ${totalsWarning}` : totalsWarning;
  }
  return { outcome: "created", intakeReference: record.reference, quoteId: result.quoteId, visualId: result.visualId, status, statusWarning, note: NOTE, total };
}

const NOTE = "Unsent quote. No status change, no email, goods status unset (stays out of Purchasing).";

function duplicate(record: IntakeRecord, row: HandoffRow): DirectCreateOutcome {
  return { outcome: "duplicate", intakeReference: record.reference, quoteId: row.resultQuoteId, visualId: row.resultVisualId, note: "Already created for this request; nothing new was written." };
}

/**
 * Read-only reconciliation of an uncertain direct write: exact customer, exact
 * nickname, created at/after the claim. Exactly one match resolves; anything
 * else stays locked.
 */
export async function reconcileDirect(deps: DirectDeps, intakeId: string, actor: string, mode: "direct" | "queue" = "direct"): Promise<{ outcome: "reconciled"; handoff: HandoffRow; message: string } | { outcome: "unresolved"; message: string }> {
  const row = await deps.handoff.ledger.get(intakeId, mode);
  if (!row) throw new IntakeError("not_found", "No direct attempt for this request.");
  if (row.status === "created") return { outcome: "reconciled", handoff: row, message: "Already recorded as created." };
  if (row.status !== "unknown") throw new IntakeError("conflict", "The attempt is still in progress.");
  const meta = metaFrom((await deps.store.get(intakeId))?.events ?? []);
  if (!meta) throw new IntakeError("conflict", "No direct-request record to reconcile against.");
  const since = new Date(new Date(row.createdAt).getTime() - RECONCILE_SKEW_MS).toISOString();
  const { complete, orders } = await deps.reader.recentOrders(since);
  const sinceMs = Date.parse(since);
  const matches = orders.filter((o) => o.customerId === meta.customerId && norm(o.nickname) === norm(meta.nickname) && Date.parse(o.createdAt) >= sinceMs);
  const detail = { since, complete, scanned: orders.length, matches: matches.map((m) => ({ id: m.id, visualId: m.visualId, kind: m.kind, createdAt: m.createdAt })) };
  if (complete && matches.length === 1) {
    const m = matches[0]!;
    const done = await deps.handoff.ledger.resolveUnknown(row.id, { quoteId: m.id, visualId: m.visualId });
    await deps.handoff.ledger.addEvent(intakeId, "direct_reconciled", actor, detail);
    return { outcome: "reconciled", handoff: done, message: `Found the quote ${m.visualId ? `#${m.visualId}` : m.id}; recorded as created.` };
  }
  await deps.handoff.ledger.addEvent(intakeId, "direct_reconcile_unresolved", actor, detail);
  return { outcome: "unresolved", message: !complete ? "The read-only lookup could not reach the attempt time; check Printavo by hand." : matches.length === 0 ? "No matching quote found yet; it stays locked." : `${matches.length} matching quotes found; resolve by hand.` };
}

/** Current code-level evidence (null until Tyler's Printavo settings check is recorded). */
export const directEvidence = (): SafeStateEvidence | null => LIVE_SAFE_STATE_EVIDENCE;

// ---------------------------------------------------------------------------
// Voice Quote Queue (Tyler, 2026-12-08): each of Tyler's comments on the pinned
// queue conversation is approved details for ONE unsent quote, created
// immediately with no further approval. The caller (quoteQueue.ts) has already
// verified the author, the pinned conversation and label, claimed the comment
// id, and resolved the exact customer/contact. Every readiness gate still runs.
// ---------------------------------------------------------------------------

export const QUEUE_SWITCH = "QUOTE_QUEUE_MONITOR";
export const QUEUE_SWITCH_VALUE = "on";
/** Safety cap on queue-created quotes per Eastern calendar day. Raise in code deliberately. */
export const QUEUE_DAILY_MAX = 10;
export const QUEUE_CONSUMER = "missive-queue";

export function queueGateBlockers(deps: Pick<DirectDeps, "enabled" | "env" | "evidence">): string[] {
  const out: string[] = [];
  if (!deps.enabled()) out.push("Quote intake is development-only.");
  if (deps.env()[QUEUE_SWITCH] !== QUEUE_SWITCH_VALUE) out.push(`The queue switch ${QUEUE_SWITCH} is off.`);
  if (!deps.evidence()) out.push("Printavo safe starting-state evidence is not recorded in code.");
  return out;
}

/** Start of the current America/New_York calendar day, as an instant. */
export function easternDayStart(now: Date): Date {
  const ymd = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const noonUtc = new Date(`${ymd}T12:00:00Z`);
  const off = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" })
    .formatToParts(noonUtc).find((x) => x.type === "timeZoneName")?.value?.match(/^GMT([+-]\d{2}:\d{2})$/)?.[1] ?? "-05:00";
  return new Date(`${ymd}T00:00:00${off}`);
}

export async function createFromQueueComment(deps: DirectDeps, args: {
  commentId: string;
  conversationId: string;
  ownerUserId: string;
  input: DirectPreviewInput;
  selected: AiQuoteCustomerCandidate;
}): Promise<DirectCreateOutcome & { intakeId: string; draftId: string | null }> {
  const gate = queueGateBlockers(deps);
  if (gate.length) throw new IntakeError("disabled", gate.join(" "));
  const actor = `${QUEUE_CONSUMER}:${args.ownerUserId}`;
  const { input, selected } = args;
  const lock = `queue_comment:${args.commentId}`;
  const existing = await deps.store.run(lock, (tx) => tx.findBySource("queue_comment", args.commentId));
  if (existing) {
    const row = await deps.handoff.ledger.get(existing.id, "queue");
    return { outcome: "duplicate", intakeReference: existing.reference, quoteId: row?.resultQuoteId ?? null, visualId: row?.resultVisualId ?? null, note: "This comment was already processed; nothing new was written.", intakeId: existing.id, draftId: existing.draftId };
  }
  const reference = deps.newReference();
  const draft = await deps.buildDraft(factsFrom(input, reference), selected);
  const productionDueAt = directProductionDueAt(input);
  const pd = payloadDigest(input);
  const created = await deps.store.run(lock, async (tx) => {
    const again = await tx.findBySource("queue_comment", args.commentId);
    if (again) return null;
    const d = await tx.createDraft({ prompt: `Voice Quote Queue ${reference}: ${input.nickname} for ${input.customer.name}.`, draft, createdByEmail: actor });
    const record = await tx.insert({
      reference, sourceKind: "queue_comment", sourceRef: args.commentId, threadRef: args.conversationId, synthetic: false,
      status: "handed_off", shortJobName: input.nickname, request: requestFrom(input), missing: [], reorder: null,
      approval: null, clarificationPreview: null, draftId: d.id, draftRevision: d.revision, revision: 1, submittedBy: actor,
    });
    const meta: DirectMeta = { consumerId: QUEUE_CONSUMER, payloadDigest: pd, productionDueAt, customerId: selected.customerId, nickname: input.nickname };
    await tx.addEvent(record.id, { kind: "direct_requested", messageRef: args.commentId, actor, detail: {
      ...meta, source: "voice_quote_queue", conversationId: args.conversationId, commentId: args.commentId, ownerUserId: args.ownerUserId,
      contactId: selected.contactId, draftId: d.id, instruction: input.instruction.slice(0, 2000), receivedAt: deps.now().toISOString(),
    } });
    return { record, meta };
  });
  if (!created) throw new IntakeError("conflict", "This comment was claimed by another check at the same moment. Nothing new was written.");
  const refuse = async (reason: string): Promise<never> => {
    await deps.handoff.ledger.addEvent(created.record.id, "direct_create_refused", actor, { reason: reason.slice(0, 1000), source: "voice_quote_queue" });
    throw new IntakeError("conflict", reason);
  };
  const out = await executeWrite(deps, created.record, created.meta, actor, refuse, {
    mode: "queue", max: QUEUE_DAILY_MAX, since: easternDayStart(deps.now()),
    authorized: { source: "voice_quote_queue", commentId: args.commentId, conversationId: args.conversationId, note: "Tyler's queue comment is the approval (standing instruction 2026-12-08)." },
  });
  return { ...out, intakeId: created.record.id, draftId: created.record.draftId };
}
