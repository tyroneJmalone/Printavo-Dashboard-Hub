import { pool, type StaffUser } from "@workspace/db";
import { canReadThread } from "../emailAccess/authorization";
import { missiveAccounts, missiveGet } from "../missive/client";
import {
  classifyComment,
  IGNORE_REASON_TEXT,
  MISSIVE_COMMENT_EARLIEST,
  MISSIVE_COMMENT_MAX_AGE_DAYS,
  processConversation,
  type ConversationCheck,
} from "./missiveComments";
import { createMissiveReader, type MissiveReader } from "./missiveReader";
import { extractEmailFacts, type EmailSource } from "./emailFacts";
import { createPgCustomerEmailPort } from "./customerEmailLookup";
import type { IntakeService } from "./service";
import { TYRONE_QUOTE_LABEL } from "./labelTrigger";
import { CLARIFICATION_RECIPIENT, IntakeError, type MissiveCommentEvidence, type SourceVerification } from "./types";

/** The verified account owner for this pass. Fixed, not configurable. */
export const QUOTE_INTAKE_OWNER_EMAIL = CLARIFICATION_RECIPIENT;

const CONVERSATION_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Accepts a bare Missive conversation id or a Missive link containing one. */
export function parseConversationId(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try { url = new URL(trimmed); } catch { return null; }
    if (url.hostname !== "mail.missiveapp.com") return null;
    return CONVERSATION_ID_RE.exec(url.pathname + url.hash)?.[0]?.toLowerCase() ?? null;
  }
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

let liveReader: MissiveReader | null = null;
function reader(): MissiveReader {
  liveReader ??= createMissiveReader({ get: missiveGet, accounts: missiveAccounts });
  return liveReader;
}

export class MissiveHandoffUnavailable extends Error {}

/**
 * Direct path: a signed-in admin selects one conversation in the Hub. The Hub
 * confirms it is a work conversation already in Hub correspondence that this
 * admin may read, reads ONLY that conversation's recent comments with the
 * owner's existing Missive token, and applies eligible owner comments.
 */
export async function checkMissiveConversation(
  service: IntakeService,
  staff: StaffUser,
  conversationId: string,
  now = new Date(),
): Promise<ConversationCheck> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM correspondence_threads WHERE provider = 'missive' AND provider_thread_id = $1 LIMIT 1",
    [conversationId],
  );
  const thread = rows[0];
  if (!thread || !(await canReadThread(staff, thread.id))) {
    throw new IntakeError(
      "not_found",
      "That conversation is not an authorized work conversation in Hub correspondence for your account. Nothing was read from Missive.",
    );
  }
  const owner = await reader().resolveOwner(QUOTE_INTAKE_OWNER_EMAIL);
  if (!owner) {
    throw new MissiveHandoffUnavailable(
      "None of the existing Missive connections belongs to the verified owner, so comments cannot be verified. Nothing was read.",
    );
  }
  const earliest = new Date(Math.max(MISSIVE_COMMENT_EARLIEST.getTime(), now.getTime() - MISSIVE_COMMENT_MAX_AGE_DAYS * 86_400_000));
  const comments = await reader().listComments(conversationId, owner, earliest);
  // The Hub reads the TyroneQuote organization label itself on this one conversation.
  const labeled = (await reader().conversationLabelIds(conversationId, owner)).includes(TYRONE_QUOTE_LABEL.id);
  return processConversation({
    labeled,
    emailSource: threadEmailSource(thread.id),
    service,
    conversationId,
    comments,
    owner,
    verificationMethod: "hub_connector",
    actor: `hub:${staff.email}`,
    now,
  });
}

/**
 * Customer email for "see email for details" comments: only this one
 * conversation, which the check above confirmed the signed-in admin may read.
 * Read from the Hub's own correspondence copy; nothing is fetched or sent.
 */
function threadEmailSource(threadId: string): EmailSource {
  return {
    internalDomains: ["mintprintworks.com"],
    teammateAddresses: () => createPgCustomerEmailPort().teammateAddresses(),
    async alreadyApplied(commentId) {
      const { rows } = await pool.query("SELECT 1 FROM quote_intake_events WHERE message_ref = $1 LIMIT 1", [commentId]);
      return rows.length > 0;
    },
    async loadMessages(_conversationId, before) {
      const { rows } = await pool.query<{ provider_message_id: string; from_address: string; delivered_at: Date; body_text: string }>(
        `SELECT provider_message_id, from_address, delivered_at, body_text
           FROM correspondence_messages
          WHERE thread_id = $1 AND delivered_at <= $2
          ORDER BY delivered_at DESC
          LIMIT 20`,
        [threadId, before],
      );
      return rows.map((r) => ({ messageId: r.provider_message_id, fromAddress: r.from_address, deliveredAt: new Date(r.delivered_at), bodyText: r.body_text }));
    },
    extract: extractEmailFacts,
  };
}

// ---------------------------------------------------------------------------
// Assistant path (the existing scoped context tools).
// ---------------------------------------------------------------------------

export interface AssistantVerifierDeps {
  /** Owner's Missive user id from the connector-synced directory; null when absent or ambiguous. */
  ownerUserId(): Promise<string | null>;
  /** The Hub's own mirrored copy of a comment, if the sync has seen it. */
  mirroredComment(commentId: string): Promise<{ conversationId: string; authorUserId: string | null } | null>;
  /** Whether the Hub itself has seen the TyroneQuote label on the conversation. Never the assistant's word. */
  labelSeen?(conversationId: string): Promise<boolean>;
  now(): Date;
}

export function liveAssistantVerifierDeps(): AssistantVerifierDeps {
  return {
    async ownerUserId() {
      const { rows } = await pool.query<{ provider_user_id: string }>(
        "SELECT provider_user_id FROM correspondence_provider_users WHERE provider = 'missive' AND lower(email) = $1",
        [QUOTE_INTAKE_OWNER_EMAIL],
      );
      return rows.length === 1 ? rows[0]!.provider_user_id : null;
    },
    async mirroredComment(commentId) {
      const { rows } = await pool.query<{ provider_thread_id: string; author_provider_id: string | null }>(
        `SELECT t.provider_thread_id, c.author_provider_id
           FROM correspondence_comments c JOIN correspondence_threads t ON t.id = c.thread_id
          WHERE c.provider_comment_id = $1 LIMIT 1`,
        [commentId],
      );
      const row = rows[0];
      return row ? { conversationId: row.provider_thread_id, authorUserId: row.author_provider_id } : null;
    },
    async labelSeen(conversationId) {
      // Read live from Missive with Tyler's own token; never the assistant's claim or a cached copy.
      const owner = await reader().resolveOwner(QUOTE_INTAKE_OWNER_EMAIL);
      if (!owner) return false;
      return (await reader().conversationLabelIds(conversationId, owner)).includes(TYRONE_QUOTE_LABEL.id);
    },
    now: () => new Date(),
  };
}

/**
 * Checks the evidence an authorized assistant passes for an owner comment and
 * returns the verification to record. `expect` is "request" for a new quote
 * request, or the exact intake reference for an answer.
 */
export async function verifyAssistantComment(
  deps: AssistantVerifierDeps,
  evidence: MissiveCommentEvidence,
  expect: { kind: "request" } | { kind: "answer"; reference: string },
): Promise<SourceVerification> {
  const ownerUserId = await deps.ownerUserId();
  if (!ownerUserId) throw new IntakeError("invalid", "The verified owner's Missive identity is not known to the Hub. Nothing was created.");
  const mirrored = await deps.mirroredComment(evidence.commentId);
  if (mirrored && (mirrored.conversationId !== evidence.conversationId || mirrored.authorUserId !== evidence.authorUserId)) {
    throw new IntakeError("conflict", "The comment does not match the Hub's own copy (different conversation or author). Nothing was applied.");
  }
  const now = deps.now();
  const decision = classifyComment(
    { id: evidence.commentId, conversationId: evidence.conversationId, authorUserId: evidence.authorUserId, createdAt: new Date(evidence.createdAt), text: evidence.text },
    { owner: { userId: ownerUserId, email: QUOTE_INTAKE_OWNER_EMAIL }, conversationId: evidence.conversationId, now, labeled: (await deps.labelSeen?.(evidence.conversationId)) === true },
  );
  if (decision.kind === "ignored") throw new IntakeError("invalid", `Not eligible: ${IGNORE_REASON_TEXT[decision.reason]}`);
  if (expect.kind === "request" && decision.kind !== "request") {
    throw new IntakeError("invalid", "Not eligible: a new request must be the owner's explicit create-quote comment on a TyroneQuote-labeled conversation, with no existing intake reference.");
  }
  if (expect.kind === "answer" && (decision.kind !== "answer" || decision.reference !== expect.reference)) {
    throw new IntakeError("invalid", `Not eligible: an answer must be the owner's comment that includes exactly ${expect.reference}.`);
  }
  return {
    method: mirrored ? "assistant_mirror_confirmed" : "assistant_attested",
    ownerUserId,
    commentId: evidence.commentId,
    commentCreatedAt: new Date(evidence.createdAt).toISOString(),
  };
}
