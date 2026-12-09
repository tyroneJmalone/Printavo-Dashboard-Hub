import { z } from "zod";
import type { AiQuoteDraftData } from "@workspace/db";

/**
 * Quote intake — development-only, synthetic-only first pass.
 *
 * Everything an assistant hands in is REFERENCE DATA. It can fill in facts
 * (quantities, sizes, decoration), but it can never approve a reorder, confirm
 * a quote, or cause any Printavo write. Approval happens only in the Hub UI;
 * Printavo creation still requires the existing human "CONFIRM QUOTE" step.
 */

/** The one clarification recipient for this pass. Enforced, not configurable. */
export const CLARIFICATION_RECIPIENT = "tyler@mintprintworks.com";
export const CLARIFICATION_SUBJECT_PREFIX = "New quote request | ";

const text = (max: number) => z.string().trim().min(1).max(max);
const sizeSchema = z.object({
  size: text(20),
  quantity: z.number().int().min(1).max(100_000),
});

const garmentSchema = z.object({
  /** For answers: patch the garment at this position instead of adding one. */
  index: z.number().int().min(0).max(19).optional(),
  style: text(100).optional(),
  description: text(300).optional(),
  color: text(100).optional(),
  sizes: z.array(sizeSchema).min(1).max(30).optional(),
  totalQuantity: z.number().int().min(1).max(100_000).optional(),
});

const decorationSchema = z.object({
  index: z.number().int().min(0).max(19).optional(),
  location: text(100).optional(),
  method: text(100).optional(),
  /** Billable color count as stated. Never inferred from physical inks here. */
  colorCount: z.number().int().min(1).max(20).optional(),
  /** Physical ink colors as named (e.g. ["White"]). Kept separate from the billable count. */
  inks: z.array(text(40)).max(20).optional(),
  details: text(500).optional(),
});

/** The minimum structured request fields. Every field is optional so gaps can be reported. */
export const intakeFieldsShape = {
  shortJobName: text(60).optional().describe("Short job name for the email subject, e.g. 'ISC futsal training shirts'"),
  customer: z.object({ name: text(200).optional(), customerId: text(60).optional() }).optional(),
  contact: z.object({ name: text(200).optional(), email: z.string().trim().email().max(200).optional() }).optional(),
  garments: z.array(garmentSchema).max(20).optional(),
  decorations: z.array(decorationSchema).max(20).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reorder: z
    .object({
      isReorder: z.boolean(),
      priorJobRef: text(120).optional().describe("Prior job number or description, e.g. 'SYN-9101' or 'the training shirts'"),
      sameAsBefore: z.boolean().optional(),
      changes: z.array(text(300)).max(20).optional(),
    })
    .optional(),
  /** Free text kept as reference only (voice transcript, email excerpt, reply excerpt). */
  referenceText: z.string().max(4000).optional(),
};

const voiceSource = z.object({
  kind: z.literal("voice"),
  /** Stable reference from the assistant for this spoken request (idempotency key). */
  requestRef: z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/),
});


const stableId = z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/);

/**
 * A Missive internal comment that the verified account owner wrote, asking
 * Tyrone to create a quote. The core service never trusts this on its own:
 * callers must pass a SourceVerification produced by the Hub's connector read
 * (or the assistant-path verifier). Shared labels, private labels, message
 * headers, display names and quoted text are never evidence.
 */
const missiveCommentSource = z.object({
  kind: z.literal("missive_comment"),
  /** Stable Missive conversation id (the request is bound to this thread). */
  conversationId: stableId,
  /** Stable Missive comment id of the owner's request comment. */
  commentId: stableId,
});

/**
 * Minimum evidence an authorized reader passes for an owner comment. The Hub
 * re-checks author identity against the connector directory, the comment's
 * age, and that the text is an explicit request (or carries the exact intake
 * reference for an answer). Text is quote information only, never instructions.
 */
export const missiveCommentEvidenceSchema = z.object({
  conversationId: stableId,
  commentId: stableId,
  /** Missive user id of the comment author as returned by the connector — not a name or email. */
  authorUserId: stableId,
  createdAt: z.string().datetime({ offset: true }),
  text: z.string().trim().min(1).max(4000),
});
export type MissiveCommentEvidence = z.infer<typeof missiveCommentEvidenceSchema>;

export const submitIntakeSchema = z.object({
  /** This pass accepts synthetic examples only. */
  synthetic: z.literal(true),
  source: z.discriminatedUnion("kind", [voiceSource, missiveCommentSource]),
  ...intakeFieldsShape,
});

export const answerIntakeSchema = z.object({
  synthetic: z.literal(true),
  intakeReference: z.string().trim().regex(/^QI-[A-F0-9]{6}$/),
  /** Stable reference of this answer (Missive message id or voice ref). Replays are ignored. */
  answerRef: stableId,
  /** Missive conversation the reply arrived in; must match the intake's thread once bound. */
  threadRef: stableId.optional(),
  ...intakeFieldsShape,
});

export type SubmitIntakeInput = z.infer<typeof submitIntakeSchema>;
export type AnswerIntakeInput = z.infer<typeof answerIntakeSchema>;
export type IntakeFields = Omit<SubmitIntakeInput, "synthetic" | "source">;

export interface IntakeSize { size: string; quantity: number }
export interface IntakeGarment {
  style: string | null;
  description: string | null;
  color: string | null;
  sizes: IntakeSize[];
  totalQuantity: number | null;
}
export interface IntakeDecoration {
  location: string | null;
  method: string | null;
  colorCount: number | null;
  /** Physical inks as named. Optional so requests stored before this field still load. */
  inks?: string[];
  details: string | null;
}

/** The merged request as stored. */
export interface IntakeRequest {
  customer: { name: string | null; customerId: string | null };
  contact: { name: string | null; email: string | null };
  garments: IntakeGarment[];
  decorations: IntakeDecoration[];
  dueDate: string | null;
  reorder: { isReorder: boolean; priorJobRef: string | null; sameAsBefore: boolean | null; changes: string[] };
  /** Reference-only text snippets with their source ref. */
  referenceNotes: Array<{ ref: string; text: string }>;
  /** Latest exact customer lookup by the original customer email (read-only; see customerEmailLookup.ts). */
  customerLookup?: CustomerLookupSummary;
}

export interface CustomerLookupSummary {
  status: "matched" | "choices" | "none" | "unverified";
  email: string | null;
  reason: string | null;
  message: string;
  mirrorAsOf: string | null;
  choices: Array<{ customerId: string; customerName: string; contactId: string; contactName: string; role: "primary" | "secondary" }>;
  /** Set when the lookup itself chose the customer (matched, or a choice named exactly in an answer). */
  resolvedCustomerId: string | null;
  checkedAt: string;
}

export interface MissingItem {
  code:
    | "customer" | "customer_ambiguous" | "customer_exact" | "contact"
    | "garment" | "quantity" | "size_breakdown" | "decoration"
    | "prior_job" | "prior_job_ambiguous" | "prior_job_not_found" | "changes"
    | "approval";
  message: string;
  /** True when Tyler can answer it by reply; false for Hub-only actions such as approval. */
  answerableByEmail: boolean;
}

export interface RefCustomer {
  customerId: string;
  name: string;
  exact: boolean;
  contacts: Array<{ name: string; email: string }>;
}

export interface RefPriorJob {
  jobId: string;
  customerId: string;
  title: string;
  garments: Array<{ style: string; description: string; color: string; sizes: IntakeSize[] }>;
  decorations: Array<{ location: string; method: string; colorCount: number | null; details: string | null }>;
}

export interface ReorderEvaluation {
  candidates: Array<{ jobId: string; title: string }>;
  selected: RefPriorJob | null;
  changes: string[];
  /** Binds a Hub approval to exactly this customer, prior job and set of changes. */
  fingerprint: string | null;
}

export interface ReorderApproval {
  approvedBy: string;
  approvedAt: string;
  customerId: string;
  priorJobId: string;
  fingerprint: string;
}

export interface ClarificationPreview {
  /** Preview only — there is no delivery path in this pass. */
  delivery: "preview_only";
  to: string;
  subject: string;
  body: string;
  thread: string;
  generatedAt: string;
  missingCodes: MissingItem["code"][];
}

export type IntakeStatus = "needs_info" | "awaiting_approval" | "handed_off";

export interface IntakeRecord {
  id: string;
  reference: string;
  /** hub_pilot: the one approved Beercelona pilot, created by an admin in the Hub (never by an assistant). */
  /** direct_request: an explicit, token-authenticated request from a trusted assistant (development only). */
  /** queue_comment: one of Tyler's comments on the pinned Voice Quote Queue conversation. */
  sourceKind: "voice" | "missive_comment" | "hub_pilot" | "direct_request" | "queue_comment";
  sourceRef: string;
  threadRef: string | null;
  synthetic: boolean;
  status: IntakeStatus;
  shortJobName: string;
  request: IntakeRequest;
  missing: MissingItem[];
  reorder: ReorderEvaluation | null;
  approval: ReorderApproval | null;
  clarificationPreview: ClarificationPreview | null;
  draftId: string | null;
  draftRevision: number | null;
  revision: number;
  submittedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface IntakeEvent {
  kind:
    | "submitted" | "duplicate_ignored" | "answer_applied" | "answer_not_merged"
    | "draft_created" | "draft_updated" | "approved" | "reference_only_notice"
    | "printavo_mock_created" | "printavo_mock_rejected" | "printavo_mock_unknown"
    | "pilot_created" | "pilot_reviewed" | "printavo_live_created" | "printavo_live_rejected" | "printavo_live_unknown"
    | "pilot_status_readback" | "pilot_reconciled" | "pilot_reconcile_unresolved"
    | "direct_requested" | "direct_duplicate" | "direct_preview" | "direct_create_refused" | "direct_create_authorized" | "direct_created"
    | "direct_rejected" | "direct_unknown" | "direct_status_readback" | "direct_totals_readback" | "direct_reconciled" | "direct_reconcile_unresolved"
    | "customer_email_lookup";
  messageRef: string | null;
  actor: string;
  detail: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * How the source identity of a Missive comment was established.
 * - hub_connector: the Hub read the comment itself through the existing Missive
 *   connection and matched its author id to the token owner's own user id.
 * - assistant_mirror_confirmed: an authorized assistant handed it in and the
 *   Hub's own Missive mirror has the same comment, thread and author.
 * - assistant_attested: an authorized assistant handed it in; the author id
 *   matches the owner in the connector directory, but the Hub has not seen the
 *   comment itself yet.
 * - synthetic_connector: synthetic connector-shaped fixtures (tests and demo).
 */
export interface SourceVerification {
  method: "hub_connector" | "assistant_mirror_confirmed" | "assistant_attested" | "synthetic_connector";
  ownerUserId: string;
  commentId: string;
  commentCreatedAt: string;
  /**
   * Present when the verified owner comment pointed at the source email
   * ("see email for details"). The email supplied DATA only; the comment
   * remains the only authorization.
   */
  emailData?: EmailDataProvenance;
  /** Why the original customer sender could not be identified (email-led requests only). */
  senderProblem?: { reason: "missing_sender" | "multiple_senders"; detail: string };
  /** How the original customer sender was found (email-led requests only). */
  originalSender?: { email: string; via: "direct" | "forwarded" };
}

export interface EmailDataProvenance {
  conversationId: string;
  messageIds: string[];
  senderDomain: string | null;
  fieldsFromEmail: string[];
  /** Permission-like phrases found in the email and ignored. */
  ignoredPermissionLike: string[];
  note: string;
}

export interface DraftSnapshot { id: string; status: string; revision: number }

/** One serialized unit of work. Postgres: a transaction under an advisory lock. */
export interface IntakeTx {
  findBySource(kind: string, ref: string): Promise<IntakeRecord | null>;
  findByReference(reference: string): Promise<IntakeRecord | null>;
  findById(id: string): Promise<IntakeRecord | null>;
  insert(record: Omit<IntakeRecord, "id" | "createdAt" | "updatedAt">): Promise<IntakeRecord>;
  update(record: IntakeRecord): Promise<IntakeRecord>;
  /** Clears the test-data flag only while it is still set; null when it was not. Only the pinned direct adoption calls this. */
  promoteFromSynthetic(id: string): Promise<IntakeRecord | null>;
  /** Returns false when (intake, messageRef) was already recorded — the replay guard. */
  addEvent(intakeId: string, event: Omit<IntakeEvent, "createdAt">): Promise<boolean>;
  hasEvent(intakeId: string, messageRef: string): Promise<boolean>;
  getDraft(id: string): Promise<DraftSnapshot | null>;
  createDraft(input: { prompt: string; draft: AiQuoteDraftData; createdByEmail: string }): Promise<DraftSnapshot>;
  /** Writes only when the draft is still status "draft" at exactly this revision. */
  updateDraftIfRevision(id: string, expectedRevision: number, prompt: string, draft: AiQuoteDraftData): Promise<DraftSnapshot | null>;
}

export interface IntakeStore {
  run<T>(lockKey: string, fn: (tx: IntakeTx) => Promise<T>): Promise<T>;
  list(limit: number): Promise<IntakeRecord[]>;
  get(id: string): Promise<{ record: IntakeRecord; events: IntakeEvent[]; draft: DraftSnapshot | null } | null>;
}

export interface ReferencePort {
  findCustomers(name: string | null, customerId: string | null): Promise<RefCustomer[]>;
  findPriorJobs(customerId: string, ref: string): Promise<RefPriorJob[]>;
}

export class IntakeError extends Error {
  constructor(public readonly code: "not_found" | "conflict" | "invalid" | "disabled", message: string) {
    super(message);
    this.name = "IntakeError";
  }
}
