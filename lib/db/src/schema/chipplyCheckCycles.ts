import { pgTable, uuid, text, date, integer, jsonb, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { chipplyStoresTable } from "./chipplyStores";

/**
 * Finance → Chipply Checks weekly cycle (Tyler, 2026-12-11).
 *
 * Every Wednesday at 8 AM Eastern the Hub sorts closed Chipply stores into
 * "Held for error", "Pending 1-week pause" and "Final" (ready for approval).
 * Hub-only bookkeeping: these tables never cause a QuickBooks write.
 *
 * One row per run day (Eastern calendar date). The primary key is the claim:
 * a day can only be run once.
 */
export const chipplyCheckCyclesTable = pgTable("chipply_check_cycles", {
  cycleDate: date("cycle_date").primaryKey(),
  trigger: text("trigger").notNull(), // schedule | manual
  runBy: text("run_by"),
  state: text("state").notNull().default("running"), // running | complete | failed
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  /** Frozen result: the three groups plus stores reported but not moved. */
  result: jsonb("result"),
  /** Summary email ledger: claimed before sending, never resent automatically. */
  email: jsonb("email"),
});

/** Each store's current place in the weekly cycle. Cascade-deleted with the store. */
export const chipplyCheckCycleStoresTable = pgTable("chipply_check_cycle_stores", {
  storeId: uuid("store_id").primaryKey().references(() => chipplyStoresTable.id, { onDelete: "cascade" }),
  state: text("state").notNull(), // pending | final | held | completed
  /** Run day the current one-week pause started (null while held). */
  intakeCycle: date("intake_cycle"),
  /** Draft figures + payee + latest close email recorded at intake. */
  fingerprint: text("fingerprint"),
  snapshot: jsonb("snapshot"),
  holdReasons: jsonb("hold_reasons").$type<string[]>().notNull().default([]),
  lastCycle: date("last_cycle"),
  finalizedCycle: date("finalized_cycle"),
  restarts: integer("restarts").notNull().default(0),
  history: jsonb("history").$type<Array<{ cycle: string; event: string; detail?: string }>>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Figures from a NEWER close email for a store staff already entered or
 * edited. Shown on the store page to accept or dismiss; never applied silently.
 */
export const chipplyStorePendingUpdatesTable = pgTable(
  "chipply_store_pending_updates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id").notNull().references(() => chipplyStoresTable.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    figures: jsonb("figures").notNull(),
    status: text("status").notNull().default("pending"), // pending | accepted | dismissed
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("chipply_store_pending_updates_message_idx").on(t.messageId),
    index("chipply_store_pending_updates_store_idx").on(t.storeId),
  ],
);
