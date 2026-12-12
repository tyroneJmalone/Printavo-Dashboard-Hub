import { pgTable, uuid, text, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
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
  },
  (t) => [
    uniqueIndex("mint_ask_answers_current_uq").on(t.requestId, t.questionKey).where(sql`superseded_at IS NULL`),
    index("mint_ask_answers_request_idx").on(t.requestId),
  ],
);
