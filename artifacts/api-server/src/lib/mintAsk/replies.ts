import { db, mintAskRequestsTable, mintAskRepliesTable } from "@workspace/db";
import { and, eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import { openai } from "@workspace/integrations-openai-ai-server";
import { missiveGet } from "../missive/client";
import { htmlToText } from "../emailActivity/gmail";
import { logger } from "../logger";
import { applyAnswers } from "./service";
import { getMintAskSender } from "./sender";
import {
  COLOR_OPTIONS, NAMES_OPTIONS, QUESTION_KEYS, QUESTION_TITLE, dateBounds, easternToday, formatDate, parseAnswer, type QuestionKey,
} from "./questions";

/**
 * Answer-by-reply: read customer replies in the Missive conversation of the
 * sent Mint Ask email, extract answers with AI, apply the clear ones and hold
 * unclear ones for an admin. Each Missive message is processed exactly once
 * (unique message id). Read-only toward Missive.
 */

const MODEL = "gpt-5.6-terra";
const CHECK_EVERY_MS = 60_000;
let inFlight = false;

export interface ExtractedAnswer { value: string | null; clear: boolean; quote: string; outcome: "applied" | "unchanged" | "older" | "needs_review" | "accepted" | "dismissed" | "none"; note?: string }
export type Extraction = Partial<Record<QuestionKey, ExtractedAnswer>>;

interface MissiveMessage { id: string; type?: string; subject?: string | null; to_fields?: Array<{ address?: string }> | null; cc_fields?: Array<{ address?: string }> | null; delivered_at?: number; created_at?: number; from_field?: { address?: string; name?: string } | null; body?: string; preview?: string }

/** Keep only what the customer wrote: drop quoted lines and everything after a reply header. */
export function newReplyText(html: string): string {
  // Drop email signatures that clients mark up (Missive, Gmail) before converting.
  const cleaned = html
    .replace(/<div class="(?:missive_signature|gmail_signature)"[\s\S]*$/i, "")
    .replace(/<blockquote[\s\S]*$/i, "");
  const text = htmlToText(cleaned);
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (/^On .{3,200}wrote:\s*$/i.test(t) || /^-{2,}\s*Original Message/i.test(t) || /^From:\s.+/i.test(t) && lines.length > 0) break;
    if (t.startsWith(">")) continue;
    lines.push(line);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 4000);
}

const SYSTEM = `You read a customer's email reply to a print shop and extract answers to exactly three questions.
Questions and allowed values:
- garment_color: one of ${COLOR_OPTIONS.map((o) => `"${o.value}" (${o.label})`).join(", ")}
- individual_names (personalized names printed on the back of each shirt): one of ${NAMES_OPTIONS.map((o) => `"${o.value}"`).join(", ")}
- in_hand_date: a calendar date "YYYY-MM-DD" when they need the shirts in hand
Rules:
- Only use what the customer actually wrote. Never guess. If a question isn't addressed, value null.
- "clear": true only if the customer's intent is unambiguous for that question. Hedging ("probably navy", "navy or black"), conflicting statements, a color not in the list, or a vague date ("early spring", "ASAP") => clear false; still put your best reading in value if one allowed value is most likely, else null.
- Resolve relative dates ("next Friday", "the 15th") against TODAY and the year given; if the date can't be pinned to one day, clear false.
- "quote": the exact short phrase from the reply you relied on ("" if none).
Return JSON: {"garment_color":{"value":...,"clear":bool,"quote":"..."},"individual_names":{...},"in_hand_date":{...}}`;

export async function extractAnswers(replyText: string, now = new Date()): Promise<Extraction> {
  const completion = await openai.chat.completions.create({
    model: MODEL,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: `TODAY: ${easternToday(now)} (${formatDate(easternToday(now))})\n\nCUSTOMER REPLY:\n${replyText}` },
    ],
  });
  let raw: Record<string, { value?: unknown; clear?: unknown; quote?: unknown }> = {};
  try { raw = JSON.parse(completion.choices[0]?.message?.content ?? "{}"); } catch { raw = {}; }
  const { min, max } = dateBounds(now);
  const out: Extraction = {};
  for (const key of QUESTION_KEYS) {
    const r = raw[key] ?? {};
    const quote = typeof r.quote === "string" ? r.quote.slice(0, 200) : "";
    const rawValue = typeof r.value === "string" ? r.value.trim() : null;
    if (!rawValue) {
      // Mentioned without a usable answer (e.g. "ASAP"): show it to staff rather than silently dropping it.
      out[key] = quote ? { value: null, clear: false, quote, outcome: "needs_review", note: "Mentioned, but no answer we can record." } : { value: null, clear: false, quote, outcome: "none" };
      continue;
    }
    const valid = parseAnswer(key, rawValue, now);
    if (!valid) {
      // An answer we can't accept as-is (e.g. a date earlier than we can promise): a person decides.
      const note = key === "in_hand_date" ? `Read as ${rawValue}; outside ${formatDate(min)} – ${formatDate(max)}.` : `Read as "${rawValue}", which isn't one of the options.`;
      out[key] = { value: null, clear: false, quote, outcome: "needs_review", note };
      continue;
    }
    out[key] = { value: valid, clear: r.clear === true, quote, outcome: r.clear === true ? "applied" : "needs_review" };
  }
  return out;
}

async function processMessage(requestId: string, msg: MissiveMessage): Promise<void> {
  const receivedAt = new Date(((msg.delivered_at ?? msg.created_at) ?? Date.now() / 1000) * 1000);
  // Claim the message first so it's never processed twice.
  const [claim] = await db.insert(mintAskRepliesTable).values({
    requestId, missiveMessageId: msg.id, fromAddress: msg.from_field?.address ?? null, receivedAt,
    excerpt: (msg.preview ?? "").slice(0, 500), extraction: {}, state: "processing",
  }).onConflictDoNothing().returning();
  if (!claim) return;
  try {
    const full = await missiveGet<{ messages: MissiveMessage }>(`/v1/messages/${encodeURIComponent(msg.id)}`);
    const text = newReplyText(full.messages?.body ?? "");
    if (!text) {
      await db.update(mintAskRepliesTable).set({ state: "no_answers", excerpt: "(empty reply)", extraction: {} }).where(eq(mintAskRepliesTable.id, claim.id));
      return;
    }
    const extraction = await extractAnswers(text);
    const clear: Partial<Record<QuestionKey, string>> = {};
    for (const k of QUESTION_KEYS) if (extraction[k]?.outcome === "applied" && extraction[k]!.value) clear[k] = extraction[k]!.value!;
    const result = await applyAnswers(requestId, clear, { source: "reply", at: receivedAt });
    for (const k of QUESTION_KEYS) {
      const r = result[k];
      if (r === "unchanged") extraction[k]!.outcome = "unchanged";
      if (r === "older") { extraction[k]!.outcome = "older"; extraction[k]!.note = "A newer answer was already saved, so this one was not applied."; }
    }
    const needsReview = QUESTION_KEYS.some((k) => extraction[k]?.outcome === "needs_review");
    const anything = QUESTION_KEYS.some((k) => extraction[k] && extraction[k]!.outcome !== "none");
    await db.update(mintAskRepliesTable).set({
      excerpt: text.slice(0, 1500), extraction, state: needsReview ? "needs_review" : anything ? "applied" : "no_answers",
    }).where(eq(mintAskRepliesTable.id, claim.id));
  } catch (err) {
    logger.error({ err, requestId }, "mint ask reply processing failed");
    await db.update(mintAskRepliesTable).set({ state: "error", detail: err instanceof Error ? err.message.slice(0, 300) : "failed" }).where(eq(mintAskRepliesTable.id, claim.id));
  }
}

/** Look for new replies on one sent record. */
export async function checkRepliesFor(requestId: string, conversationId: string, sentFrom: string | null): Promise<void> {
  await db.update(mintAskRequestsTable).set({ repliesCheckedAt: new Date() }).where(eq(mintAskRequestsTable.id, requestId));
  const res = await missiveGet<{ messages: MissiveMessage[] }>(`/v1/conversations/${encodeURIComponent(conversationId)}/messages?limit=10`);
  const sender = (sentFrom ?? (await getMintAskSender()).address).toLowerCase();
  const inbound = (res.messages ?? [])
    // A reply is a message sent TO the asking address. Forwards and other
    // messages in the thread (e.g. forwarding the email elsewhere) are not answers.
    .filter((m) => m.type === "email" && (m.from_field?.address ?? "").toLowerCase() !== sender
      && [...(m.to_fields ?? []), ...(m.cc_fields ?? [])].some((f) => (f.address ?? "").toLowerCase() === sender)
      && !/^\s*(fwd?|fw):/i.test(m.subject ?? ""))
    .sort((a, b) => (a.delivered_at ?? 0) - (b.delivered_at ?? 0));
  for (const m of inbound) await processMessage(requestId, m);
}

/** Throttled check across sent, unexpired records (called when admins view the page). */
export async function checkDueReplies(force = false): Promise<void> {
  if (inFlight || process.env.REPLIT_DEPLOYMENT === "1") return;
  inFlight = true;
  try {
    const cutoff = new Date(Date.now() - CHECK_EVERY_MS);
    const due = await db.select().from(mintAskRequestsTable).where(and(
      eq(mintAskRequestsTable.sendState, "sent"),
      isNotNull(mintAskRequestsTable.missiveConversationId),
      force ? undefined : or(isNull(mintAskRequestsTable.repliesCheckedAt), lt(mintAskRequestsTable.repliesCheckedAt, cutoff)),
    ));
    for (const r of due) {
      if (r.expiresAt.getTime() <= Date.now()) continue;
      try { await checkRepliesFor(r.id, r.missiveConversationId!, r.sendFrom); } catch (err) { logger.warn({ err, id: r.id }, "mint ask reply check failed"); }
    }
  } finally {
    inFlight = false;
  }
}

/** Admin decision on one unclear answer from a reply. */
export async function reviewReplyAnswer(replyId: string, key: QuestionKey, action: "accept" | "dismiss", value?: string): Promise<ExtractedAnswer> {
  const [reply] = await db.select().from(mintAskRepliesTable).where(eq(mintAskRepliesTable.id, replyId));
  if (!reply) throw new Error("not_found");
  const extraction = reply.extraction as Extraction;
  const item = extraction[key];
  if (!item || item.outcome !== "needs_review") throw new Error("not_reviewable");
  if (action === "accept") {
    const chosen = parseAnswer(key, value ?? item.value ?? "");
    if (!chosen) throw new Error(`invalid_value:${QUESTION_TITLE[key]}`);
    const r = await applyAnswers(reply.requestId, { [key]: chosen }, { source: "reply_reviewed", at: reply.receivedAt });
    item.value = chosen;
    item.outcome = r[key] === "older" ? "older" : "accepted";
    if (r[key] === "older") item.note = "A newer answer was already saved, so this one was not applied.";
  } else {
    item.outcome = "dismissed";
  }
  const stillOpen = QUESTION_KEYS.some((k) => extraction[k]?.outcome === "needs_review");
  await db.update(mintAskRepliesTable).set({ extraction, state: stillOpen ? "needs_review" : "reviewed" }).where(eq(mintAskRepliesTable.id, replyId));
  return item;
}
