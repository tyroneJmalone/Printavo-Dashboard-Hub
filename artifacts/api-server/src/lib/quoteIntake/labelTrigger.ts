import type { IntakeService } from "./service";
import { processConversation, type ConnectorComment, type ConversationCheck, type VerifiedOwner } from "./missiveComments";
import type { SourceVerification } from "./types";

/**
 * TyroneQuote label routing (development only, Tyler 2026-12-08).
 *
 * The dedicated Missive label "TyroneQuote" marks conversations meant for quote
 * intake, separate from ordinary @Tyrone correspondence. The label is a ROUTING
 * FILTER ONLY: it never creates anything and never counts as permission.
 *
 * Two paths:
 *  - Voice: Tyrone posts compiled details in a private "Voice Quote: <customer>"
 *    conversation and applies the label last. Authority for a voice request is
 *    Tyrone's own token-authenticated Hub call (submit_quote_intake with a voice
 *    source), never the Missive post or label: a post is authored by whatever
 *    token wrote it, so it cannot prove who spoke. Seeing the label after the post
 *    only links the conversation to an intake that call already created.
 *  - Comment: on a labeled conversation, Tyler's own explicit create-quote comment
 *    (verified by connector user id, exactly as before) starts the existing intake.
 *
 * Retries and replays are deduped by the existing intake service (one open
 * request per source, per-comment replay guard).
 *
 * Visibility: Missive's API exposes only organization (shared) labels. Tyler's
 * original personal label was invisible; on 2026-12-08 he made TyroneQuote an
 * organization label, which the Hub's existing credential reads (read-only probe).
 * Live callers read the label on the ONE conversation being checked; anything
 * unreadable counts as unlabeled.
 */
export const TYRONE_QUOTE_LABEL = { name: "TyroneQuote", id: "01a2572e-f019-78f7-bbd9-11a9e9cb19da" } as const;

const VOICE_SUBJECT_RE = /^\s*Voice Quote:\s*(\S.{0,199})$/i;

export interface LabelSnapshot {
  conversationId: string;
  subject: string | null;
  /** Label ids the Hub itself read for this conversation. Never an assistant's claim. */
  labelIds: string[];
  /** When the Hub first saw the label on this conversation (no Missive timestamp exists for label changes). */
  labelFirstSeenAt: Date | null;
  /** Integration posts on the conversation. The author is a token, never a person. */
  posts: Array<{ id: string; createdAt: Date }>;
  comments: ConnectorComment[];
}

export function hasTyroneQuoteLabel(s: LabelSnapshot): boolean {
  return s.labelIds.includes(TYRONE_QUOTE_LABEL.id);
}

/** The voice request ref Tyrone must use when handing the same request to the Hub. */
export const voiceRequestRef = (conversationId: string) => `missive-voice:${conversationId}`;

export type VoiceDecision =
  | { kind: "not_voice" }
  | { kind: "waiting"; reason: string }
  | { kind: "linked"; requestRef: string; customerName: string }
  | { kind: "unverified"; reason: string };

export async function evaluateVoiceConversation(
  s: LabelSnapshot,
  deps: { voiceIntakeFromAuthenticatedAssistant(requestRef: string): Promise<boolean> },
): Promise<VoiceDecision> {
  const m = s.subject ? VOICE_SUBJECT_RE.exec(s.subject) : null;
  if (!m) return { kind: "not_voice" };
  if (!hasTyroneQuoteLabel(s)) return { kind: "waiting", reason: "The TyroneQuote label has not been applied (or the Hub cannot see it) yet." };
  if (s.posts.length === 0) return { kind: "waiting", reason: "Labeled, but no compiled-details post exists yet." };
  const lastPost = Math.max(...s.posts.map((p) => p.createdAt.getTime()));
  if (!s.labelFirstSeenAt || s.labelFirstSeenAt.getTime() < lastPost) {
    return { kind: "waiting", reason: "The label must be seen after the compiled-details post (it is applied last)." };
  }
  const requestRef = voiceRequestRef(s.conversationId);
  if (!(await deps.voiceIntakeFromAuthenticatedAssistant(requestRef))) {
    return { kind: "unverified", reason: "No matching voice request was handed in by Tyrone's authenticated Hub connection, so the post and label alone do nothing." };
  }
  return { kind: "linked", requestRef, customerName: m[1]!.trim() };
}

/** Comment path: the existing owner-comment pipeline, with the label actually seen by the Hub. */
export function processLabeledConversation(args: {
  service: Pick<IntakeService, "submit" | "answer">;
  snapshot: LabelSnapshot;
  owner: VerifiedOwner;
  verificationMethod: SourceVerification["method"];
  actor: string;
  now: Date;
  earliest?: Date;
}): Promise<ConversationCheck> {
  return processConversation({
    service: args.service,
    conversationId: args.snapshot.conversationId,
    comments: args.snapshot.comments,
    owner: args.owner,
    verificationMethod: args.verificationMethod,
    actor: args.actor,
    now: args.now,
    earliest: args.earliest,
    labeled: hasTyroneQuoteLabel(args.snapshot),
  });
}
