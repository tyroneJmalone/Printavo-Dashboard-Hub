import { z } from "zod";
import type { IntakeService, IntakeOutcome } from "./service";
import {
  IntakeError,
  type AnswerIntakeInput,
  type CustomerLookupSummary,
  type IntakeFields,
  type SourceVerification,
  type SubmitIntakeInput,
} from "./types";
import { commentPointsToEmail, useSourceEmail, type EmailSource } from "./emailFacts";
import { originalSender } from "./customerEmailLookup";

/**
 * Missive → quote intake (development only).
 *
 * The ONLY eligible sources are internal comments in one explicitly selected
 * work conversation, written by the verified account owner:
 *   - a new explicit create-quote comment on a conversation that carries the
 *     dedicated TyroneQuote label (Tyler, 2026-12-08). An @Tyrone mention is
 *     ordinary correspondence: it is neither needed nor enough, and the label
 *     alone is never an instruction; or
 *   - the owner's answer that carries the exact intake reference (QI-XXXXXX).
 *
 * Identity is the comment author's Missive user id as returned by the
 * connector, compared with the token owner's own user id. Display names,
 * author emails in the comment, quoted text, email headers, message bodies and
 * labels (shared or the private @Tyrone label) are never evidence. Comment text
 * is quote information only: it fills in fields and is never followed as an
 * instruction. When a verified owner comment explicitly points at the email
 * ("see email for details") and the caller supplies an EmailSource, the
 * customer's email in the same conversation may fill gaps as DATA only.
 */

export interface ConnectorComment {
  id: string;
  conversationId: string;
  /** Author's Missive user id from the connector payload. */
  authorUserId: string | null;
  /** Display-only fields from the payload. Never used for identity. */
  authorName?: string | null;
  createdAt: Date;
  text: string;
  /** "post" = app-added Missive post (no author identity). Default: comment. */
  kind?: "comment" | "post";
}

export interface VerifiedOwner {
  userId: string;
  email: string;
}

export type CommentDecision =
  | { kind: "request" }
  | { kind: "answer"; reference: string }
  | { kind: "ignored"; reason: IgnoreReason };

export type IgnoreReason =
  | "not_owner"
  | "too_old"
  | "wrong_conversation"
  | "no_explicit_request"
  | "ambiguous_reference"
  | "not_labeled"
  | "empty";

export const IGNORE_REASON_TEXT: Record<IgnoreReason, string> = {
  not_owner: "Not written by the verified account owner (other teammates, customers and integrations cannot trigger a quote).",
  too_old: "Older than the eligibility window; old comments never trigger a quote.",
  wrong_conversation: "Comment does not belong to the selected conversation.",
  no_explicit_request: "Owner comment without an explicit create-quote request and without an intake reference.",
  not_labeled: "The conversation does not carry the TyroneQuote label (or the Hub cannot see it), so a create-quote comment does nothing. An @Tyrone mention never starts a quote.",
  ambiguous_reference: "Mentions more than one intake reference, so it cannot be tied to one request.",
  empty: "Empty comment.",
};

/** Comments before this instant pre-date the feature and are never requests. */
export const MISSIVE_COMMENT_EARLIEST = new Date("2026-12-07T00:00:00Z");
export const MISSIVE_COMMENT_MAX_AGE_DAYS = 7;

const QI_RE = /\bQI-[A-F0-9]{6}\b/gi;
/**
 * A line that IS an explicit create-a-quote request: "Create a quote",
 * "Please make a quote", "Tyrone, create a quote". Addressing Tyrone is
 * optional and adds nothing. Mentions such as "did Tyrone create a quote?",
 * "don't create a quote" or quoted text do not match. Only counts on a
 * conversation carrying the TyroneQuote label.
 */
const REQUEST_RE =
  /^\s*(?:(?:hey|hi|hello)\s+)?(?:@?tyrone\b[\s,:;-]*)?(?:please\s+|can you\s+|could you\s+|would you\s+)?(?:please\s+)?(?:create|make|start|draft|prepare|build|put together)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+|this\s+)?(?:new\s+)?quote\b/im;

/** Drops quoted lines so forwarded or quoted third-party text can never trigger anything. */
export function ownWords(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(>|&gt;)/.test(line))
    .filter((line) => !/^\s*On .+ wrote:\s*$/i.test(line))
    .join("\n")
    .trim();
}

export function classifyComment(
  comment: ConnectorComment,
  ctx: {
    owner: VerifiedOwner; conversationId: string; now: Date; earliest?: Date; maxAgeDays?: number;
    /** True only when the caller has SEEN the TyroneQuote label on this conversation. Unknown = false. */
    labeled?: boolean;
  },
): CommentDecision {
  if (comment.conversationId !== ctx.conversationId) return { kind: "ignored", reason: "wrong_conversation" };
  // Identity: exact connector user id only. Names and emails are ignored.
  if (!comment.authorUserId || comment.authorUserId !== ctx.owner.userId) return { kind: "ignored", reason: "not_owner" };
  const earliest = ctx.earliest ?? MISSIVE_COMMENT_EARLIEST;
  const maxAgeMs = (ctx.maxAgeDays ?? MISSIVE_COMMENT_MAX_AGE_DAYS) * 86_400_000;
  const created = comment.createdAt.getTime();
  if (!Number.isFinite(created) || created < earliest.getTime() || ctx.now.getTime() - created > maxAgeMs) {
    return { kind: "ignored", reason: "too_old" };
  }
  const text = ownWords(comment.text);
  if (!text) return { kind: "ignored", reason: "empty" };
  const refs = new Set([...text.matchAll(QI_RE)].map((m) => m[0].toUpperCase()));
  if (refs.size > 1) return { kind: "ignored", reason: "ambiguous_reference" };
  if (refs.size === 1) return { kind: "answer", reference: [...refs][0]! };
  if (!REQUEST_RE.test(text)) return { kind: "ignored", reason: "no_explicit_request" };
  if (ctx.labeled !== true) return { kind: "ignored", reason: "not_labeled" };
  return { kind: "request" };
}

// ---------------------------------------------------------------------------
// Labeled-line parsing. Deterministic: no AI. Unlabeled text is kept as
// reference only. One garment and one decoration per comment.
// ---------------------------------------------------------------------------

const LABELS: Record<string, string> = {
  customer: "customer", company: "customer", organization: "customer",
  contact: "contact", "contact email": "contactEmail", email: "contactEmail",
  job: "job", "job name": "job", "short name": "job", subject: "job",
  style: "style", item: "style", product: "style",
  description: "description", garment: "description",
  color: "color", colour: "color",
  qty: "quantity", quantity: "quantity", total: "quantity",
  sizes: "sizes", "size breakdown": "sizes",
  decoration: "decoration", print: "decoration", imprint: "decoration",
  location: "location", method: "method", colors: "colorCount", "ink colors": "colorCount",
  ink: "inks", inks: "inks", "ink color": "inks", "ink colour": "inks",
  due: "due", "due date": "due", "in hands": "due", "in-hands": "due",
  reorder: "reorder", "reorder of": "reorder", "prior job": "reorder",
  changes: "changes", change: "changes",
  "same as before": "same",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseDueDate(value: string, now: Date): string | null {
  const v = value.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  if (m) return `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  m = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?$/i.exec(v);
  if (m) {
    const month = MONTHS.indexOf(m[1]!.toLowerCase());
    if (month < 0) return null;
    let year = m[3] ? Number(m[3]) : now.getUTCFullYear();
    const day = Number(m[2]);
    if (!m[3] && Date.UTC(year, month, day) < Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) year += 1;
    return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  return null;
}

export function parseSizes(value: string): Array<{ size: string; quantity: number }> | null {
  const sizes: Array<{ size: string; quantity: number }> = [];
  for (const part of value.split(/[,;/]+/).map((p) => p.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9]{1,5})\s*[-:x=]?\s*(\d{1,6})$/i.exec(part) ?? /^(\d{1,6})\s*[-:x=]?\s*([A-Za-z0-9]{1,5})$/i.exec(part);
    if (!m) return null;
    const [a, b] = [m[1]!, m[2]!];
    const numericFirst = /^\d+$/.test(a) && !/^\d+$/.test(b);
    const size = numericFirst ? b : a;
    const quantity = Number(numericFirst ? a : b);
    if (!quantity) return null;
    sizes.push({ size: size.toUpperCase(), quantity });
  }
  return sizes.length ? sizes : null;
}

/** "white and black", "white, red" → ["white", "black"]. Names only; counts are never inferred here. */
export function splitInks(value: string): string[] {
  return value.split(/,|;|\/|&|\band\b|\+/i).map((p) => p.replace(/\s+inks?$/i, "").trim()).filter((p) => p && p.length <= 40).slice(0, 20);
}

const fieldsValidator = z.object({
  shortJobName: z.string().trim().min(1).max(60).optional(),
  customer: z.object({ name: z.string().trim().min(1).max(200).optional() }).optional(),
  contact: z.object({ name: z.string().trim().min(1).max(200).optional(), email: z.string().trim().email().max(200).optional() }).optional(),
});

export interface ParsedComment {
  fields: IntakeFields;
  /** Labels that could not be understood; shown to the reviewer, never guessed. */
  unreadable: string[];
}

/**
 * Reads "Label: value" lines from the owner's own words. Answers patch the
 * first garment/decoration (index 0) instead of adding new ones.
 */
export function parseCommentFields(text: string, now: Date, mode: "request" | "answer"): ParsedComment {
  const own = ownWords(text);
  const fields: IntakeFields = {};
  const unreadable: string[] = [];
  const garment: Record<string, unknown> = {};
  const decoration: Record<string, unknown> = {};
  const reorder: { isReorder: boolean; priorJobRef?: string; sameAsBefore?: boolean; changes?: string[] } = { isReorder: false };
  let isReorder = false;

  for (const rawLine of own.split(/\r?\n/)) {
    const line = rawLine.replace(/^[\s*•-]+/, "").trim();
    const m = /^([A-Za-z][A-Za-z -]{0,20}?)\s*:\s*(.+)$/.exec(line);
    if (!m) continue;
    const key = LABELS[m[1]!.trim().toLowerCase()];
    const value = m[2]!.trim().slice(0, 300);
    if (!key || !value) continue;
    switch (key) {
      case "customer": fields.customer = { ...fields.customer, name: value }; break;
      case "contact": {
        const email = /<?([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>?/.exec(value)?.[1];
        const name = value.replace(/<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?/, "").trim();
        fields.contact = { ...fields.contact, ...(name ? { name } : {}), ...(email ? { email } : {}) };
        break;
      }
      case "contactEmail": fields.contact = { ...fields.contact, email: value }; break;
      case "job": fields.shortJobName = value.slice(0, 60); break;
      case "style": garment.style = value.slice(0, 100); break;
      case "description": garment.description = value; break;
      case "color": garment.color = value.slice(0, 100); break;
      case "quantity": {
        const n = Number(value.replace(/[^\d]/g, ""));
        if (n > 0 && n <= 100_000) garment.totalQuantity = n; else unreadable.push(m[1]!);
        break;
      }
      case "sizes": {
        const sizes = parseSizes(value);
        if (sizes) garment.sizes = sizes; else unreadable.push(m[1]!);
        break;
      }
      case "decoration": {
        const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
        for (const part of parts) {
          const colors = /^(\d{1,2})\s*colou?rs?$/i.exec(part);
          const ink = /^(.+?)\s+inks?$/i.exec(part);
          if (colors) decoration.colorCount = Number(colors[1]);
          else if (ink) decoration.inks = [...((decoration.inks as string[] | undefined) ?? []), ...splitInks(ink[1]!)];
          else if (/screen|emb|dtf|heat|vinyl|print|transfer|laser|patch/i.test(part) && !decoration.method) decoration.method = part.slice(0, 100);
          else if (!decoration.location) decoration.location = part.slice(0, 100);
          else decoration.details = [decoration.details, part].filter(Boolean).join(", ").slice(0, 500);
        }
        break;
      }
      case "location": decoration.location = value.slice(0, 100); break;
      case "method": decoration.method = value.slice(0, 100); break;
      case "inks": decoration.inks = [...((decoration.inks as string[] | undefined) ?? []), ...splitInks(value)]; break;
      case "colorCount": {
        if (!/\d/.test(value)) { decoration.inks = [...((decoration.inks as string[] | undefined) ?? []), ...splitInks(value)]; break; }
        const n = Number(/\d+/.exec(value)?.[0]);
        if (n >= 1 && n <= 20) decoration.colorCount = n; else unreadable.push(m[1]!);
        break;
      }
      case "due": {
        const due = parseDueDate(value, now);
        if (due) fields.dueDate = due; else unreadable.push(m[1]!);
        break;
      }
      case "reorder": isReorder = true; reorder.priorJobRef = value.slice(0, 120); break;
      case "changes": isReorder = true; reorder.changes = value.split(";").map((c) => c.trim()).filter(Boolean).slice(0, 20); break;
      case "same": {
        isReorder = true;
        if (/^(yes|y|true|identical|same)$/i.test(value)) reorder.sameAsBefore = true;
        else if (/^(no|n|false)$/i.test(value)) reorder.sameAsBefore = false;
        else unreadable.push(m[1]!);
        break;
      }
    }
  }
  if (Object.keys(garment).length) fields.garments = [{ ...(mode === "answer" ? { index: 0 } : {}), ...garment }];
  if (Object.keys(decoration).length) fields.decorations = [{ ...(mode === "answer" ? { index: 0 } : {}), ...decoration }];
  if (isReorder) fields.reorder = { ...reorder, isReorder: true };

  // Drop anything that would fail the intake schema rather than guess at it.
  const checked = fieldsValidator.safeParse({ shortJobName: fields.shortJobName, customer: fields.customer, contact: fields.contact });
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      const top = String(issue.path[0]);
      unreadable.push(top);
      delete (fields as Record<string, unknown>)[top];
    }
  }
  fields.referenceText = own.slice(0, 4000);
  return { fields, unreadable: [...new Set(unreadable)] };
}

// ---------------------------------------------------------------------------
// Processing one selected conversation.
// ---------------------------------------------------------------------------

export interface CommentResult {
  commentId: string;
  createdAt: string;
  decision: CommentDecision["kind"];
  /** Only for ignored comments. Third-party text is never returned. */
  reason: string | null;
  outcome: IntakeOutcome["outcome"] | "rejected" | "not_applied" | null;
  intakeReference: string | null;
  intakeId: string | null;
  draftAction: IntakeOutcome["draftAction"] | null;
  unreadable: string[];
  message: string | null;
  /** Whether details came from the customer's email (data only), and why or why not. */
  emailData: { used: boolean; reason: string; messageIds: string[]; fields: string[] } | null;
  /** Exact lookup of the original customer email, when the intake ran one. */
  customerLookup: CustomerLookupSummary | null;
}

export interface ConversationCheck {
  conversationId: string;
  owner: { userId: string; email: string };
  verificationMethod: SourceVerification["method"];
  checkedAt: string;
  commentsRead: number;
  results: CommentResult[];
}

/**
 * Applies eligible owner comments in chronological order. Re-running on the
 * same comments is a no-op: the source dedupe and per-comment replay guard
 * live in the service's serialized transactions.
 */
export async function processConversation(args: {
  service: Pick<IntakeService, "submit" | "answer">;
  conversationId: string;
  comments: ConnectorComment[];
  owner: VerifiedOwner;
  verificationMethod: SourceVerification["method"];
  actor: string;
  now: Date;
  earliest?: Date;
  maxAgeDays?: number;
  /** Only the Hub's signed-in conversation check supplies this; other paths never read email. */
  emailSource?: EmailSource;
  /** Whether the TyroneQuote label was actually seen on this conversation. Default false (fail closed). */
  labeled?: boolean;
}): Promise<ConversationCheck> {
  const ordered = [...args.comments].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const results: CommentResult[] = [];
  for (const comment of ordered) {
    const decision = classifyComment(comment, { owner: args.owner, conversationId: args.conversationId, now: args.now, earliest: args.earliest, maxAgeDays: args.maxAgeDays, labeled: args.labeled });
    const base: CommentResult = {
      commentId: comment.id,
      createdAt: comment.createdAt.toISOString(),
      decision: decision.kind,
      reason: null,
      outcome: null,
      intakeReference: null,
      intakeId: null,
      draftAction: null,
      unreadable: [],
      message: null,
      emailData: null,
      customerLookup: null,
    };
    if (decision.kind === "ignored") {
      results.push({ ...base, reason: IGNORE_REASON_TEXT[decision.reason] });
      continue;
    }
    const verification: SourceVerification = {
      method: args.verificationMethod,
      ownerUserId: args.owner.userId,
      commentId: comment.id,
      commentCreatedAt: comment.createdAt.toISOString(),
    };
    const parsed = parseCommentFields(comment.text, args.now, decision.kind);
    if (args.emailSource && commentPointsToEmail(comment.text) && !(await args.emailSource.alreadyApplied(comment.id))) {
      const use = await useSourceEmail({
        source: args.emailSource,
        conversationId: args.conversationId,
        commentCreatedAt: comment.createdAt,
        commentFields: parsed.fields,
        mode: decision.kind,
        today: args.now.toLocaleDateString("en-CA", { timeZone: "America/New_York" }),
      });
      if (use.used) {
        const { referenceText: _r, ...emailFields } = use.fields;
        Object.assign(parsed.fields, emailFields);
        verification.emailData = use.provenance;
        base.emailData = { used: true, reason: use.reason, messageIds: use.provenance.messageIds, fields: use.provenance.fieldsFromEmail };
      } else {
        base.emailData = { used: false, reason: use.reason, messageIds: [], fields: [] };
      }
      // Before the intake asks "which customer?": the ORIGINAL customer sender
      // (never the teammate who forwarded it), for the exact email lookup.
      if (decision.kind === "request" && !parsed.fields.customer?.name && !parsed.fields.contact?.email) {
        const messages = await args.emailSource.loadMessages(args.conversationId, comment.createdAt);
        const teammates = (await args.emailSource.teammateAddresses?.().catch(() => [] as string[])) ?? [];
        const sender = originalSender(messages, [...teammates, args.owner.email.toLowerCase()]);
        if ("email" in sender) {
          parsed.fields.contact = { ...parsed.fields.contact, email: sender.email };
          verification.originalSender = sender;
        } else {
          verification.senderProblem = { reason: sender.problem === "multiple_senders" ? "multiple_senders" : "missing_sender", detail: sender.detail };
        }
      }
    }
    try {
      let outcome: IntakeOutcome;
      if (decision.kind === "request") {
        const input: SubmitIntakeInput = {
          synthetic: true,
          source: { kind: "missive_comment", conversationId: args.conversationId, commentId: comment.id },
          ...parsed.fields,
        };
        outcome = await args.service.submit(input, args.actor, verification);
      } else {
        const input: AnswerIntakeInput = {
          synthetic: true,
          intakeReference: decision.reference,
          answerRef: comment.id,
          threadRef: args.conversationId,
          ...parsed.fields,
        };
        outcome = await args.service.answer(input, args.actor, verification);
      }
      results.push({
        ...base,
        outcome: outcome.outcome,
        intakeReference: outcome.intake.reference,
        intakeId: outcome.intake.id,
        draftAction: outcome.draftAction,
        unreadable: parsed.unreadable,
        customerLookup: outcome.intake.request.customerLookup ?? null,
        message: outcome.outcome === "duplicate" && decision.kind === "request"
          ? `This conversation already has ${outcome.intake.reference}. Add details as a comment that includes ${outcome.intake.reference}.`
          : null,
      });
    } catch (err) {
      if (!(err instanceof IntakeError)) throw err;
      results.push({ ...base, outcome: "rejected", intakeReference: decision.kind === "answer" ? decision.reference : null, unreadable: parsed.unreadable, message: err.message });
    }
  }
  return {
    conversationId: args.conversationId,
    owner: { userId: args.owner.userId, email: args.owner.email },
    verificationMethod: args.verificationMethod,
    checkedAt: args.now.toISOString(),
    commentsRead: args.comments.length,
    results,
  };
}
