import { createHash, randomUUID } from "node:crypto";
import type { AiQuoteDraftData } from "@workspace/db";
import { IntakeError, type IntakeRecord } from "./types";
import { applyPrintRules } from "./evaluate";

/**
 * Quote intake → Printavo handoff (development only).
 *
 * Reuses the existing AI Quote Drafts preparation (Hub recalculation, customer
 * and product verification, pricing, current Printavo matrix columns and
 * products, and the exact quoteCreate request). The write itself goes through a
 * QuoteWriter. The MOCK writer validates the request and returns a fake id:
 * nothing is sent to Printavo, nothing is emailed, and the AI Quote Draft is
 * not marked created.
 *
 * One LIVE write exists for exactly one approved pilot (Tyler's Beercelona
 * test quote). It fails closed behind every one of: development only, an env
 * flag that is unset by default, reviewed safe-state evidence in code (null
 * today), the pinned customer/contact, an admin review pinning the exact
 * request digest, total, revision and production due time, and a global
 * one-shot ledger row. CONFIRM QUOTE holds every intake-linked draft.
 */

export const CONFIRMATION_PHRASE = "CONFIRM QUOTE";

/**
 * Evidence that a newly created Printavo quote starts in a private state with
 * no outbound automation, no customer-portal visibility and no production
 * routing. None of this can be verified from code or the API today, so it is
 * deliberately null. Setting it is a reviewed code change, never a setting.
 */
export interface SafeStateEvidence {
  verifiedAt: string;
  verifiedBy: string;
  startingStatusId: string;
  startingStatusName: string;
  noAutomationsOnStartingStatus: true;
  notListedInCustomerPortal: true;
  noProductionRouting: true;
  notes: string;
}
/**
 * Recorded from Tyler's answers in chat on 2026-12-07 (Printavo account
 * settings, not checked by the Hub): no automations on "Quote", and the
 * Printavo Customer Portal is not used. Every quote still has an
 * unguessable public link, which is only shared when someone sends it.
 * Shared by the direct path and the Beercelona pilot; each keeps its own
 * switch and approval.
 */
export const LIVE_SAFE_STATE_EVIDENCE: SafeStateEvidence | null = {
  verifiedAt: "2026-12-07",
  verifiedBy: "tyler@mintprintworks.com (stated in chat)",
  startingStatusId: "23946",
  startingStatusName: "Quote",
  noAutomationsOnStartingStatus: true,
  notListedInCustomerPortal: true,
  noProductionRouting: true,
  notes: "No automations attached to the Quote status; Printavo Customer Portal not in use; goods status left unset so the quote stays out of Hub Purchasing. Public quote links exist but are only shared when sent.",
};

/**
 * Tyler's rule (2026-12-07): every quote created from AI Quoting must start in
 * the Printavo status "Quote" (status id 23946 in the mirror). quoteCreate has
 * no status field, so this is the expected account default, checked on
 * read-back after a write. A mismatch is reported, never changed by the Hub.
 * Automations and portal visibility are covered by LIVE_SAFE_STATE_EVIDENCE.
 */
export const REQUIRED_STARTING_STATUS = { id: "23946", name: "Quote" } as const;

export const SAFE_STATE_REQUIREMENTS = [
  "Starting status: Tyler confirmed new AI Quoting quotes default to \"Quote\" (2026-12-07); the Hub verifies it on read-back because quoteCreate cannot set a status.",
  "No verified record that the default quote status has no automations (emails, payment requests, tasks, connected-app triggers).",
  "No verified record that a new quote is hidden from the customer portal/public profile (every quote also has a public link).",
  "Hub Purchasing: handled. Quote-intake requests leave every line's goods status unset, so the quote never enters the needs-ordering list (CONFIRM QUOTE is unchanged).",
];

export type CheckCode =
  | "environment" | "intake_real" | "intake_complete" | "draft_open" | "request_preserved"
  | "customer_contact" | "production_date" | "product_pricing" | "safe_initial_state" | "existing_handoff"
  | "pilot_target" | "pilot_review" | "live_gate" | "live_once";

/**
 * The one approved live pilot. Tyler approved exactly one unsent test quote
 * for his own Beercelona customer and his unique contact (verified unique in
 * the Printavo mirror on 2026-12-07). Pinned in code, never taken from input.
 */
export const PILOT = {
  sourceRef: "beercelona-soccer-palooza-pilot",
  customerId: "2055118",
  customerName: "Beercelona",
  contactId: "2055118",
  contactName: "Tyler Gauthier",
  nickname: "Soccer Palooza",
} as const;

/** Env flag for the live pilot. Unset by default and never set by the agent. */
export const LIVE_PILOT_FLAG = "QUOTE_INTAKE_LIVE_PILOT";
export const LIVE_PILOT_FLAG_VALUE = "create-one-beercelona-test-quote";
export const LIVE_CONFIRMATION_PHRASE = "CREATE BEERCELONA TEST QUOTE";

/** Admin review of the exact pilot request, stored as an intake event. */
export interface PilotReview {
  reviewedBy: string;
  reviewedAt: string;
  draftId: string;
  draftRevision: number;
  requestDigest: string;
  total: string;
  productionDueAt: string;
  /** Customer due date the review covered; a later change requires a new review. Absent on older reviews. */
  customerDueDate?: string;
}

export interface CheckItem { code: CheckCode; ok: boolean; message: string }

export interface HandoffRow {
  id: string;
  intakeId: string;
  draftId: string;
  draftRevision: number;
  mode: HandoffMode;
  status: "claimed" | "created" | "unknown";
  requestDigest: string;
  requestPreview: string;
  resultQuoteId: string | null;
  resultVisualId: number | null;
  error: string | null;
  actor: string;
  createdAt: string;
  updatedAt: string;
}

/** direct = the explicit-request path (one write per intake, capped trial count); queue = Voice Quote Queue comments (daily cap). */
export type HandoffMode = "mock" | "live" | "direct" | "queue";

export interface HandoffLedger {
  get(intakeId: string, mode: HandoffMode): Promise<HandoffRow | null>;
  /** Atomic: inserts unless a row for (intake, mode) exists; then returns that row instead. */
  claim(row: Pick<HandoffRow, "intakeId" | "draftId" | "draftRevision" | "mode" | "requestDigest" | "requestPreview" | "actor">):
    Promise<{ claimed: true; row: HandoffRow } | { claimed: false; existing: HandoffRow }>;
  complete(id: string, result: { quoteId: string; visualId: number | null }): Promise<HandoffRow>;
  markUnknown(id: string, error: string): Promise<void>;
  /** Live only: the single live row across every intake, if any. */
  getLive(): Promise<HandoffRow | null>;
  /** Reconciliation: an "unknown" row proven created by a read-only lookup. */
  resolveUnknown(id: string, result: { quoteId: string; visualId: number | null }): Promise<HandoffRow>;
  /** Latest admin review of the pilot request for this intake. */
  latestReview(intakeId: string): Promise<PilotReview | null>;
  /** Only for a definitive rejection before anything could have been created. */
  release(id: string): Promise<void>;
  addEvent(intakeId: string, kind: string, actor: string, detail: Record<string, unknown>): Promise<void>;
  /**
   * Direct path only: atomically claims (intake, "direct") unless a row exists,
   * or unless `max` direct rows already exist across all intakes (trial cap).
   */
  claimDirect?(row: Pick<HandoffRow, "intakeId" | "draftId" | "draftRevision" | "requestDigest" | "requestPreview" | "actor">, max: number,
    opts?: { mode?: "direct" | "queue"; since?: Date }):
    Promise<{ claimed: true; row: HandoffRow } | { claimed: false; existing: HandoffRow | null; capReached: boolean }>;
}

export class WriterRejectedError extends Error {}

export interface QuoteWriter {
  mode: "mock" | "live";
  createQuote(request: string): Promise<{ quoteId: string; visualId: number | null }>;
}

/**
 * Only quoteCreate may appear: no status changes, sends, invoices or other
 * operations, no status field, and every line's goods status left unset so the
 * quote never enters Hub Purchasing.
 */
export function assertQuoteCreateOnly(request: string): void {
  const ops = [...request.matchAll(/\b([A-Za-z]+)\s*\((?:input|parentId|id)\s*:/g)].map((m) => m[1]);
  if (!/^\s*mutation\s*\{\s*quoteCreate\s*\(input:/.test(request) || ops.length !== 1 || ops[0] !== "quoteCreate") {
    throw new WriterRejectedError(`Request must contain exactly one quoteCreate and nothing else (found: ${ops.join(", ") || "none"}).`);
  }
  if (/\bstatus\s*:/.test(request)) throw new WriterRejectedError("Request must not set a status; the account default applies.");
  const goods = [...request.matchAll(/productStatus:\s*([A-Za-z_]+)/g)].map((m) => m[1]);
  if (goods.length === 0 || goods.some((g) => g !== "null")) {
    throw new WriterRejectedError("Every line's goods status must be unset (productStatus: null) so the quote stays out of Hub Purchasing.");
  }
}

export function createMockQuoteWriter(behavior: "succeed" | "reject" | "uncertain" = "succeed"): QuoteWriter & { calls: string[] } {
  const calls: string[] = [];
  return {
    mode: "mock",
    calls,
    async createQuote(request) {
      calls.push(request);
      assertQuoteCreateOnly(request);
      if (behavior === "reject") throw new WriterRejectedError("Mock: request rejected before creation.");
      if (behavior === "uncertain") throw new Error("Mock: connection dropped after sending.");
      return { quoteId: `mock-${randomUUID()}`, visualId: null };
    },
  };
}

export interface DraftView { id: string; status: string; revision: number; draft: AiQuoteDraftData }

export interface HandoffDeps {
  enabled(): boolean;
  loadIntake(id: string): Promise<{ record: IntakeRecord; draft: DraftView | null } | null>;
  /** Unique verified customer and contact from the Printavo mirror (read-only). */
  verifyCustomerContact(draft: AiQuoteDraftData, request: IntakeRecord["request"]): Promise<CheckItem>;
  /**
   * Existing AI Quote Drafts preparation with intake options (goods status
   * unset, explicit production due time). Returns mutation null when no
   * reviewed production due time exists. Throws the existing errors.
   */
  prepare(draftId: string, expectedRevision: number, productionDueAt: string | null, options?: { discountDollars?: number }): Promise<{ freshDraft: AiQuoteDraftData; mutation: string | null } | null>;
  /** Reviewed production due time for this intake, or null. Never derived. */
  productionDueAt(record: IntakeRecord): Promise<string | null>;
  /**
   * The production due time requested for this pilot (a note in its history),
   * used only to prefill the review input. It is never treated as reviewed.
   */
  requestedProductionDueAt?(record: IntakeRecord): Promise<string | null>;
  safeStateEvidence(): SafeStateEvidence | null;
  /** Blockers from the environment for the live pilot (empty = open). Read without side effects. */
  liveGateBlockers(): string[];
  /** Clock for the "production time has passed" check (tests pin it). */
  now?(): number;
  ledger: HandoffLedger;
}

/** Live gate from the environment: development, flag set to the exact value, evidence present. */
export function liveGateBlockers(env: NodeJS.ProcessEnv, enabled: boolean, evidence: SafeStateEvidence | null): string[] {
  const out: string[] = [];
  if (!enabled) out.push("Quote intake is development-only.");
  if (env[LIVE_PILOT_FLAG] !== LIVE_PILOT_FLAG_VALUE) out.push(`The live pilot switch ${LIVE_PILOT_FLAG} is off (default).`);
  if (!evidence) out.push("Safe starting-state evidence has not been recorded in code.");
  return out;
}

/** Candidate quote found by a read-only Printavo lookup (reconciliation). */
export interface PilotCandidate {
  id: string;
  visualId: number | null;
  kind: "quote" | "invoice";
  nickname: string;
  customerId: string | null;
  contactId: string | null;
  createdAt: string;
  statusName: string | null;
}

/** Read-only Printavo access for the live pilot. Never writes. */
export interface PilotReader {
  /** Newest orders created at/after `since`; complete=false when the scan could not reach `since`. */
  recentOrders(since: string): Promise<{ complete: boolean; orders: PilotCandidate[] }>;
  /** Status of the created quote, read right after creation. */
  quoteStatus(quoteId: string): Promise<{ id: string; name: string } | null>;
  /** Money fields of the created quote, read right after creation (optional). */
  quoteTotals?(quoteId: string): Promise<QuoteTotals | null>;
}

export interface QuoteTotals { subtotal: number | null; discount: number | null; discountAsPercentage: boolean | null; salesTax: number | null; salesTaxAmount: number | null; total: number | null }

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * An explicit billable color count stated in the requester's own decoration
 * text ("price as 2 colors", "bill as 3 colors"). Only this exact wording
 * counts; nothing is inferred from ink names or passes.
 */
export function statedBillableColors(details: string | null | undefined): number | null {
  const m = /\b(?:price|priced|bill|billed|charge|charged)\s+as\s+(\d{1,2})\s+colou?rs?\b/i.exec(details ?? "");
  const n = m ? Number(m[1]) : NaN;
  return n >= 1 && n <= 20 ? n : null;
}

/** The draft must still say exactly what the request said (a reviewer may add verified selections, not change the order). */
export function requestPreserved(record: IntakeRecord, draft: AiQuoteDraftData): CheckItem {
  // Compare against the request as the Mint print rule prepares it ("print" → screen print, billable colors).
  const req = applyPrintRules(record.request).request;
  const problems: string[] = [];
  if (norm(draft.nickname) !== norm(record.shortJobName)) problems.push(`nickname "${draft.nickname}" ≠ "${record.shortJobName}"`);
  if ((draft.dueDate ?? null) !== (req.dueDate ?? null)) problems.push(`due date ${draft.dueDate ?? "none"} ≠ ${req.dueDate ?? "none"}`);
  if (req.garments.length !== draft.garments.length) problems.push("number of garments changed");
  req.garments.forEach((g, i) => {
    const d = draft.garments[i];
    if (!d) return;
    const want = g.sizes.map((s) => `${s.size.toUpperCase()}:${s.quantity}`).sort().join(",");
    const have = d.sizes.map((s) => `${s.size.toUpperCase()}:${s.quantity}`).sort().join(",");
    if (want !== have) problems.push(`sizes ${have} ≠ ${want}`);
    // "Gildan 2000" matches brand Gildan + style 2000; the brand must be the stated one.
    const styleName = d.selectedProduct?.styleName ?? d.style;
    const branded = norm(`${d.selectedProduct?.brand ?? d.brand ?? ""} ${styleName}`);
    if (g.style && !norm(styleName).includes(norm(g.style)) && branded !== norm(g.style)) problems.push(`style ${styleName} ≠ ${g.style}`);
    const color = d.selectedProduct?.color ?? d.color;
    if (g.color && norm(color) !== norm(g.color)) problems.push(`color ${color} ≠ ${g.color}`);
  });
  if (req.decorations.length !== draft.decorations.length) problems.push("number of decorations changed");
  req.decorations.forEach((r, i) => {
    const d = draft.decorations[i];
    if (!d) return;
    const wantCount = r.colorCount ?? statedBillableColors(r.details);
    if (norm(d.location) !== norm(r.location) || norm(d.method) !== norm(r.method) || (d.colorCount ?? null) !== (wantCount ?? null)) {
      problems.push(`decoration ${i + 1} is ${d.location}/${d.method}/${d.colorCount ?? "?"} instead of ${r.location}/${r.method}/${r.colorCount ?? "?"}`);
    }
  });
  if (req.contact.name && draft.selectedCustomer?.contactName && norm(draft.selectedCustomer.contactName) !== norm(req.contact.name)) {
    problems.push(`contact ${draft.selectedCustomer.contactName} ≠ ${req.contact.name}`);
  }
  return problems.length
    ? { code: "request_preserved", ok: false, message: `The draft no longer matches the request: ${problems.join("; ")}.` }
    : { code: "request_preserved", ok: true, message: "Draft matches the request (nickname, due date, style, color, sizes, decorations, contact)." };
}

export interface Readiness {
  intakeId: string;
  reference: string;
  draftId: string | null;
  draftRevision: number | null;
  checks: CheckItem[];
  /** All checks a mock write needs have passed. */
  eligibleForMock: boolean;
  /** Every live check passes. False today: the env flag is off and no safe-state evidence exists. */
  eligibleForLive: boolean;
  preview: { requestDigest: string; requestPreview: string } | null;
  /** Hub pricing for review, even when no request could be built. */
  pricing: AiQuoteDraftData["pricing"] | null;
  productionDueAt: string | null;
  existing: HandoffRow | null;
  /** The single live pilot row, if any (any intake). */
  live: HandoffRow | null;
  review: PilotReview | null;
  pilot: typeof PILOT;
  /** True when productionDueAt is a preview-only time that has not been saved by a review. */
  productionDueIsPreview: boolean;
  /** Where productionDueAt came from: a current review, the default rule, or a reviewer's typed override. */
  productionDueSource: "reviewed" | "default" | "override" | null;
  /** Customer due date on the draft (YYYY-MM-DD), shown beside the production time. */
  customerDueDate: string | null;
  /** The default production time for the current customer due date, or null when none can be derived. */
  defaultProductionDueAt: string | null;
  /** Requested time from the pilot's history, for prefilling the input only. */
  requestedProductionDueAt: string | null;
  /** Why "Record review" is unavailable right now (empty = it can be recorded). */
  reviewBlockers: string[];
}

export const MOCK_REQUIRED: CheckCode[] = ["environment", "intake_real", "intake_complete", "draft_open", "request_preserved", "customer_contact", "production_date", "product_pricing", "existing_handoff"];
/** Checks a pilot review needs; shared by the readiness report and reviewPilot. */
export const REVIEW_REQUIRED: CheckCode[] = ["environment", "intake_real", "intake_complete", "draft_open", "request_preserved", "customer_contact", "production_date", "product_pricing", "pilot_target", "live_once"];
export const LIVE_REQUIRED: CheckCode[] = ["environment", "intake_real", "intake_complete", "draft_open", "request_preserved", "customer_contact", "production_date", "product_pricing", "safe_initial_state", "pilot_target", "pilot_review", "live_gate", "live_once"];

export const totalOf = (draft: AiQuoteDraftData) => draft.pricing.reduce((t, p) => t + p.total, 0).toFixed(2);

/** The pinned pilot customer/contact/job name, checked against the draft. */
export function pilotTarget(record: IntakeRecord, draft: AiQuoteDraftData | null): CheckItem {
  const sel = draft?.selectedCustomer;
  const problems: string[] = [];
  if (record.sourceKind !== "hub_pilot" || record.sourceRef !== PILOT.sourceRef) problems.push("this intake is not the approved Beercelona pilot");
  if (sel?.customerId !== PILOT.customerId) problems.push(`customer ${sel?.customerId ?? "none"} is not ${PILOT.customerName} (${PILOT.customerId})`);
  if (sel?.contactId !== PILOT.contactId) problems.push(`contact ${sel?.contactId ?? "none"} is not ${PILOT.contactName} (${PILOT.contactId})`);
  if (norm(draft?.nickname) !== norm(PILOT.nickname)) problems.push(`job name is not "${PILOT.nickname}"`);
  return problems.length
    ? { code: "pilot_target", ok: false, message: `Live writes are limited to the approved pilot: ${problems.join("; ")}.` }
    : { code: "pilot_target", ok: true, message: `Pinned pilot: ${PILOT.customerName} (${PILOT.customerId}) / ${PILOT.contactName} (${PILOT.contactId}), "${PILOT.nickname}".` };
}

/**
 * Quote Intake default production due time: two calendar days before the
 * customer due date (weekends count), 5 p.m. America/New_York, with the
 * offset in effect on that day (EST -05:00 / EDT -04:00). Returns null for a
 * missing or invalid date. Quote Intake only; legacy quote workflows keep
 * their own rule.
 */
export function defaultProductionDueAt(customerDueDate: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(customerDueDate ?? "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const day = new Date(Date.UTC(y, mo - 1, d - 2, 21)); // ~5 p.m. Eastern; DST switches happen at 2 a.m., so the afternoon offset is the day's offset
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" })
    .formatToParts(day).find((x) => x.type === "timeZoneName")?.value;
  const off = zone?.match(/^GMT([+-]\d{2}:\d{2})$/)?.[1];
  if (!off) return null;
  return `${day.toISOString().slice(0, 10)}T17:00:00${off}`;
}

export const digest = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * Checks every precondition, cheapest first. External reads (vendor pricing,
 * Printavo matrices/products) only happen once the intake is real, complete,
 * unchanged and has a unique verified customer/contact. Never writes.
 */
export interface Prepared { freshDraft: AiQuoteDraftData; mutation: string | null }

export async function checkReadiness(deps: HandoffDeps, intakeId: string, expectedRevision?: number, ledgerMode: HandoffMode = "mock", productionDueOverride?: string): Promise<{ readiness: Readiness; prepared: Prepared | null; record: IntakeRecord }> {
  const checks: CheckItem[] = [];
  const push = (c: CheckItem) => { checks.push(c); return c.ok; };
  const loaded = await deps.loadIntake(intakeId);
  if (!loaded) throw new IntakeError("not_found", "Quote intake not found");
  const { record, draft } = loaded;
  const [existing, live, review] = await Promise.all([
    deps.ledger.get(intakeId, ledgerMode), deps.ledger.getLive(), deps.ledger.latestReview(intakeId),
  ]);
  let prepared: Prepared | null = null;
  // Production due time: a reviewer's typed time, else the current review's
  // time, else the default rule. A review made for a different customer due
  // date no longer counts, so the time falls back to the default and must be reviewed again.
  const customerDueDate = draft?.draft.dueDate ?? null;
  const defaultDue = defaultProductionDueAt(customerDueDate);
  const reviewStaleOnCustomerDate = Boolean(review?.customerDueDate && review.customerDueDate !== customerDueDate);
  const savedDue = reviewStaleOnCustomerDate ? null : await deps.productionDueAt(record);
  let productionDueSource: Readiness["productionDueSource"] = null;
  let productionDueAt: string | null = null;
  if (productionDueOverride !== undefined) {
    productionDueAt = productionDueOverride;
    productionDueSource = productionDueOverride === savedDue ? "reviewed" : productionDueOverride === defaultDue ? "default" : "override";
  } else if (savedDue) { productionDueAt = savedDue; productionDueSource = "reviewed"; }
  else if (defaultDue) { productionDueAt = defaultDue; productionDueSource = "default"; }
  const nowMs = deps.now ? deps.now() : Date.now();
  const productionPassed = productionDueAt !== null && Date.parse(productionDueAt) <= nowMs;

  let go = push({ code: "environment", ok: deps.enabled(), message: deps.enabled() ? "Development Hub." : "Quote intake is development-only." });
  go = push(record.synthetic
    ? { code: "intake_real", ok: false, message: `${record.reference} is synthetic test data and can never be sent to Printavo.` }
    : { code: "intake_real", ok: true, message: "Not synthetic." }) && go;
  go = push(record.status === "handed_off" && record.missing.length === 0 && Boolean(draft)
    ? { code: "intake_complete", ok: true, message: "Nothing missing; handed to AI Quote Drafts." }
    : { code: "intake_complete", ok: false, message: "The request still has open questions or no draft." }) && go;
  if (draft) {
    go = push(draft.status === "draft"
      ? { code: "draft_open", ok: true, message: `Draft revision ${draft.revision} is open.` }
      : { code: "draft_open", ok: false, message: `Draft is "${draft.status}"; Printavo creation was already attempted through AI Quote Drafts.` }) && go;
    go = push(requestPreserved(record, draft.draft)) && go;
  }
  if (go && draft) {
    go = push(await deps.verifyCustomerContact(draft.draft, record.request)) && go;
  } else {
    checks.push({ code: "customer_contact", ok: false, message: "Not checked until the checks above pass." });
  }
  const sourceText = productionDueSource === "reviewed" ? "reviewed" : productionDueSource === "default" ? "default: 2 calendar days before the customer due date, 5 p.m. Eastern" : "typed override";
  checks.push(!productionDueAt
    ? { code: "production_date", ok: false, message: customerDueDate
        ? `Missing: production due date and time. The customer due date "${customerDueDate}" is not a valid date, so no default can be set. Fix the customer due date on the draft, or type a production due time.`
        : "Missing: production due date and time. The draft has no customer due date, so no default can be set. Add the customer due date on the draft, or type a production due time." }
    : productionPassed
      ? { code: "production_date", ok: false, message: `Production due time ${productionDueAt} (${sourceText}) has already passed. Type a later production due time and review it, or change the customer due date on the draft.` }
      : { code: "production_date", ok: true, message: `Production due ${productionDueAt} (${sourceText})${customerDueDate ? `; customer due ${customerDueDate}` : ""}.${reviewStaleOnCustomerDate ? " The customer due date changed since the last review, so the production time was reset to the default." : ""}` });
  // Past or missing times never reach the request builder.
  const buildDue = productionPassed ? null : productionDueAt;
  if (go && draft) {
    try {
      prepared = await deps.prepare(draft.id, expectedRevision ?? draft.revision, buildDue);
      push(prepared
        ? { code: "product_pricing", ok: true, message: `Product, vendor cost, pricing and Printavo matrix columns verified with the existing Hub rules (total ${totalOf(prepared.freshDraft)}).` }
        : { code: "product_pricing", ok: false, message: "Draft not found." });
    } catch (err) {
      push({ code: "product_pricing", ok: false, message: err instanceof Error ? err.message : "Pricing could not be verified." });
    }
  } else {
    checks.push({ code: "product_pricing", ok: false, message: "Not checked until the checks above pass." });
  }
  const evidence = deps.safeStateEvidence();
  checks.push(evidence
    ? { code: "safe_initial_state", ok: true, message: `Verified ${evidence.verifiedAt} by ${evidence.verifiedBy}: starts in ${evidence.startingStatusName}.` }
    : { code: "safe_initial_state", ok: false, message: `Not verified. ${SAFE_STATE_REQUIREMENTS.join(" ")}` });
  checks.push(existing
    ? { code: "existing_handoff", ok: false, message: existing.status === "created" ? `${ledgerMode === "live" ? "Live" : "Mock"} quote already recorded (${existing.resultQuoteId}).` : existing.status === "unknown" ? "A previous attempt has an uncertain result and is locked." : "A handoff is in progress." }
    : { code: "existing_handoff", ok: true, message: "No earlier handoff." });

  checks.push(pilotTarget(record, prepared?.freshDraft ?? draft?.draft ?? null));
  const currentDigest = prepared?.mutation ? digest(prepared.mutation) : null;
  const currentTotal = prepared ? totalOf(prepared.freshDraft) : null;
  const reviewProblems: string[] = [];
  if (!review) reviewProblems.push("no admin review of the exact request yet");
  else {
    if (review.draftId !== draft?.id || review.draftRevision !== draft?.revision) reviewProblems.push(`review was for revision ${review.draftRevision}, draft is at ${draft?.revision ?? "none"}`);
    if (review.requestDigest !== currentDigest) reviewProblems.push("the request changed since it was reviewed");
    if (review.total !== currentTotal) reviewProblems.push(`reviewed total ${review.total} ≠ current ${currentTotal ?? "unavailable"}`);
    if (review.productionDueAt !== productionDueAt) reviewProblems.push("production due time differs from the reviewed one");
    if (reviewStaleOnCustomerDate) reviewProblems.push(`customer due date changed from ${review.customerDueDate} to ${customerDueDate ?? "none"}`);
  }
  checks.push(reviewProblems.length
    ? { code: "pilot_review", ok: false, message: `Admin review: ${reviewProblems.join("; ")}.` }
    : { code: "pilot_review", ok: true, message: `Reviewed by ${review!.reviewedBy} at ${review!.reviewedAt}: total ${review!.total}, revision ${review!.draftRevision}.` });
  const gate = deps.liveGateBlockers();
  checks.push(gate.length
    ? { code: "live_gate", ok: false, message: `Live writes are off: ${gate.join(" ")}` }
    : { code: "live_gate", ok: true, message: "Live pilot switch is on and evidence is recorded." });
  checks.push(live
    ? { code: "live_once", ok: false, message: live.status === "created" ? `The one live pilot quote was already created (${live.resultVisualId ? `#${live.resultVisualId}` : live.resultQuoteId}).` : live.status === "unknown" ? "The live pilot attempt has an uncertain result and is locked until reconciled." : "The live pilot attempt is in progress." }
    : { code: "live_once", ok: true, message: "The one-time live pilot has not been used." });

  const ok = (code: CheckCode) => checks.find((c) => c.code === code)?.ok === true;
  const reviewBlockers = checks.filter((c) => REVIEW_REQUIRED.includes(c.code) && !c.ok).map((c) => c.message);
  if (!reviewBlockers.length && !prepared?.mutation) reviewBlockers.push("No exact request could be built.");
  if (!reviewBlockers.length && ok("pilot_review")) reviewBlockers.push("This exact request is already reviewed.");
  const productionDueIsPreview = productionDueSource !== "reviewed";
  const requestedProductionDueAt = deps.requestedProductionDueAt ? await deps.requestedProductionDueAt(record) : null;
  return {
    prepared,
    readiness: {
      intakeId,
      reference: record.reference,
      draftId: draft?.id ?? null,
      draftRevision: draft?.revision ?? null,
      checks,
      // A typed override is not saved; the mock write re-checks with the saved
      // or default time only, so it is never offered on an unsaved override.
      eligibleForMock: MOCK_REQUIRED.every(ok) && productionDueSource !== "override",
      eligibleForLive: LIVE_REQUIRED.every(ok),
      preview: prepared?.mutation ? { requestDigest: digest(prepared.mutation), requestPreview: prepared.mutation } : null,
      pricing: prepared?.freshDraft.pricing ?? null,
      productionDueAt,
      existing,
      live,
      review,
      pilot: PILOT,
      productionDueIsPreview,
      productionDueSource,
      customerDueDate,
      defaultProductionDueAt: defaultDue,
      requestedProductionDueAt,
      reviewBlockers,
    },
    record,
  };
}

export type HandoffOutcome =
  | { outcome: "mock_created"; handoff: HandoffRow }
  | { outcome: "duplicate"; handoff: HandoffRow };

/**
 * Runs the handoff with the given writer. Only the mock writer is accepted
 * until safe-state evidence exists, and live is refused regardless in this pass.
 */
export async function runHandoff(
  deps: HandoffDeps,
  writer: QuoteWriter,
  intakeId: string,
  input: { confirmation: string; expectedRevision: number; actor: string },
): Promise<HandoffOutcome> {
  if (input.confirmation !== CONFIRMATION_PHRASE) throw new IntakeError("invalid", `Type "${CONFIRMATION_PHRASE}" to confirm.`);
  if (writer.mode !== "mock") {
    throw new IntakeError("conflict", "The mock handoff only accepts the mock writer; live creation goes through the gated pilot path.");
  }
  const existing = await deps.ledger.get(intakeId, "mock");
  if (existing?.status === "created") return { outcome: "duplicate", handoff: existing };
  if (existing) throw new IntakeError("conflict", existing.status === "unknown" ? "A previous attempt has an uncertain result. It stays locked; verify it before doing anything else." : "A handoff for this request is already in progress.");

  const { readiness, prepared } = await checkReadiness(deps, intakeId, input.expectedRevision);
  if (readiness.draftRevision !== input.expectedRevision) throw new IntakeError("conflict", "The draft changed after you reviewed it. Reload and check again.");
  const blocked = readiness.checks.filter((c) => MOCK_REQUIRED.includes(c.code) && !c.ok);
  if (blocked.length || !prepared?.mutation) {
    const dup = blocked.find((c) => c.code === "existing_handoff");
    if (dup) {
      const row = await deps.ledger.get(intakeId, "mock");
      if (row?.status === "created") return { outcome: "duplicate", handoff: row };
    }
    throw new IntakeError("invalid", `Not ready: ${blocked.map((c) => c.message).join(" ")}`);
  }

  const claim = await deps.ledger.claim({
    intakeId,
    draftId: readiness.draftId!,
    draftRevision: input.expectedRevision,
    mode: "mock",
    requestDigest: digest(prepared.mutation),
    requestPreview: prepared.mutation,
    actor: input.actor,
  });
  if (!claim.claimed) {
    if (claim.existing.status === "created") return { outcome: "duplicate", handoff: claim.existing };
    throw new IntakeError("conflict", claim.existing.status === "unknown" ? "A previous attempt has an uncertain result. It stays locked." : "A handoff for this request is already in progress.");
  }
  try {
    const result = await writer.createQuote(prepared.mutation);
    const done = await deps.ledger.complete(claim.row.id, result);
    await deps.ledger.addEvent(intakeId, "printavo_mock_created", input.actor, { handoffId: done.id, quoteId: result.quoteId, requestDigest: done.requestDigest, draftRevision: input.expectedRevision });
    return { outcome: "mock_created", handoff: done };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    if (err instanceof WriterRejectedError) {
      await deps.ledger.release(claim.row.id);
      await deps.ledger.addEvent(intakeId, "printavo_mock_rejected", input.actor, { reason: message.slice(0, 500) });
      throw new IntakeError("invalid", `Rejected before creation; nothing was created. ${message}`);
    }
    await deps.ledger.markUnknown(claim.row.id, message.slice(0, 1000));
    await deps.ledger.addEvent(intakeId, "printavo_mock_unknown", input.actor, { reason: message.slice(0, 500) });
    throw new IntakeError("conflict", "The write returned an uncertain result. It is locked to prevent a duplicate; verify before doing anything else.");
  }
}

/** Writer for the live pilot: one non-retried quoteCreate. Errors it marks definitive were refused before creation. */
export interface LiveQuoteWriter extends QuoteWriter { mode: "live" }

export type LiveOutcome =
  | { outcome: "live_created"; handoff: HandoffRow; status: { id: string; name: string } | null; statusWarning: string | null }
  | { outcome: "duplicate"; handoff: HandoffRow };

/**
 * Records an admin review of the exact pilot request. The server rebuilds the
 * request with the given production due time and accepts the review only when
 * the digest, total and revision the admin saw still match.
 */
export async function reviewPilot(
  deps: HandoffDeps,
  intakeId: string,
  input: { expectedRevision: number; productionDueAt: string; requestDigest: string; total: string; actor: string; requestPreview?: string },
): Promise<PilotReview> {
  const { readiness } = await checkReadiness(deps, intakeId, input.expectedRevision, "live", input.productionDueAt);
  const blocked = readiness.checks.filter((c) => REVIEW_REQUIRED.includes(c.code) && !c.ok);
  if (blocked.length) throw new IntakeError("invalid", `Cannot review: ${blocked.map((c) => c.message).join(" ")}`);
  if (readiness.draftRevision !== input.expectedRevision) throw new IntakeError("conflict", `The draft changed after you opened it (you saw revision ${input.expectedRevision}, it is now ${readiness.draftRevision ?? "missing"}). Reload and review again.`);
  if (!readiness.preview) throw new IntakeError("conflict", "No exact request could be built now. Reload and review again.");
  if (readiness.preview.requestDigest !== input.requestDigest) {
    throw new IntakeError("conflict", `The request changed since you viewed it. ${describeRequestChange(input.requestPreview, input.requestDigest, readiness.preview.requestPreview)} Reload and review again.`);
  }
  const total = readiness.pricing ? readiness.pricing.reduce((t, p) => t + p.total, 0).toFixed(2) : null;
  if (total !== input.total) throw new IntakeError("conflict", `The total changed since you viewed it (now ${total ?? "unavailable"}).`);
  const review: PilotReview = {
    reviewedBy: input.actor, reviewedAt: new Date().toISOString(), draftId: readiness.draftId!, draftRevision: input.expectedRevision,
    requestDigest: input.requestDigest, total: input.total, productionDueAt: input.productionDueAt,
    customerDueDate: readiness.customerDueDate ?? undefined,
  };
  await deps.ledger.addEvent(intakeId, "pilot_reviewed", input.actor, { ...review });
  return review;
}

/**
 * Names where a rebuilt request differs from the one the admin saw, so a
 * refusal is diagnosable. Only uses the viewed text when it matches the
 * digest the admin submitted; never relaxes the exact-digest requirement.
 */
export function describeRequestChange(viewed: string | undefined, viewedDigest: string, current: string): string {
  if (!viewed || digest(viewed) !== viewedDigest) return "The request you viewed was not available to compare.";
  let start = 0;
  while (start < viewed.length && start < current.length && viewed[start] === current[start]) start++;
  let endV = viewed.length, endC = current.length;
  while (endV > start && endC > start && viewed[endV - 1] === current[endC - 1]) { endV--; endC--; }
  const ctx = 40;
  const clip = (s: string, a: number, b: number) => s.slice(Math.max(0, a - ctx), Math.min(s.length, b + ctx)).replace(/\s+/g, " ").trim();
  return `Changed part — you viewed: "${clip(viewed, start, endV)}"; now: "${clip(current, start, endC)}".`;
}

/**
 * The one live write. Every gate is re-checked here; the env/evidence gate is
 * checked before any read. A definitive refusal releases the claim; anything
 * else marks it unknown and runs a read-only reconciliation, never a retry.
 */
export async function runLiveHandoff(
  deps: HandoffDeps,
  writer: LiveQuoteWriter,
  reader: PilotReader,
  intakeId: string,
  input: { confirmation: string; expectedRevision: number; requestDigest: string; actor: string },
): Promise<LiveOutcome> {
  if (input.confirmation !== LIVE_CONFIRMATION_PHRASE) throw new IntakeError("invalid", `Type "${LIVE_CONFIRMATION_PHRASE}" to confirm.`);
  if (writer.mode !== "live") throw new IntakeError("invalid", "The live pilot needs the live writer.");
  const gate = deps.liveGateBlockers();
  if (gate.length) throw new IntakeError("conflict", `Live Printavo creation is off. ${gate.join(" ")}`);

  const live = await deps.ledger.getLive();
  if (live) {
    if (live.intakeId === intakeId && live.status === "created") return { outcome: "duplicate", handoff: live };
    throw new IntakeError("conflict", live.status === "unknown"
      ? "The live pilot attempt has an uncertain result. It stays locked; reconcile it before doing anything else."
      : live.intakeId === intakeId ? "The live pilot attempt is in progress." : "The one-time live pilot was already used by another request.");
  }

  const { readiness, prepared } = await checkReadiness(deps, intakeId, input.expectedRevision, "live");
  if (readiness.draftRevision !== input.expectedRevision) throw new IntakeError("conflict", "The draft changed after you reviewed it. Reload and check again.");
  const blocked = readiness.checks.filter((c) => LIVE_REQUIRED.includes(c.code) && !c.ok);
  if (blocked.length || !prepared?.mutation) throw new IntakeError("invalid", `Not ready: ${blocked.map((c) => c.message).join(" ") || "no request could be built."}`);
  const requestDigest = digest(prepared.mutation);
  if (requestDigest !== input.requestDigest) throw new IntakeError("conflict", "The request differs from the one you confirmed. Reload and review again.");
  assertQuoteCreateOnly(prepared.mutation);

  const claim = await deps.ledger.claim({
    intakeId, draftId: readiness.draftId!, draftRevision: input.expectedRevision, mode: "live",
    requestDigest, requestPreview: prepared.mutation, actor: input.actor,
  });
  if (!claim.claimed) {
    if (claim.existing.intakeId === intakeId && claim.existing.status === "created") return { outcome: "duplicate", handoff: claim.existing };
    throw new IntakeError("conflict", "The one-time live pilot is already claimed.");
  }

  let result: { quoteId: string; visualId: number | null };
  try {
    result = await writer.createQuote(prepared.mutation);
  } catch (err) {
    const message = (err instanceof Error ? err.message : "Unknown error").slice(0, 1000);
    if (err instanceof WriterRejectedError) {
      await deps.ledger.release(claim.row.id);
      await deps.ledger.addEvent(intakeId, "printavo_live_rejected", input.actor, { reason: message.slice(0, 500) });
      throw new IntakeError("invalid", `Printavo refused the request before creating anything. ${message}`);
    }
    await deps.ledger.markUnknown(claim.row.id, message);
    await deps.ledger.addEvent(intakeId, "printavo_live_unknown", input.actor, { reason: message.slice(0, 500) });
    const rec = await reconcileLivePilot(deps, reader, intakeId, input.actor).catch((e: unknown) => ({ outcome: "unresolved" as const, message: e instanceof Error ? e.message : "Reconciliation failed." }));
    if (rec.outcome === "reconciled") return { outcome: "live_created", handoff: rec.handoff, status: null, statusWarning: "Created (found by reconciliation after an uncertain response)." };
    throw new IntakeError("conflict", `The write returned an uncertain result and is locked. ${rec.message}`);
  }

  const done = await deps.ledger.complete(claim.row.id, result);
  await deps.ledger.addEvent(intakeId, "printavo_live_created", input.actor, { handoffId: done.id, quoteId: result.quoteId, visualId: result.visualId, requestDigest });
  // Read back the starting status (read-only). Never changes it.
  let status: { id: string; name: string } | null = null;
  let statusWarning: string | null = null;
  try {
    status = await reader.quoteStatus(result.quoteId);
    if (!status) statusWarning = "The new quote's status could not be read back.";
    else if (status.id !== REQUIRED_STARTING_STATUS.id) statusWarning = `The new quote is in "${status.name}", not the required "${REQUIRED_STARTING_STATUS.name}". Check Printavo now.`;
  } catch (err) {
    statusWarning = `Status read-back failed: ${err instanceof Error ? err.message : "unknown error"}`;
  }
  await deps.ledger.addEvent(intakeId, "pilot_status_readback", input.actor, { quoteId: result.quoteId, status, warning: statusWarning });
  return { outcome: "live_created", handoff: done, status, statusWarning };
}

/** Clock skew allowed between the claim time and Printavo's createdAt. */
const RECONCILE_SKEW_MS = 2 * 60 * 1000;

/**
 * Read-only reconciliation of an uncertain live attempt. Looks only for orders
 * on the pinned customer, with the pinned job name, created at or after the
 * claim (minus a small clock skew), so older same-name jobs never match.
 * Exactly one match resolves the row; anything else keeps it locked.
 */
export async function reconcileLivePilot(
  deps: HandoffDeps,
  reader: PilotReader,
  intakeId: string,
  actor: string,
): Promise<{ outcome: "reconciled"; handoff: HandoffRow; message: string } | { outcome: "unresolved"; message: string }> {
  const live = await deps.ledger.getLive();
  if (!live || live.intakeId !== intakeId) throw new IntakeError("not_found", "No live pilot attempt for this request.");
  if (live.status === "created") return { outcome: "reconciled", handoff: live, message: "Already recorded as created." };
  if (live.status !== "unknown") throw new IntakeError("conflict", "The live attempt is still in progress.");
  const since = new Date(new Date(live.createdAt).getTime() - RECONCILE_SKEW_MS).toISOString();
  const { complete, orders } = await reader.recentOrders(since);
  const sinceMs = Date.parse(since);
  const matches = orders.filter((o) =>
    o.customerId === PILOT.customerId && norm(o.nickname) === norm(PILOT.nickname) && Date.parse(o.createdAt) >= sinceMs);
  const detail = { since, complete, scanned: orders.length, matches: matches.map((m) => ({ id: m.id, visualId: m.visualId, kind: m.kind, createdAt: m.createdAt, status: m.statusName })) };
  if (complete && matches.length === 1) {
    const m = matches[0]!;
    const row = await deps.ledger.resolveUnknown(live.id, { quoteId: m.id, visualId: m.visualId });
    await deps.ledger.addEvent(intakeId, "pilot_reconciled", actor, detail);
    return { outcome: "reconciled", handoff: row, message: `Found the pilot quote ${m.visualId ? `#${m.visualId}` : m.id}; recorded as created.` };
  }
  await deps.ledger.addEvent(intakeId, "pilot_reconcile_unresolved", actor, detail);
  const message = !complete
    ? "The read-only lookup could not reach the attempt time; check Printavo before doing anything else."
    : matches.length === 0
      ? "No matching quote was found yet. It stays locked: a lag in Printavo's listing cannot be ruled out. Check Printavo, then reconcile again."
      : `${matches.length} matching quotes were found; resolve this in Printavo by hand.`;
  return { outcome: "unresolved", message };
}
