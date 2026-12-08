import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { aiQuoteDraftsTable } from "./aiQuoteDrafts";

/**
 * Quote intake (development-only first pass, synthetic data only).
 *
 * An approved assistant hands in a minimal structured quote request that came
 * from Tyler's voice or from a Missive email Tyler personally flagged. The
 * intake keeps ONE open request per stable source reference, lists exactly
 * what is missing, previews (never sends) a single clarification email to
 * Tyler, and hands complete requests to the existing AI Quote Drafts review.
 *
 * Hub-owned and additive: nothing here changes ai_quote_drafts. Email and
 * reply text are stored as reference data only — they never approve a reorder
 * or a Printavo write.
 */
export const quoteIntakeRequestsTable = pgTable(
  "quote_intake_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Short human reference used in the clarification subject/body, e.g. QI-7F3A21. */
    reference: text("reference").notNull(),
    sourceKind: text("source_kind").notNull(), // voice | missive_flag
    /** Stable source reference: voice request ref or Missive conversation id. */
    sourceRef: text("source_ref").notNull(),
    /** Email thread the clarification and answers belong to (Missive conversation id), if any. */
    threadRef: text("thread_ref"),
    synthetic: boolean("synthetic").notNull(),
    status: text("status").notNull(), // needs_info | awaiting_approval | handed_off | closed
    shortJobName: text("short_job_name").notNull(),
    /** Merged structured request (reference data). */
    request: jsonb("request").notNull(),
    /** Evaluated missing items, each { code, message }. */
    missing: jsonb("missing").notNull(),
    /** Reorder evaluation: candidates, selected prior job, changes. */
    reorder: jsonb("reorder"),
    /** Staff approval of exact customer + prior job (Hub UI only, never from email). */
    approval: jsonb("approval"),
    /** Clarification email PREVIEW only. There is no send path. */
    clarificationPreview: jsonb("clarification_preview"),
    draftId: uuid("draft_id").references(() => aiQuoteDraftsTable.id, { onDelete: "set null" }),
    /** Draft revision this intake last wrote; a different revision means a human edited it. */
    draftRevision: integer("draft_revision"),
    revision: integer("revision").notNull().default(1),
    submittedBy: text("submitted_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("quote_intake_requests_source_uq").on(t.sourceKind, t.sourceRef),
    uniqueIndex("quote_intake_requests_reference_uq").on(t.reference),
    index("quote_intake_requests_created_idx").on(t.createdAt),
  ],
);

export const quoteIntakeEventsTable = pgTable(
  "quote_intake_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    intakeId: uuid("intake_id")
      .notNull()
      .references(() => quoteIntakeRequestsTable.id, { onDelete: "cascade" }),
    /** submitted | answer_applied | answer_not_merged | draft_created | draft_updated | approved | duplicate_ignored */
    kind: text("kind").notNull(),
    /** Stable message reference (voice ref / Missive message id). Unique per intake for answers. */
    messageRef: text("message_ref"),
    actor: text("actor").notNull(),
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("quote_intake_events_message_uq").on(t.intakeId, t.messageRef),
    index("quote_intake_events_intake_idx").on(t.intakeId, t.createdAt),
  ],
);

export type QuoteIntakeRequestRow = typeof quoteIntakeRequestsTable.$inferSelect;
export type QuoteIntakeEventRow = typeof quoteIntakeEventsTable.$inferSelect;

/**
 * Development-only Printavo handoff ledger for quote intake. One row per
 * intake and writer mode ("mock" only in this pass). The unique index is the
 * duplicate guard; a row in "claimed" or "unknown" blocks every retry until a
 * person verifies it. Mock rows never change ai_quote_drafts.
 */
export const quoteIntakePrintavoHandoffsTable = pgTable(
  "quote_intake_printavo_handoffs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    intakeId: uuid("intake_id")
      .notNull()
      .references(() => quoteIntakeRequestsTable.id, { onDelete: "cascade" }),
    draftId: uuid("draft_id").notNull(),
    draftRevision: integer("draft_revision").notNull(),
    mode: text("mode").notNull(), // mock | live (live = the one approved Beercelona pilot)
    status: text("status").notNull(), // claimed | created | unknown
    /** sha256 of the exact quoteCreate request that was (or would be) sent. */
    requestDigest: text("request_digest").notNull(),
    /** The exact request text, for review. */
    requestPreview: text("request_preview").notNull(),
    resultQuoteId: text("result_quote_id"),
    resultVisualId: integer("result_visual_id"),
    error: text("error"),
    actor: text("actor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("quote_intake_printavo_handoffs_uq").on(t.intakeId, t.mode),
    // One live Printavo write ever, across every intake (the approved pilot).
    uniqueIndex("quote_intake_printavo_handoffs_live_once").on(t.mode).where(sql`mode = 'live'`),
  ],
);

export type QuoteIntakePrintavoHandoffRow = typeof quoteIntakePrintavoHandoffsTable.$inferSelect;

/**
 * Voice Quote Queue (Tyler, 2026-12-08). One row per Missive comment the Hub
 * has claimed from the pinned queue conversation. The primary key is the
 * comment id, so a comment is processed at most once: the row is inserted
 * ("processing") BEFORE any work, and a comment is never re-read after that,
 * even if it is edited. A row left in "processing" after a crash is shown
 * for manual checking and never retried.
 */
export const quoteQueueCommentsTable = pgTable(
  "quote_queue_comments",
  {
    commentId: text("comment_id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    commentCreatedAt: timestamp("comment_created_at", { withTimezone: true }).notNull(),
    /** processing | created | held | ignored | duplicate | failed */
    status: text("status").notNull(),
    reason: text("reason"),
    /** Look-alike key (customer, style, color, sizes, decoration, due). */
    fingerprint: text("fingerprint"),
    intakeId: uuid("intake_id"),
    intakeReference: text("intake_reference"),
    draftId: uuid("draft_id"),
    quoteId: text("quote_id"),
    visualId: integer("visual_id"),
    total: text("total"),
    detail: jsonb("detail"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("quote_queue_comments_created_idx").on(t.commentCreatedAt)],
);

/** Single-row monitor state: start marker (no comment before it is ever read) and last check. */
export const quoteQueueStateTable = pgTable("quote_queue_state", {
  id: integer("id").primaryKey(),
  conversationId: text("conversation_id").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  lastCheckAt: timestamp("last_check_at", { withTimezone: true }),
  lastResult: text("last_result"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
