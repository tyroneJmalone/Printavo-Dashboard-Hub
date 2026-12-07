import { z } from "zod";
import type { AiQuoteCustomerCandidate, AiQuoteDraftData } from "@workspace/db";
import type { QuoteFacts } from "../quoteDrafts/service";
import {
  LIVE_SAFE_STATE_EVIDENCE, REQUIRED_STARTING_STATUS, WriterRejectedError, assertQuoteCreateOnly, checkReadiness, defaultProductionDueAt, digest, totalOf,
  type CheckCode, type CheckItem, type HandoffDeps, type HandoffRow, type LiveQuoteWriter, type PilotReader, type SafeStateEvidence,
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
  })).min(1).max(20),
  /** The requester's own words, kept for the audit record only. Never parsed as permission. */
  instruction: txt(2000),
});
export type DirectPreviewInput = z.infer<typeof directPreviewSchema>;

export const directCreateSchema = z.object({
  requestRef: ref,
  /** The exact preview being approved: request digest and total returned by preview_direct_quote. */
  previewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  previewTotal: z.string().regex(/^\d+\.\d{2}$/),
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
}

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

interface DirectMeta { consumerId: string; payloadDigest: string; productionDueAt: string | null; customerId: string; nickname: string }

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
    productionNote: [`Hub direct request ${reference}. Unsent quote.`, ...ruled.notes.map((n) => `Print rule: ${n}`)].join("\n"),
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
  preview: { requestDigest: string; total: string; productionDueAt: string | null; productionDueSource: string | null; customerDueDate: string | null; pricing: AiQuoteDraftData["pricing"]; printRule: string[] } | null;
  note: string;
}

async function previewFor(deps: DirectDeps, record: IntakeRecord, meta: DirectMeta, caller: DirectCaller, outcome: DirectPreview["outcome"]): Promise<DirectPreview> {
  const { readiness, prepared } = await checkReadiness(deps.handoff, record.id, undefined, "direct", meta.productionDueAt ?? undefined);
  const checks = readiness.checks.filter((c) => DIRECT_REQUIRED.includes(c.code));
  const ok = DIRECT_REQUIRED.every((code) => checks.find((c) => c.code === code)?.ok === true) && Boolean(prepared?.mutation);
  const createBlockers = [
    ...checks.filter((c) => !c.ok && c.code !== "safe_initial_state").map((c) => c.message),
    ...directGateBlockers(deps),
    ...(caller.scopes.includes(CREATE_SCOPE) ? [] : [`This token has no ${CREATE_SCOPE} scope (preview only).`]),
  ];
  const preview = prepared?.mutation ? {
    requestDigest: digest(prepared.mutation), total: totalOf(prepared.freshDraft),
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
  | { outcome: "created"; intakeReference: string; quoteId: string; visualId: number | null; status: { id: string; name: string } | null; statusWarning: string | null; note: string }
  | { outcome: "duplicate"; intakeReference: string; quoteId: string | null; visualId: number | null; note: string };

const RECONCILE_SKEW_MS = 2 * 60 * 1000;

/**
 * One quoteCreate for an exact previewed request. The explicit, authenticated
 * call is the approval; every gate is re-checked here before any write.
 */
export async function createUnsentQuote(deps: DirectDeps, caller: DirectCaller, raw: unknown): Promise<DirectCreateOutcome> {
  const actor = tokenActor(caller, CREATE_SCOPE);
  const input = directCreateSchema.parse(raw);
  const record = await deps.store.run(`direct_request:${input.requestRef}`, (tx) => tx.findBySource("direct_request", input.requestRef));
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

  const { readiness, prepared } = await checkReadiness(deps.handoff, record.id, undefined, "direct", meta.productionDueAt ?? undefined);
  const blocked = readiness.checks.filter((c) => DIRECT_REQUIRED.includes(c.code) && !c.ok);
  if (blocked.length || !prepared?.mutation) return refuse(`Not ready: ${blocked.map((c) => c.message).join(" ") || "no request could be built."}`);
  const requestDigest = digest(prepared.mutation);
  const total = totalOf(prepared.freshDraft);
  if (requestDigest !== input.previewDigest) return refuse("The request differs from the preview being approved. Preview again and approve the new digest.");
  if (total !== input.previewTotal) return refuse(`The total changed since the preview (now ${total}). Preview again.`);
  try { assertQuoteCreateOnly(prepared.mutation); } catch (err) { return refuse(err instanceof Error ? err.message : "Request shape refused."); }

  const row = { intakeId: record.id, draftId: readiness.draftId!, draftRevision: readiness.draftRevision!, requestDigest, requestPreview: prepared.mutation, actor };
  if (!deps.handoff.ledger.claimDirect) return refuse("The ledger cannot claim direct writes.");
  const claim = await deps.handoff.ledger.claimDirect(row, DIRECT_TRIAL_MAX);
  if (!claim.claimed) {
    if (claim.existing?.status === "created" && claim.existing.intakeId === record.id) return duplicate(record, claim.existing);
    return refuse(claim.capReached ? `The direct-create trial limit (${DIRECT_TRIAL_MAX}) has been reached.` : "A create for this request is already claimed.");
  }
  await deps.handoff.ledger.addEvent(record.id, "direct_create_authorized", actor, {
    handoffId: claim.row.id, consumerId: caller.consumerId, consumerName: caller.name, scope: CREATE_SCOPE,
    requestDigest, total, productionDueAt: readiness.productionDueAt, instruction: input.instruction.slice(0, 2000), at: deps.now().toISOString(),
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
    const rec = await reconcileDirect(deps, record.id, actor).catch((e: unknown) => ({ outcome: "unresolved" as const, message: e instanceof Error ? e.message : "Reconciliation failed." }));
    if (rec.outcome === "reconciled") {
      return { outcome: "created", intakeReference: record.reference, quoteId: rec.handoff.resultQuoteId!, visualId: rec.handoff.resultVisualId, status: null, statusWarning: "Created (found by read-only reconciliation after an uncertain response).", note: NOTE };
    }
    throw new IntakeError("conflict", `The write returned an uncertain result and is locked; it will not be retried. ${rec.message}`);
  }
  const done = await deps.handoff.ledger.complete(claim.row.id, result);
  await deps.handoff.ledger.addEvent(record.id, "direct_created", actor, { handoffId: done.id, quoteId: result.quoteId, visualId: result.visualId, requestDigest, total });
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
  return { outcome: "created", intakeReference: record.reference, quoteId: result.quoteId, visualId: result.visualId, status, statusWarning, note: NOTE };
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
export async function reconcileDirect(deps: DirectDeps, intakeId: string, actor: string): Promise<{ outcome: "reconciled"; handoff: HandoffRow; message: string } | { outcome: "unresolved"; message: string }> {
  const row = await deps.handoff.ledger.get(intakeId, "direct");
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
