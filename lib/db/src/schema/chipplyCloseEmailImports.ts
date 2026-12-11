import { pgTable, text, uuid, timestamp, index } from "drizzle-orm/pg-core";
import { chipplyStoresTable } from "./chipplyStores";

/**
 * Audit trail for automatic store creation from Chipply "Web Store Closed"
 * emails read from Missive (label "Merch Payouts").
 *
 * One row per Missive message the Hub has examined, so each email body is
 * read once. A store is only ever created from an exact Sales ID found in
 * the email's own chipply.com link — never from a name match — and an
 * existing store with that Sales ID is never changed.
 */
export const chipplyCloseEmailImportsTable = pgTable(
  "chipply_close_email_imports",
  {
    messageId: text("message_id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    subject: text("subject"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    /** Chipply Sales ID (= Sales → Chipply Stores event id), when exactly one was found. */
    salesId: text("sales_id"),
    /** created | already_in_hub | no_sales_id | multiple_sales_ids | unreadable */
    outcome: text("outcome").notNull(),
    detail: text("detail"),
    storeId: uuid("store_id").references(() => chipplyStoresTable.id, { onDelete: "set null" }),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("chipply_close_email_imports_processed_idx").on(t.processedAt)],
);

export type ChipplyCloseEmailImport = typeof chipplyCloseEmailImportsTable.$inferSelect;
