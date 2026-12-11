import { pgTable, uuid, text, jsonb, timestamp, uniqueIndex, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

/** Tracking only: deliberately no FK to PO submissions and no submit state. */
export const externalVendorOrdersTable = pgTable("external_vendor_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  vendor: text("vendor").notNull(),
  reference: text("reference").notNull(),
  poNumber: text("po_number").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  archived: boolean("archived").notNull().default(false),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex("external_vendor_orders_reference_uq").on(t.vendor, t.reference)]);
export const insertExternalVendorOrderSchema = createInsertSchema(externalVendorOrdersTable).omit({id:true,createdAt:true});

/**
 * Durable summaries of "Import last 7 days" runs so staff can see the outcome
 * after leaving the page. Tracking-only bookkeeping: no link to purchasing.
 * `vendors` holds per-vendor { vendor, status, since, through, dateBasis,
 * imported, updated, skippedHub, errors[] } for the run.
 */
export const externalVendorImportRunsTable = pgTable("external_vendor_import_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  status: text("status").notNull(), // running | succeeded | partial | failed
  since: timestamp("since", { withTimezone: true }).notNull(),
  through: timestamp("through", { withTimezone: true }).notNull(),
  vendors: jsonb("vendors").notNull().default([]),
  failure: text("failure"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});
