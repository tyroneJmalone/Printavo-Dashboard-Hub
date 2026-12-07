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
  colorCount: z.number().int().min(1).max(20).optional(),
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

const missiveSource = z.object({
  kind: z.literal("missive_flag"),
  /** Stable Missive conversation id of the email Tyler flagged. */
  conversationId: z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/),
  messageId: z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/),
  /** Only Tyler's own flag starts an intake in this pass. */
  flaggedBy: z.literal(CLARIFICATION_RECIPIENT),
});

export const submitIntakeSchema = z.object({
  /** This pass accepts synthetic examples only. */
  synthetic: z.literal(true),
  source: z.discriminatedUnion("kind", [voiceSource, missiveSource]),
  ...intakeFieldsShape,
});

export const answerIntakeSchema = z.object({
  synthetic: z.literal(true),
  intakeReference: z.string().trim().regex(/^QI-[A-F0-9]{6}$/),
  /** Stable reference of this answer (Missive message id or voice ref). Replays are ignored. */
  answerRef: z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/),
  /** Missive conversation the reply arrived in; must match the intake's thread once bound. */
  threadRef: z.string().trim().regex(/^[A-Za-z0-9._:-]{6,120}$/).optional(),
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
  sourceKind: "voice" | "missive_flag";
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
    | "draft_created" | "draft_updated" | "approved" | "reference_only_notice";
  messageRef: string | null;
  actor: string;
  detail: Record<string, unknown> | null;
  createdAt: string;
}

export interface DraftSnapshot { id: string; status: string; revision: number }

/** One serialized unit of work. Postgres: a transaction under an advisory lock. */
export interface IntakeTx {
  findBySource(kind: string, ref: string): Promise<IntakeRecord | null>;
  findByReference(reference: string): Promise<IntakeRecord | null>;
  findById(id: string): Promise<IntakeRecord | null>;
  insert(record: Omit<IntakeRecord, "id" | "createdAt" | "updatedAt">): Promise<IntakeRecord>;
  update(record: IntakeRecord): Promise<IntakeRecord>;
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
