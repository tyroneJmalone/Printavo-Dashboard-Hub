import { pgTable, uuid, text, timestamp, jsonb, integer, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Mint Ask — development-only pilot for emailing a customer a few order
 * decisions and capturing the answers on a no-login response page.
 * SYNTHETIC DATA ONLY: rows are created by an admin from fixed sample data
 * and are never linked to Printavo orders or real customers.
 *
 * Only a SHA-256 hash of the response-link token is stored; the raw token
 * exists only in the link that was emailed / shown once to the admin.
 */
export const mintAskRequestsTable = pgTable(
  "mint_ask_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reference: text("reference").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    synthetic: text("synthetic").notNull().default("yes"),
    /** Sample customer + order shown on the email and page: { contactName, organization, orderTitle, quantity, garment }. */
    sample: jsonb("sample").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** null | 'claimed' | 'sent' | 'failed' | 'unconfirmed' — one test send per record, never retried automatically. */
    sendState: text("send_state"),
    sendTo: text("send_to"),
    sendSubject: text("send_subject"),
    sendDetail: text("send_detail"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    missiveDraftId: text("missive_draft_id"),
    /** Sender address used for this record's send (replies and confirmations stay on it). */
    sendFrom: text("send_from"),
    /** null | 'delivered' | 'pending' | 'unknown' — what Missive showed when the Hub last checked the sent message. */
    deliveryState: text("delivery_state"),
    deliveryDetail: text("delivery_detail"),
    deliveryCheckedAt: timestamp("delivery_checked_at", { withTimezone: true }),
    /** Missive conversation of the sent test email — where customer replies arrive. */
    missiveConversationId: text("missive_conversation_id"),
    repliesCheckedAt: timestamp("replies_checked_at", { withTimezone: true }),
    /** Latest answer recorded_at already covered by a confirmation round (see mint_ask_notifications). */
    notifiedThrough: timestamp("notified_through", { withTimezone: true }),
    notifyRound: integer("notify_round").notNull().default(0),
  },
  (t) => [uniqueIndex("mint_ask_requests_token_hash_uq").on(t.tokenHash), index("mint_ask_requests_created_idx").on(t.createdAt)],
);

/**
 * One row per confirmed answer. A changed answer supersedes the previous
 * row (superseded_at set) so the full history stays visible to admins.
 */
export const mintAskAnswersTable = pgTable(
  "mint_ask_answers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id").notNull().references(() => mintAskRequestsTable.id, { onDelete: "cascade" }),
    questionKey: text("question_key").notNull(),
    value: text("value").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }).notNull().defaultNow(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    /** 'page' (review + confirm), 'tap' (one-tap email button), 'reply' (read from an email reply), 'reply_reviewed' (staff accepted). */
    source: text("source").notNull().default("page"),
    /** When the Hub stored this row (confirmed_at may be earlier for email replies). */
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mint_ask_answers_current_uq").on(t.requestId, t.questionKey).where(sql`superseded_at IS NULL`),
    index("mint_ask_answers_request_idx").on(t.requestId),
  ],
);

/**
 * Customer email replies read from the Missive conversation. Each Missive
 * message is processed once. Clear answers are applied automatically; unclear
 * ones wait for an admin to accept or dismiss them.
 */
export const mintAskRepliesTable = pgTable(
  "mint_ask_replies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id").notNull().references(() => mintAskRequestsTable.id, { onDelete: "cascade" }),
    missiveMessageId: text("missive_message_id").notNull(),
    fromAddress: text("from_address"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    excerpt: text("excerpt").notNull(),
    /** { [questionKey]: { value, clear, quote, outcome: 'applied'|'needs_review'|'accepted'|'dismissed'|'older'|'unchanged' } } */
    extraction: jsonb("extraction").notNull(),
    /** 'applied' | 'needs_review' | 'no_answers' | 'reviewed' | 'error' */
    state: text("state").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("mint_ask_replies_message_uq").on(t.missiveMessageId), index("mint_ask_replies_request_idx").on(t.requestId)],
);

/**
 * Confirmation emails after answers arrive: one round per settled batch of
 * answers, one row per audience ('responder' = the customer, in-thread;
 * 'requester' = the staff member who asked). Each row is claimed before the
 * provider call and never retried automatically.
 */
export const mintAskNotificationsTable = pgTable(
  "mint_ask_notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id").notNull().references(() => mintAskRequestsTable.id, { onDelete: "cascade" }),
    round: integer("round").notNull(),
    audience: text("audience").notNull(),
    /** 'claimed' | 'sent' | 'failed' | 'unconfirmed' */
    state: text("state").notNull(),
    sendTo: text("send_to").notNull(),
    subject: text("subject").notNull(),
    detail: text("detail"),
    missiveDraftId: text("missive_draft_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("mint_ask_notifications_round_uq").on(t.requestId, t.round, t.audience), index("mint_ask_notifications_request_idx").on(t.requestId)],
);
