import { createHash, randomUUID } from "node:crypto";
import type { AiQuoteDraftData } from "@workspace/db";
import { IntakeError, type IntakeRecord } from "./types";

/**
 * Quote intake → Printavo handoff (development only).
 *
 * Reuses the existing AI Quote Drafts preparation (Hub recalculation, customer
 * and product verification, pricing, current Printavo matrix columns and
 * products, and the exact quoteCreate request). The write itself goes through a
 * QuoteWriter. In this pass only the MOCK writer exists: it validates the
 * request and returns a fake id. Nothing is sent to Printavo, nothing is
 * emailed, and the AI Quote Draft is not marked created.
 *
 * Live creation fails closed: there is no live writer, and the existing
 * CONFIRM QUOTE route holds every intake-linked draft until a private, safe
 * starting state is verified (see LIVE_SAFE_STATE_EVIDENCE).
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
export const LIVE_SAFE_STATE_EVIDENCE: SafeStateEvidence | null = null;

export const SAFE_STATE_REQUIREMENTS = [
  "Printavo's quoteCreate request has no status field in the Hub's adapter, so a new quote takes the account's default quote status; that status cannot be set in the same step.",
  "No verified record that the default quote status has no automations (emails, payment requests, tasks, connected-app triggers).",
  "No verified record that a new quote is hidden from the customer portal/public profile (every quote also has a public link).",
  "Production routing is NOT safe today: the request creates every line with goods status need_ordering, and Hub Purchasing's needs-ordering list includes quotes, so the new quote would appear there as something to order.",
];

export type CheckCode =
  | "environment" | "intake_real" | "intake_complete" | "draft_open" | "request_preserved"
  | "customer_contact" | "product_pricing" | "safe_initial_state" | "live_writer" | "existing_handoff";

export interface CheckItem { code: CheckCode; ok: boolean; message: string }

export interface HandoffRow {
  id: string;
  intakeId: string;
  draftId: string;
  draftRevision: number;
  mode: "mock";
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

export interface HandoffLedger {
  get(intakeId: string, mode: "mock"): Promise<HandoffRow | null>;
  /** Atomic: inserts unless a row for (intake, mode) exists; then returns that row instead. */
  claim(row: Pick<HandoffRow, "intakeId" | "draftId" | "draftRevision" | "mode" | "requestDigest" | "requestPreview" | "actor">):
    Promise<{ claimed: true; row: HandoffRow } | { claimed: false; existing: HandoffRow }>;
  complete(id: string, result: { quoteId: string; visualId: number | null }): Promise<HandoffRow>;
  markUnknown(id: string, error: string): Promise<void>;
  /** Only for a definitive rejection before anything could have been created. */
  release(id: string): Promise<void>;
  addEvent(intakeId: string, kind: string, actor: string, detail: Record<string, unknown>): Promise<void>;
}

export class WriterRejectedError extends Error {}

export interface QuoteWriter {
  mode: "mock" | "live";
  createQuote(request: string): Promise<{ quoteId: string; visualId: number | null }>;
}

/** Only quoteCreate may appear: no status changes, sends, invoices or other operations. */
export function assertQuoteCreateOnly(request: string): void {
  const ops = [...request.matchAll(/\b([A-Za-z]+)\s*\((?:input|parentId|id)\s*:/g)].map((m) => m[1]);
  if (!/^\s*mutation\s*\{\s*quoteCreate\s*\(input:/.test(request) || ops.length !== 1 || ops[0] !== "quoteCreate") {
    throw new WriterRejectedError(`Request must contain exactly one quoteCreate and nothing else (found: ${ops.join(", ") || "none"}).`);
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
  /** Existing AI Quote Drafts preparation. Throws the existing validation/conflict errors. */
  prepare(draftId: string, expectedRevision: number): Promise<{ freshDraft: AiQuoteDraftData; mutation: string } | null>;
  safeStateEvidence(): SafeStateEvidence | null;
  ledger: HandoffLedger;
}

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** The draft must still say exactly what the request said (a reviewer may add verified selections, not change the order). */
export function requestPreserved(record: IntakeRecord, draft: AiQuoteDraftData): CheckItem {
  const req = record.request;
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
    if (g.style && !norm(d.selectedProduct?.styleName ?? d.style).includes(norm(g.style))) problems.push(`style ${d.selectedProduct?.styleName ?? d.style} ≠ ${g.style}`);
    const color = d.selectedProduct?.color ?? d.color;
    if (g.color && norm(color) !== norm(g.color)) problems.push(`color ${color} ≠ ${g.color}`);
  });
  if (req.decorations.length !== draft.decorations.length) problems.push("number of decorations changed");
  req.decorations.forEach((r, i) => {
    const d = draft.decorations[i];
    if (!d) return;
    if (norm(d.location) !== norm(r.location) || norm(d.method) !== norm(r.method) || (d.colorCount ?? null) !== (r.colorCount ?? null)) {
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
  /** Always false in this pass. */
  eligibleForLive: false;
  preview: { requestDigest: string; requestPreview: string } | null;
  existing: HandoffRow | null;
}

const MOCK_REQUIRED: CheckCode[] = ["environment", "intake_real", "intake_complete", "draft_open", "request_preserved", "customer_contact", "product_pricing", "existing_handoff"];

export const digest = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * Checks every precondition, cheapest first. External reads (vendor pricing,
 * Printavo matrices/products) only happen once the intake is real, complete,
 * unchanged and has a unique verified customer/contact. Never writes.
 */
export async function checkReadiness(deps: HandoffDeps, intakeId: string, expectedRevision?: number): Promise<{ readiness: Readiness; prepared: { freshDraft: AiQuoteDraftData; mutation: string } | null }> {
  const checks: CheckItem[] = [];
  const push = (c: CheckItem) => { checks.push(c); return c.ok; };
  const loaded = await deps.loadIntake(intakeId);
  if (!loaded) throw new IntakeError("not_found", "Quote intake not found");
  const { record, draft } = loaded;
  const existing = await deps.ledger.get(intakeId, "mock");
  let prepared: { freshDraft: AiQuoteDraftData; mutation: string } | null = null;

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
  if (go && draft) {
    try {
      prepared = await deps.prepare(draft.id, expectedRevision ?? draft.revision);
      push(prepared
        ? { code: "product_pricing", ok: true, message: "Product, vendor cost, pricing and Printavo matrix columns verified with the existing Hub rules." }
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
  checks.push({ code: "live_writer", ok: false, message: "Live Printavo writes from quote intake are not built; only the mock writer exists. CONFIRM QUOTE in AI Quote Drafts also holds intake drafts." });
  checks.push(existing
    ? { code: "existing_handoff", ok: false, message: existing.status === "created" ? `Mock quote already recorded (${existing.resultQuoteId}).` : existing.status === "unknown" ? "A previous attempt has an uncertain result and is locked." : "A handoff is in progress." }
    : { code: "existing_handoff", ok: true, message: "No earlier handoff." });

  const ok = (code: CheckCode) => checks.find((c) => c.code === code)?.ok === true;
  return {
    prepared,
    readiness: {
      intakeId,
      reference: record.reference,
      draftId: draft?.id ?? null,
      draftRevision: draft?.revision ?? null,
      checks,
      eligibleForMock: MOCK_REQUIRED.every(ok),
      eligibleForLive: false,
      preview: prepared ? { requestDigest: digest(prepared.mutation), requestPreview: prepared.mutation } : null,
      existing,
    },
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
    throw new IntakeError("conflict", deps.safeStateEvidence()
      ? "Live Printavo writes from quote intake are not built in this pass."
      : "Live Printavo creation is blocked: a private, safe starting state has not been verified.");
  }
  const existing = await deps.ledger.get(intakeId, "mock");
  if (existing?.status === "created") return { outcome: "duplicate", handoff: existing };
  if (existing) throw new IntakeError("conflict", existing.status === "unknown" ? "A previous attempt has an uncertain result. It stays locked; verify it before doing anything else." : "A handoff for this request is already in progress.");

  const { readiness, prepared } = await checkReadiness(deps, intakeId, input.expectedRevision);
  if (readiness.draftRevision !== input.expectedRevision) throw new IntakeError("conflict", "The draft changed after you reviewed it. Reload and check again.");
  const blocked = readiness.checks.filter((c) => MOCK_REQUIRED.includes(c.code) && !c.ok);
  if (blocked.length || !prepared) {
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
