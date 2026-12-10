import { createHash } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db, pool, pvContactsTable, pvCustomersTable, quoteQueueCommentsTable, quoteQueueStateTable, type AiQuoteCustomerCandidate } from "@workspace/db";
import { missiveAccounts, missiveGet } from "../missive/client";
import { createFromQueueComment, queueGateBlockers, type DirectDeps, type DirectPreviewInput } from "./directQuote";
import { TYRONE_QUOTE_LABEL } from "./labelTrigger";
import { ownWords, parseCommentFields, parseDueDate, type ConnectorComment } from "./missiveComments";
import { createMissiveReader, type MissiveReader, type OwnerAccount } from "./missiveReader";
import { QUOTE_INTAKE_OWNER_EMAIL } from "./missiveHandoff";
import { IntakeError } from "./types";
import { createResendQueueNotifier } from "./queueNotice";
import { aiReadQueueRequest, verifyAiReading, type QueueAiReader } from "./queueAiReader";
import { createPgCustomerEmailPort, lookupCustomerByEmail, normalizeEmail, type CustomerEmailLookup, type EmailLookupChoice } from "./customerEmailLookup";

/**
 * Voice Quote Queue (Tyler, 2026-12-08).
 *
 * One pinned Missive conversation, "Voice Quote Queue", labeled TyroneQuote.
 * Each NEW comment written by Tyler's own Missive user is approved details for
 * ONE unsent Printavo quote, created immediately with no further approval
 * (Tyler's standing instruction). The Hub treats comments from Tyler's account
 * as Tyler's (also his instruction; Missive cannot tell an app using his
 * account apart from him).
 *
 * Duplicate safeguards:
 *  - the comment id is claimed in quote_queue_comments BEFORE any work, so a
 *    comment is processed at most once; edits are never re-read;
 *  - a start marker: comments created before monitoring began are never read;
 *  - the intake source (queue_comment, comment id) is unique as well;
 *  - a look-alike of a quote created in the last 24 hours is held unless the
 *    comment says "Repeat: yes";
 *  - a daily cap on created quotes, and one write per comment;
 *  - an uncertain Printavo result is locked and never retried; a crash mid-way
 *    leaves the comment "processing" for manual checking, never retried.
 *
 * Reads only this one conversation (GET). Never posts, labels or sends.
 */
export interface QuoteQueueDef {
  /** Row id in quote_queue_state (one row per watched conversation). */
  stateId: number;
  conversationId: string;
  subject: string;
}

export const VOICE_QUOTE_QUEUE: QuoteQueueDef = {
  stateId: 1,
  conversationId: "01a257b1-f66c-7ddb-a7ec-81580065e383",
  subject: "Voice Quote Queue",
};

/** Added by Tyler, 2026-12-10. Same rules as the Voice Quote Queue; its own start marker. */
export const BREEZY_QUOTE_QUEUE: QuoteQueueDef = {
  stateId: 2,
  conversationId: "01a25e1e-8516-78a2-851f-913ddbe89146",
  subject: "Breezy Quote Queue",
};

/**
 * The complete watch list. Only these exact conversations are read; each must
 * keep its exact title and the TyroneQuote label or nothing is processed. The
 * daily cap and the 24-hour look-alike check are shared across all of them.
 */
export const QUOTE_QUEUES: readonly QuoteQueueDef[] = [VOICE_QUOTE_QUEUE, BREEZY_QUOTE_QUEUE];

export const QUEUE_INTERVAL_MS = 2 * 60 * 1000;
const LOOKALIKE_WINDOW_MS = 24 * 3_600_000;
const MAX_COMMENT_AGE_DAYS = 7;

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// ---------------------------------------------------------------------------
// Parsing (deterministic, no AI). Labeled lines, one garment per comment.
// ---------------------------------------------------------------------------

export const QUEUE_COMMENT_FORMAT = [
  "Customer: <exact Printavo company name>",
  "Contact: <exact contact name>",
  "Email: <customer's email>   (any ONE of Customer, Contact or Email is enough; without a contact the customer's primary contact is used)",
  "Required: Style, Color, Sizes. Optional: Job (default TBD), Due (default 14 business days out), Decoration (no imprint if missing or incomplete).",
  "Job: <quote nickname>",
  "Brand: <brand>   (optional when the style line starts with the brand)",
  "Style: <style number>",
  "Color: <color>",
  "Sizes: M 13, L 27",
  "Decoration: Front, screen print, 6 colors",
  "Due: Dec 15 2026   (customer due date)",
  "Production: Dec 13 2026 5pm   (optional; default 2 days before due, 5 p.m. Eastern)",
  "Repeat: yes   (only to allow a look-alike of a recent quote)",
];

export interface QueueParse {
  input: Omit<DirectPreviewInput, "customer" | "contact" | "requestRef"> | null;
  customerName: string | null;
  contactName: string | null;
  /** Customer email given in the comment; looked up exactly when names are missing. */
  contactEmail: string | null;
  repeatOk: boolean;
  problems: string[];
}

function easternIso(date: string, hour: number, minute: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m || hour > 23 || minute > 59) return null;
  const probe = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 17));
  if (probe.getUTCDate() !== Number(m[3])) return null;
  const off = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" })
    .formatToParts(probe).find((x) => x.type === "timeZoneName")?.value?.match(/^GMT([+-]\d{2}:\d{2})$/)?.[1];
  if (!off) return null;
  return `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00${off}`;
}

/** "Dec 13 2026 5pm", "December 13, 2026 at 5:30 pm ET", "2026-12-13 17:00" → ISO with the Eastern offset. */
export function parseProductionDue(value: string, now: Date): string | null {
  const v = value.trim().replace(/\s*(?:ET|EST|EDT|eastern(?: time)?|america\/new_york)\.?$/i, "").trim();
  const ampm = /^(.*?)[\s,]+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?$/i.exec(v);
  const h24 = /^(.*?)[\s,]+(?:at\s+)?(\d{1,2}):(\d{2})$/.exec(v);
  let datePart: string; let hour: number; let minute: number;
  if (ampm) {
    datePart = ampm[1]!; hour = Number(ampm[2]) % 12 + (ampm[4]!.toLowerCase() === "p" ? 12 : 0); minute = Number(ampm[3] ?? 0);
    if (Number(ampm[2]) < 1 || Number(ampm[2]) > 12) return null;
  } else if (h24) {
    datePart = h24[1]!; hour = Number(h24[2]); minute = Number(h24[3]);
  } else return null;
  const date = parseDueDate(datePart.replace(/,\s*$/, "").trim(), now);
  return date ? easternIso(date, hour, minute) : null;
}

function splitBrand(style: string): { brand: string | null; style: string } {
  const m = /^(.*\D)\s+([A-Za-z]{0,4}\d[\w-]*)$/.exec(style.trim());
  return m ? { brand: m[1]!.trim(), style: m[2]! } : { brand: null, style: style.trim() };
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const SIZE_WORDS: Array<[RegExp, string]> = [
  [/^(?:x-?small|extra[- ]small|xs)$/i, "XS"], [/^(?:small|s|sm)$/i, "S"], [/^(?:medium|m|med)$/i, "M"], [/^(?:large|l|lg)$/i, "L"],
  [/^(?:x-?large|extra[- ]large|xl)$/i, "XL"], [/^(?:2x-?large|xx-?large|2xl|xxl)$/i, "2XL"], [/^(?:3x-?large|xxx-?large|3xl|xxxl)$/i, "3XL"],
  [/^(?:4x-?large|4xl)$/i, "4XL"], [/^(?:5x-?large|5xl)$/i, "5XL"],
];
const DECORATION_METHODS = ["screen print", "embroidery", "dtf", "heat transfer", "vinyl", "dtg"];

function sizeCode(word: string): string | null {
  for (const [re, code] of SIZE_WORDS) if (re.test(word.trim())) return code;
  return null;
}

/**
 * Rewrites the voice-assistant wording Tyler's queue posts use into the
 * labeled format below. Only exact, recognizable shapes are rewritten; any
 * other wording is left alone and the normal "Missing: …" checks apply.
 *   "**Voice quote request: Pickleball**"            → Job: Pickleball
 *   "Garment: Comfort Colors 1717, Ivory"            → Style: Comfort Colors 1717 / Color: Ivory
 *   "Quantity: 37 total (12 Small, 25 Large)"        → Sizes: S 12, L 25 (must add up to 37)
 *   "Decoration: Six-color front screen print"       → Decoration: Front, screen print, 6 colors
 *   "Customer due: January 17, 2027"                 → Due: January 17, 2027
 */
export function normalizeQueueWording(text: string): { text: string; problems: string[] } {
  const problems: string[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\*\*/g, ""));
  const has = (re: RegExp) => lines.some((l) => re.test(l.replace(/^[\s*•-]+/, "")));
  const out: string[] = [];
  for (const raw of lines) {
    const l = raw.replace(/^[\s*•-]+/, "").trim();
    let m: RegExpExecArray | null;
    if ((m = /^voice quote request\s*:\s*(.+)$/i.exec(l)) && !has(/^(?:job|nickname)\s*:/i)) { out.push(`Job: ${m[1]!.trim()}`); continue; }
    if ((m = /^garment\s*:\s*(.+?),\s*([^,]+)$/i.exec(l)) && !has(/^(?:style|item|product)\s*:/i)) { out.push(`Style: ${m[1]!.trim()}`, `Color: ${m[2]!.trim()}`); continue; }
    if ((m = /^(?:quantity|qty)\s*:\s*(\d+)\s*(?:total|pcs|pieces)?\s*\((.+)\)\s*$/i.exec(l)) && !has(/^sizes?\s*:/i)) {
      const total = Number(m[1]);
      const parts = m[2]!.split(/,|\band\b/i).map((x) => x.trim()).filter(Boolean);
      const sizes: string[] = []; let sum = 0; let bad = false;
      for (const p of parts) {
        const pm = /^(\d+)\s+(.+)$/.exec(p) ?? /^(.+?)\s+(\d+)$/.exec(p);
        if (!pm) { bad = true; break; }
        const [qty, word] = /^\d+$/.test(pm[1]!) ? [Number(pm[1]), pm[2]!] : [Number(pm[2]), pm[1]!];
        const code = sizeCode(word);
        if (!code || !qty) { bad = true; break; }
        sizes.push(`${code} ${qty}`); sum += qty;
      }
      if (bad) { problems.push(`Could not read the sizes in "${l.slice(0, 80)}".`); continue; }
      if (sum !== total) { problems.push(`The sizes add up to ${sum}, not the stated ${total}.`); continue; }
      out.push(`Sizes: ${sizes.join(", ")}`); continue;
    }
    if ((m = /^decoration\s*:\s*(\w+)[- ]colou?rs?\s+(.+)$/i.exec(l))) {
      const count = /^\d+$/.test(m[1]!) ? Number(m[1]) : NUMBER_WORDS[m[1]!.toLowerCase()];
      const rest = m[2]!.trim();
      const method = DECORATION_METHODS.find((x) => rest.toLowerCase().endsWith(x));
      const location = method ? rest.slice(0, rest.length - method.length).trim() : "";
      if (count && method && location) { out.push(`Decoration: ${location[0]!.toUpperCase()}${location.slice(1)}, ${method}, ${count} colors`); continue; }
    }
    if ((m = /^customer\s+due(?:\s+date)?\s*:\s*(.+)$/i.exec(l)) && !has(/^due(?:\s+date)?\s*:/i)) { out.push(`Due: ${m[1]!.trim()}`); continue; }
    if (/^requested outcome\s*:/i.test(l)) continue;
    out.push(raw);
  }
  return { text: out.join("\n"), problems };
}

export const QUEUE_DEFAULT_NICKNAME = "TBD";
export const QUEUE_DEFAULT_DUE_BUSINESS_DAYS = 14;

/** Calendar date (YYYY-MM-DD, America/New_York) the given number of weekdays after today. Holidays are not skipped. */
export function businessDaysOut(now: Date, days: number): string {
  const ymd = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const d = new Date(`${ymd}T12:00:00Z`);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return d.toISOString().slice(0, 10);
}

export function parseQueueComment(text: string, now: Date): QueueParse {
  const normalized0 = normalizeQueueWording(ownWords(text));
  const own = normalized0.text;
  const problems: string[] = [...normalized0.problems];
  const lines = own.split(/\r?\n/).map((l) => l.replace(/^[\s*•-]+/, "").trim());
  const value = (re: RegExp) => lines.map((l) => re.exec(l)?.[1]?.trim()).filter((x): x is string => Boolean(x));
  const brandLine = value(/^brand\s*:\s*(.+)$/i)[0] ?? null;
  const productionLine = value(/^production(?:\s+due)?(?:\s+date)?\s*:\s*(.+)$/i)[0] ?? null;
  const repeatOk = value(/^repeat\s*:\s*(.+)$/i).some((v) => /^(yes|y|ok|true)$/i.test(v));
  if (value(/^(?:style|item|product)\s*:\s*(.+)$/i).length > 1) problems.push("More than one style line: the queue takes one garment per comment.");
  // "Nickname:" is accepted as the job name.
  const normalized = own.replace(/^(\s*[-*•]?\s*)nickname\s*:/gim, "$1Job:");
  const { fields, unreadable } = parseCommentFields(normalized, now, "request");
  if (unreadable.length) problems.push(`Could not read: ${unreadable.join(", ")}.`);
  if (fields.reorder?.isReorder) problems.push("Reorders are not taken from the queue (they need the prior job checked).");
  const g = fields.garments?.[0];
  const d = fields.decorations?.[0];
  const customerName = fields.customer?.name ?? null;
  const contactName = fields.contact?.name ?? null;
  const contactEmail = fields.contact?.email ? normalizeEmail(fields.contact.email) : null;
  // Any ONE of Customer, Contact or Email is enough (Tyler, 2026-12-10).
  if (!customerName && !contactName && !contactEmail) problems.push("Missing: Customer, Contact or Email (any one is enough).");
  // Minimum for a quote (Tyler, 2026-12-10): a customer match + style + color + sizes.
  // Job, due date and decoration may be TBD; the quote owner finishes them before sending.
  if (!g?.style) problems.push("Missing: Style.");
  if (!g?.color) problems.push("Missing: Color.");
  if (!g?.sizes?.length) problems.push("Missing: Sizes (for example \"Sizes: M 13, L 27\").");
  if (g?.sizes?.length && g.totalQuantity && g.sizes.reduce((t, s) => t + s.quantity, 0) !== g.totalQuantity) problems.push("The size breakdown does not add up to the stated quantity.");
  const notes: string[] = [];
  const nickname = fields.shortJobName || QUEUE_DEFAULT_NICKNAME;
  if (!fields.shortJobName) notes.push(`No job name given; nickname set to "${QUEUE_DEFAULT_NICKNAME}".`);
  const customerDueDate = fields.dueDate || businessDaysOut(now, QUEUE_DEFAULT_DUE_BUSINESS_DAYS);
  if (!fields.dueDate) notes.push(`No due date given; customer due date set ${QUEUE_DEFAULT_DUE_BUSINESS_DAYS} business days out (${customerDueDate}).`);
  const imprintNotes = value(/^imprint\s+note\s*:\s*(.+)$/i);
  const fullDecoration = Boolean(d?.location && d?.method && (d.colorCount || d.inks?.length));
  if (d && !fullDecoration) {
    const given = [d.location, d.method, d.colorCount ? `${d.colorCount} colors` : null, d.inks?.length ? `${d.inks.join(" and ")} ink` : null, d.details].filter(Boolean).join(", ");
    if (given) imprintNotes.push(given);
  }
  for (const n of imprintNotes) notes.push(`Decoration not complete, so no imprint was added. As written: ${n.slice(0, 200)}`);
  if (!d && !imprintNotes.length) notes.push("No decoration given; no imprint was added.");
  let productionDueAt: string | undefined;
  if (productionLine) {
    const iso = parseProductionDue(productionLine, now);
    if (iso) productionDueAt = iso; else problems.push(`Could not read the production due time "${productionLine.slice(0, 60)}" (use e.g. "Dec 13 2026 5pm").`);
  }
  if (problems.length) return { input: null, customerName, contactName, contactEmail, repeatOk, problems };
  const split = brandLine ? { brand: brandLine, style: g!.style! } : splitBrand(g!.style!);
  return {
    input: {
      nickname,
      customerDueDate,
      ...(productionDueAt ? { productionDueAt } : {}),
      garments: [{ ...(split.brand ? { brand: split.brand } : {}), style: split.style, ...(g!.description ? { description: g!.description } : {}), color: g!.color!, sizes: g!.sizes! }],
      decorations: fullDecoration ? [{ location: d!.location!, method: d!.method!, ...(d!.colorCount ? { colorCount: d!.colorCount } : {}), ...(d!.inks?.length ? { inks: d!.inks } : {}), ...(d!.details ? { details: d!.details } : {}) }] : [],
      ...(notes.length ? { notes: notes.map((n) => n.slice(0, 300)) } : {}),
      instruction: own.slice(0, 2000),
    },
    customerName, contactName, contactEmail, repeatOk, problems: [],
  };
}

/** Look-alike key: same customer, garment, sizes, decoration and due date. */
export function queueFingerprint(customerId: string, input: Pick<DirectPreviewInput, "garments" | "decorations" | "customerDueDate">): string {
  const key = JSON.stringify({
    c: customerId,
    g: input.garments.map((g) => [norm(g.brand), norm(g.style), norm(g.color), [...g.sizes].map((s) => `${norm(s.size)}:${s.quantity}`).sort()]),
    d: input.decorations.map((d) => [norm(d.location), norm(d.method), d.colorCount ?? null, (d.inks ?? []).map(norm).sort()]),
    due: input.customerDueDate,
  });
  return createHash("sha256").update(key).digest("hex");
}

// ---------------------------------------------------------------------------
// Ports (Postgres + Missive in production; fakes in tests).
// ---------------------------------------------------------------------------

export type QueueRowStatus = "processing" | "created" | "held" | "ignored" | "duplicate" | "failed";

export interface QueueRowUpdate {
  status: Exclude<QueueRowStatus, "processing">;
  reason?: string | null;
  fingerprint?: string | null;
  intakeId?: string | null;
  intakeReference?: string | null;
  draftId?: string | null;
  quoteId?: string | null;
  visualId?: number | null;
  total?: string | null;
  detail?: Record<string, unknown> | null;
  /** Customer shown in the result email (not stored). */
  customerLabel?: string | null;
}

export interface QueuePorts {
  now(): Date;
  gate(): string[];
  /** Verified owner of an existing Missive connection (Tyler), or null. */
  owner(): Promise<OwnerAccount | null>;
  conversation(owner: OwnerAccount): Promise<{ id: string; subject: string; labelIds: string[] } | null>;
  comments(owner: OwnerAccount, since: Date): Promise<ConnectorComment[]>;
  /** App-added posts (no author identity; accepted per Tyler, 2026-12-08). */
  posts(owner: OwnerAccount, since: Date): Promise<ConnectorComment[]>;
  /** Start marker; created on the first check (no earlier comment is ever read). */
  startMarker(now: Date): Promise<Date>;
  recordCheck(now: Date, result: string): Promise<void>;
  /** Atomic claim of a comment id. False when it was already claimed (by any earlier or concurrent check). */
  claim(comment: ConnectorComment): Promise<boolean>;
  finish(commentId: string, update: QueueRowUpdate): Promise<void>;
  /** A quote created from the queue with this fingerprint at/after `since`, if any. */
  recentLookalike(fingerprint: string, since: Date, exceptCommentId: string): Promise<{ commentId: string; visualId: number | null; intakeReference: string | null } | null>;
  /**
   * Exact name lookup with any ONE of the names. Customer only → its primary
   * contact (or its only contact). Contact only → the one customer that has a
   * contact with that exact name. A named contact not on the named customer
   * falls back to the primary contact, with a note.
   */
  resolveCustomer(customerName: string | null, contactName: string | null): Promise<{ selected: AiQuoteCustomerCandidate; note?: string } | { problem: string }>;
  /** Exact, read-only lookup of a customer email (primary and secondary contacts). Null = not available. */
  lookupEmail: ((email: string, now: Date) => Promise<CustomerEmailLookup>) | null;
  /** Verifies exact customer and contact ids in the Printavo mirror. */
  resolveIds(customerId: string, contactId: string, customerName: string, contactName: string): Promise<{ selected: AiQuoteCustomerCandidate } | { problem: string }>;
  create(args: Parameters<typeof createFromQueueComment>[1]): ReturnType<typeof createFromQueueComment>;
  /** AI fallback for wording the fixed rules cannot read (null = off). */
  aiRead: QueueAiReader | null;
  /** After a refusal, the intake created for this comment (if any), for the record. */
  intakeFor(commentId: string): Promise<{ id: string; reference: string; draftId: string | null } | null>;
  /** Result email to whoever submitted the request (null = off). Failures never change the outcome. */
  notify: ((n: QueueNotice) => Promise<void>) | null;
}

export interface QueueNotice {
  to: string;
  queueSubject: string;
  conversationId: string;
  commentId: string;
  commentText: string;
  outcome: QueueRowUpdate;
}

export interface QueueCheckResult {
  ran: boolean;
  message: string;
  commentsRead: number;
  processed: Array<{ commentId: string; status: QueueRowStatus; reason: string | null; intakeReference: string | null; visualId: number | null }>;
}

const inFlight = new Set<string>();

export async function runQueueCheck(ports: QueuePorts, queue: QuoteQueueDef = VOICE_QUOTE_QUEUE): Promise<QueueCheckResult> {
  const none = (message: string): QueueCheckResult => ({ ran: false, message, commentsRead: 0, processed: [] });
  const gate = ports.gate();
  if (gate.length) return none(`Queue is off. ${gate.join(" ")}`);
  if (inFlight.has(queue.conversationId)) return none(`A ${queue.subject} check is already running.`);
  inFlight.add(queue.conversationId);
  const now = ports.now();
  try {
    const owner = await ports.owner();
    if (!owner) return done(ports, now, none("Tyler's Missive connection could not be verified. Nothing was read."));
    const conv = await ports.conversation(owner);
    if (!conv || conv.id !== queue.conversationId) return done(ports, now, none(`The pinned ${queue.subject} conversation could not be read. Nothing was processed.`));
    if (norm(conv.subject) !== norm(queue.subject)) return done(ports, now, none(`The pinned conversation is titled "${conv.subject.slice(0, 80)}", not "${queue.subject}". Nothing was processed.`));
    if (!conv.labelIds.includes(TYRONE_QUOTE_LABEL.id)) return done(ports, now, none(`The ${queue.subject} no longer carries the TyroneQuote label. Nothing was processed.`));
    const marker = await ports.startMarker(now);
    const since = new Date(Math.max(marker.getTime(), now.getTime() - MAX_COMMENT_AGE_DAYS * 86_400_000));
    const comments = [...(await ports.comments(owner, since)), ...(await ports.posts(owner, since))]
      .filter((c) => c.conversationId === queue.conversationId && c.createdAt.getTime() >= marker.getTime())
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    const processed: QueueCheckResult["processed"] = [];
    for (const comment of comments) {
      if (!(await ports.claim(comment))) continue; // already handled once; edits are never re-read
      let outcome: QueueRowUpdate;
      try {
        outcome = await processOne(ports, owner, comment, now);
      } catch (err) {
        // Never retried automatically: the claim stays, marked failed for a person to check.
        outcome = { status: "failed", reason: `Stopped by an unexpected error; nothing is retried automatically. ${err instanceof Error ? err.message.slice(0, 500) : ""}`.trim() };
      }
      await ports.finish(comment.id, outcome);
      // Result email to the submitter (Tyler: his comments, and posts by his decision). Never for ignored comments.
      if (ports.notify && outcome.status !== "ignored") {
        if (!outcome.customerLabel) {
          const named = parseQueueComment(comment.text, now);
          outcome.customerLabel = named.customerName ?? named.contactName ?? named.contactEmail ?? null;
        }
        await ports.notify({ to: owner.email, queueSubject: queue.subject, conversationId: queue.conversationId, commentId: comment.id, commentText: comment.text, outcome }).catch(() => undefined);
      }
      processed.push({ commentId: comment.id, status: outcome.status, reason: outcome.reason ?? null, intakeReference: outcome.intakeReference ?? null, visualId: outcome.visualId ?? null });
    }
    return done(ports, now, { ran: true, message: `Read ${comments.length} comment(s); processed ${processed.length} new.`, commentsRead: comments.length, processed });
  } finally {
    inFlight.delete(queue.conversationId);
  }
}

async function done(ports: QueuePorts, now: Date, r: QueueCheckResult): Promise<QueueCheckResult> {
  await ports.recordCheck(now, r.message.slice(0, 500)).catch(() => undefined);
  return r;
}

async function processOne(ports: QueuePorts, owner: OwnerAccount, comment: ConnectorComment, now: Date): Promise<QueueRowUpdate> {
  // Posts have no author; Tyler chose (2026-12-08) to treat posts on this queue like his comments.
  if (comment.kind !== "post" && (!comment.authorUserId || comment.authorUserId !== owner.userId)) {
    return { status: "ignored", reason: "Not written by Tyler's Missive user; only Tyler's comments create quotes." };
  }
  let parsed = parseQueueComment(comment.text, now);
  let readBy: "rules" | "ai" = "rules";
  let aiCanonical: string | null = null;
  if (!parsed.input) {
    // Policy holds are final; the AI fallback only helps with unfamiliar wording.
    const policyHold = parsed.problems.some((p) => /Reorders|add up to|one garment|More than one style/i.test(p));
    if (policyHold || !ports.aiRead) return { status: "held", reason: parsed.problems.join(" ") || "Empty comment." };
    const ai = await readWithAi(ports.aiRead, comment.text, now);
    if ("problem" in ai) {
      return { status: "held", reason: `The fixed rules could not read it (${parsed.problems.join(" ")}) and the AI reading was not accepted: ${ai.problem}`.slice(0, 1000), detail: { readBy: "ai", accepted: false } };
    }
    const second = parseQueueComment(ai.canonical, now);
    if (!second.input) return { status: "held", reason: `AI reading did not pass the standard checks: ${second.problems.join(" ")}`.slice(0, 1000), detail: { readBy: "ai", accepted: false, canonical: ai.canonical } };
    // Keep the original words on the intake record; the canonical rewrite goes in the queue row.
    const secondInput = second.input;
    parsed = { ...second, input: { ...secondInput, instruction: ownWords(comment.text).slice(0, 2000) }, repeatOk: ai.repeatOk };
    readBy = "ai";
    aiCanonical = ai.canonical;
  }
  const parsedInput = parsed.input;
  if (!parsedInput) return { status: "held", reason: parsed.problems.join(" ") || "Empty comment." };
  const who = await resolveWho(ports, parsed, now);
  if ("problem" in who) {
    return { status: "held", reason: `${who.problem} Nothing was created.`.slice(0, 1000), customerLabel: who.customerLabel, detail: { readBy, ...(aiCanonical ? { canonical: aiCanonical } : {}), ...(who.emailLookup ? { customerLookup: who.emailLookup } : {}) } };
  }
  const emailLookup = who.emailLookup;
  const whoNotes = who.notes;
  const selected = who.selected;
  const fingerprint = queueFingerprint(selected.customerId, parsedInput);
  if (!parsed.repeatOk) {
    const twin = await ports.recentLookalike(fingerprint, new Date(now.getTime() - LOOKALIKE_WINDOW_MS), comment.id);
    if (twin) {
      return { status: "duplicate", fingerprint, customerLabel: selected.companyName, reason: `Possible duplicate of ${twin.intakeReference ?? "an earlier queue request"}${twin.visualId ? ` (Printavo #${twin.visualId})` : ""} from the last 24 hours. Nothing was created. Post it again with "Repeat: yes" if it is intentional.` };
    }
  }
  const input: DirectPreviewInput = {
    ...parsedInput,
    requestRef: `queue:${comment.id}`.slice(0, 120),
    customer: { printavoCustomerId: selected.customerId, name: selected.companyName },
    contact: { printavoContactId: selected.contactId!, name: selected.contactName! },
  };
  try {
    const out = await ports.create({ commentId: comment.id, conversationId: comment.conversationId, ownerUserId: owner.userId, input, selected });
    if (out.outcome === "duplicate") return { status: "duplicate", fingerprint, customerLabel: selected.companyName, reason: out.note, intakeId: out.intakeId, intakeReference: out.intakeReference, draftId: out.draftId, quoteId: out.quoteId, visualId: out.visualId };
    return {
      status: "created", fingerprint, customerLabel: selected.companyName, reason: [out.statusWarning, ...whoNotes, ...(parsedInput.notes ?? [])].filter(Boolean).join(" ") || null, intakeId: out.intakeId, intakeReference: out.intakeReference, draftId: out.draftId,
      quoteId: out.quoteId, visualId: out.visualId, total: out.total ?? null, detail: { status: out.status, note: out.note, readBy, ...(aiCanonical ? { canonical: aiCanonical } : {}), ...(emailLookup ? { customerLookup: emailLookup } : {}), ...(whoNotes.length ? { customerNotes: whoNotes } : {}) },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    const intake = await ports.intakeFor(comment.id).catch(() => null);
    const uncertain = /uncertain result/i.test(message);
    return {
      status: uncertain || !(err instanceof IntakeError) ? "failed" : "held",
      fingerprint, customerLabel: selected.companyName, reason: message.slice(0, 1000),
      intakeId: intake?.id ?? null, intakeReference: intake?.reference ?? null, draftId: intake?.draftId ?? null,
    };
  }
}

type Who =
  | { selected: AiQuoteCustomerCandidate; notes: string[]; emailLookup: CustomerEmailLookup | null }
  | { problem: string; customerLabel: string | null; emailLookup: CustomerEmailLookup | null };

/**
 * Customer and contact from any ONE of Customer, Contact or Email (Tyler,
 * 2026-12-10). The only email-specific hold: an email that belongs to more
 * than one Printavo customer when no Customer or Contact line narrows it.
 * A request that names nothing findable in Printavo is still held, because a
 * quote cannot be created without a Printavo customer.
 */
async function resolveWho(ports: QueuePorts, parsed: QueueParse, now: Date): Promise<Who> {
  const notes: string[] = [];
  const { customerName, contactName, contactEmail } = parsed;
  const label = customerName ?? contactName ?? contactEmail ?? null;
  let emailLookup: CustomerEmailLookup | null = null;
  let pick: EmailLookupChoice | null = null;
  if (contactEmail && ports.lookupEmail) {
    emailLookup = await ports.lookupEmail(contactEmail, now);
    if (emailLookup.status === "matched") pick = emailLookup.choice;
    else if (emailLookup.status === "choices") {
      const all = emailLookup.choices;
      const byCustomer = customerName ? all.filter((c) => norm(c.customerName) === norm(customerName)) : [];
      const byContact = contactName ? all.filter((c) => norm(c.contactName) === norm(contactName)) : [];
      const narrowed = byCustomer.length ? byCustomer : byContact.length ? byContact : all;
      const customers = new Set(narrowed.map((c) => c.customerId));
      if (customers.size === 1) {
        pick = narrowed.find((c) => contactName && norm(c.contactName) === norm(contactName)) ?? narrowed.find((c) => c.role === "primary") ?? narrowed[0]!;
      } else if (!customerName && !contactName) {
        return {
          problem: `${emailLookup.email} is on more than one Printavo customer (${[...new Set(all.map((c) => c.customerName))].join("; ")}). Post it again with a Customer: line for the right one.`,
          customerLabel: label, emailLookup,
        };
      } else notes.push(`${emailLookup.email} is on more than one Printavo customer; the Customer/Contact line decided.`);
    } else if (customerName || contactName) {
      notes.push(`Email not used: ${emailLookup.message}`);
    } else {
      const next = emailLookup.status === "none" ? " If this is a new customer, a Printavo profile must be created first; the Hub did not create one." : "";
      return { problem: `The customer could not be found from the email alone: ${emailLookup.message}${next} Post it again with a Customer: line.`, customerLabel: label, emailLookup };
    }
  } else if (contactEmail && !customerName && !contactName) {
    return { problem: "The customer email lookup is not available, and no Customer or Contact line was given.", customerLabel: label, emailLookup };
  }
  if (pick && customerName && norm(customerName) !== norm(pick.customerName)) {
    // The named customer wins when it exists exactly; otherwise the email's customer is used.
    const named = await ports.resolveCustomer(customerName, contactName);
    if ("selected" in named) {
      notes.push(`${pick.contactName} (${emailLookup?.email}) is on ${pick.customerName}, but the request names ${named.selected.companyName}; the named customer was used.`);
      if (named.note) notes.push(named.note);
      return { selected: named.selected, notes, emailLookup };
    }
    notes.push(`The request names "${customerName}", which is not a Printavo customer; ${pick.customerName} from the email was used.`);
  }
  if (pick) {
    if (contactName && norm(contactName) !== norm(pick.contactName)) notes.push(`The request names contact "${contactName}"; the email's contact ${pick.contactName} was used.`);
    const ids = await ports.resolveIds(pick.customerId, pick.contactId, pick.customerName, pick.contactName);
    if ("problem" in ids) return { problem: ids.problem, customerLabel: pick.customerName, emailLookup };
    return { selected: ids.selected, notes, emailLookup };
  }
  const named = await ports.resolveCustomer(customerName, contactName);
  if ("problem" in named) return { problem: named.problem, customerLabel: label, emailLookup };
  if (named.note) notes.push(named.note);
  return { selected: named.selected, notes, emailLookup };
}

async function readWithAi(aiRead: QueueAiReader, text: string, now: Date): Promise<{ canonical: string; repeatOk: boolean } | { problem: string }> {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
  try {
    const reading = await aiRead(ownWords(text), today);
    return verifyAiReading(ownWords(text), reading, now, parseProductionDue);
  } catch (err) {
    return { problem: `the AI reading failed (${err instanceof Error ? err.message.slice(0, 200) : "unknown error"}).` };
  }
}

// ---------------------------------------------------------------------------
// Production wiring.
// ---------------------------------------------------------------------------

let reader: MissiveReader | null = null;
const liveReader = () => (reader ??= createMissiveReader({ get: missiveGet, accounts: missiveAccounts }));

export function createPgQueuePorts(directDeps: DirectDeps, queue: QuoteQueueDef = VOICE_QUOTE_QUEUE, notify: QueuePorts["notify"] = null): QueuePorts {
  const t = quoteQueueCommentsTable;
  const emailPort = createPgCustomerEmailPort();
  return {
    now: () => new Date(),
    gate: () => queueGateBlockers(directDeps),
    owner: () => liveReader().resolveOwner(QUOTE_INTAKE_OWNER_EMAIL),
    conversation: (owner) => liveReader().conversationSummary(queue.conversationId, owner),
    comments: (owner, since) => liveReader().listComments(queue.conversationId, owner, since),
    posts: (owner, since) => liveReader().listPosts(queue.conversationId, owner, since),
    async startMarker(now) {
      // Each conversation gets its own start marker on its first check: nothing older is ever read.
      await db.insert(quoteQueueStateTable).values({ id: queue.stateId, conversationId: queue.conversationId, startedAt: now }).onConflictDoNothing();
      const [s] = await db.select().from(quoteQueueStateTable).where(eq(quoteQueueStateTable.id, queue.stateId)).limit(1);
      if (!s || s.conversationId !== queue.conversationId) throw new Error("Queue state belongs to a different conversation.");
      return s.startedAt;
    },
    async recordCheck(now, result) {
      await db.update(quoteQueueStateTable).set({ lastCheckAt: now, lastResult: result, updatedAt: new Date() }).where(eq(quoteQueueStateTable.id, queue.stateId));
    },
    async claim(c) {
      const rows = await db.insert(t).values({ commentId: c.id, conversationId: c.conversationId, commentCreatedAt: c.createdAt, status: "processing" })
        .onConflictDoNothing().returning({ id: t.commentId });
      return rows.length === 1;
    },
    async finish(commentId, u) {
      await db.update(t).set({
        status: u.status, reason: u.reason ?? null, fingerprint: u.fingerprint ?? null, intakeId: u.intakeId ?? null,
        intakeReference: u.intakeReference ?? null, draftId: u.draftId ?? null, quoteId: u.quoteId ?? null,
        visualId: u.visualId ?? null, total: u.total ?? null, detail: u.detail ?? null, updatedAt: new Date(),
      }).where(and(eq(t.commentId, commentId), eq(t.status, "processing")));
    },
    async recentLookalike(fingerprint, since, exceptCommentId) {
      const [r] = await db.select({ commentId: t.commentId, visualId: t.visualId, intakeReference: t.intakeReference }).from(t)
        .where(and(eq(t.fingerprint, fingerprint), eq(t.status, "created"), gte(t.claimedAt, since), sql`${t.commentId} <> ${exceptCommentId}`))
        .orderBy(desc(t.claimedAt)).limit(1);
      return r ?? null;
    },
    lookupEmail: (email, now) => lookupCustomerByEmail(emailPort, email, now),
    async resolveIds(customerId, contactId, customerName, contactName) {
      const candidate: AiQuoteCustomerCandidate = { customerId, companyName: customerName, contactId, contactName, contactEmail: null, matchType: "exact" };
      try {
        const verified = await directDeps.verifyCustomer(candidate);
        if (!verified || verified.customerId !== customerId || verified.contactId !== contactId) return { problem: "The customer and contact could not be verified in the Printavo mirror." };
        return { selected: verified };
      } catch (err) {
        return { problem: err instanceof Error ? err.message : "The customer could not be verified." };
      }
    },
    async resolveCustomer(customerName, contactName) {
      const nameEq = (col: unknown, v: string) => sql`lower(regexp_replace(trim(${col}), '\\s+', ' ', 'g')) = ${norm(v)}`;
      const contactCols = { id: pvContactsTable.printavoId, name: pvContactsTable.fullName, email: pvContactsTable.email, customerId: pvContactsTable.customerId };
      let customer: { id: string; name: string | null; primaryContactId: string | null } | null = null;
      let note: string | undefined;
      if (customerName) {
        const customers = await db.select({ id: pvCustomersTable.printavoId, name: pvCustomersTable.companyName, primaryContactId: pvCustomersTable.primaryContactId }).from(pvCustomersTable)
          .where(nameEq(pvCustomersTable.companyName, customerName)).limit(5);
        if (customers.length > 1) return { problem: `${customers.length} Printavo customers are named "${customerName}"; not unique.` };
        if (customers.length === 1) customer = customers[0]!;
        else if (!contactName) return { problem: `No Printavo customer is named exactly "${customerName}".` };
        else note = `No Printavo customer is named exactly "${customerName}"; the customer was found from the contact "${contactName}".`;
      }
      let contact: { id: string; name: string | null; email: string | null; customerId: string | null } | null = null;
      if (customer) {
        const onCustomer = await db.select(contactCols).from(pvContactsTable).where(eq(pvContactsTable.customerId, customer.id)).limit(200);
        const named = contactName ? onCustomer.filter((k) => norm(k.name) === norm(contactName)) : [];
        contact = named.find((k) => k.id === customer!.primaryContactId) ?? named[0]
          ?? onCustomer.find((k) => k.id === customer!.primaryContactId) ?? (onCustomer.length === 1 ? onCustomer[0]! : null);
        if (!contact) return { problem: `${customer.name ?? customerName} has no primary contact in Printavo${onCustomer.length ? ` and ${onCustomer.length} contacts` : ""}; add a Contact: line.` };
        if (contactName && !named.length) note = `${customer.name} has no contact named exactly "${contactName}"; the primary contact ${contact.name} was used.`;
      } else {
        const matches = await db.select(contactCols).from(pvContactsTable).where(nameEq(pvContactsTable.fullName, contactName!)).limit(50);
        const customerIds = [...new Set(matches.map((k) => k.customerId).filter((x): x is string => Boolean(x)))];
        if (!customerIds.length) return { problem: `No Printavo customer has a contact named exactly "${contactName}".` };
        if (customerIds.length > 1) return { problem: `${customerIds.length} Printavo customers have a contact named "${contactName}". Post it again with a Customer: or Email: line.` };
        const [c] = await db.select({ id: pvCustomersTable.printavoId, name: pvCustomersTable.companyName, primaryContactId: pvCustomersTable.primaryContactId }).from(pvCustomersTable)
          .where(eq(pvCustomersTable.printavoId, customerIds[0]!)).limit(1);
        if (!c) return { problem: `The customer for contact "${contactName}" is not in the Printavo mirror.` };
        customer = c;
        contact = matches.find((k) => k.id === c.primaryContactId) ?? matches.find((k) => k.customerId === c.id)!;
      }
      const candidate: AiQuoteCustomerCandidate = { customerId: customer.id, companyName: customer.name ?? customerName ?? "", contactId: contact.id, contactName: contact.name ?? "", contactEmail: contact.email ?? null, matchType: "exact" };
      try {
        const verified = await directDeps.verifyCustomer(candidate);
        if (!verified || verified.customerId !== customer.id || verified.contactId !== contact.id) return { problem: "The customer and contact could not be verified in the Printavo mirror." };
        return { selected: verified, ...(note ? { note } : {}) };
      } catch (err) {
        return { problem: err instanceof Error ? err.message : "The customer could not be verified." };
      }
    },
    create: (args) => createFromQueueComment(directDeps, args),
    aiRead: aiReadQueueRequest,
    notify,
    async intakeFor(commentId) {
      const { rows } = await pool.query<{ id: string; reference: string; draft_id: string | null }>(
        "SELECT id, reference, draft_id FROM quote_intake_requests WHERE source_kind = 'queue_comment' AND source_ref = $1 LIMIT 1", [commentId]);
      return rows[0] ? { id: rows[0].id, reference: rows[0].reference, draftId: rows[0].draft_id } : null;
    },
  };
}

export async function queueOverview(limit = 50) {
  const states = await db.select().from(quoteQueueStateTable);
  const rows = await db.select().from(quoteQueueCommentsTable).orderBy(desc(quoteQueueCommentsTable.commentCreatedAt)).limit(limit);
  const queues = QUOTE_QUEUES.map((q) => ({
    conversationId: q.conversationId, subject: q.subject,
    state: states.find((s) => s.id === q.stateId && s.conversationId === q.conversationId) ?? null,
  }));
  return { queues, rows, format: QUEUE_COMMENT_FORMAT };
}

/** One check of every watched conversation, one after another. */
export async function runAllQueueChecks(directDeps: DirectDeps, notify: QueuePorts["notify"] = null): Promise<Array<QueueCheckResult & { subject: string; conversationId: string }>> {
  const out: Array<QueueCheckResult & { subject: string; conversationId: string }> = [];
  for (const q of QUOTE_QUEUES) {
    const r = await runQueueCheck(createPgQueuePorts(directDeps, q, notify), q).catch((err: unknown): QueueCheckResult => ({
      ran: false, message: `Check failed: ${err instanceof Error ? err.message.slice(0, 300) : "unknown error"}`, commentsRead: 0, processed: [],
    }));
    out.push({ ...r, subject: q.subject, conversationId: q.conversationId });
  }
  return out;
}

/**
 * Starts the 2-minute monitor when the queue switch is on. Deliberately not
 * held by the dev worker-isolation flag: it has its own explicit switch
 * (QUOTE_QUEUE_MONITOR=on), which Tyler asked to turn on in development.
 * Must be on in at most ONE environment at a time.
 */
export function startQuoteQueueMonitor(directDeps: DirectDeps, log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void }): boolean {
  if (createPgQueuePorts(directDeps).gate().length) return false;
  const notify = createResendQueueNotifier(log);
  const tick = () => {
    runAllQueueChecks(directDeps, notify)
      .then((results) => {
        for (const r of results) {
          if (r.processed.length) log.info({ queue: r.subject, processed: r.processed }, "Quote queue processed comments");
          else if (/^Check failed/.test(r.message)) log.error({ queue: r.subject, message: r.message }, "Quote queue check failed");
        }
      })
      .catch((err) => log.error({ err }, "Quote queue check failed"));
  };
  setTimeout(tick, 15_000).unref();
  setInterval(tick, QUEUE_INTERVAL_MS).unref();
  log.info({ queues: QUOTE_QUEUES.map((q) => q.subject), everyMs: QUEUE_INTERVAL_MS }, "Quote queue monitor started");
  return true;
}
