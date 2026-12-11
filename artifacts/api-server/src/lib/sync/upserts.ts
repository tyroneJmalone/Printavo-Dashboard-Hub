import {
  db,
  pvOrdersTable,
  pvCustomersTable,
  pvContactsTable,
  pvStatusesTable,
  changeEventsTable,
  type InsertPvOrder,
  type PvOrder,
  type InsertChangeEvent,
} from "@workspace/db";
import { and, eq } from "drizzle-orm";
import type {
  PvOrderNode,
  PvCustomerNode,
  PvContactNode,
  PvStatusNode,
} from "@workspace/printavo";
import {
  contentHashOf,
  moneyStr,
  dateOrNull,
  sameInstant,
  normalizeTimestamps,
} from "./differ";

export interface UpsertOpts {
  emitEvents: boolean;
  syncRunId: number | null;
}

export type UpsertOutcomeKind = "created" | "updated" | "unchanged" | "converted";

export interface UpsertOutcome {
  outcome: UpsertOutcomeKind;
  events: number;
}

export interface EventBase {
  entityType: string;
  entityId: string;
  visualId: number | null;
  syncRunId: number | null;
}

function pushIfChanged(
  events: InsertChangeEvent[],
  base: EventBase,
  field: string,
  oldValue: unknown,
  newValue: unknown,
): void {
  if ((oldValue ?? null) !== (newValue ?? null)) {
    events.push({ ...base, eventType: "field_change", field, oldValue, newValue });
  }
}

async function persistEvents(
  events: InsertChangeEvent[],
  opts: UpsertOpts,
): Promise<number> {
  if (!opts.emitEvents || events.length === 0) return 0;
  await db.insert(changeEventsTable).values(events);
  return events.length;
}

export async function upsertOrder(
  rawNode: PvOrderNode,
  orderType: "quote" | "invoice",
  opts: UpsertOpts,
): Promise<UpsertOutcome> {
  const node = normalizeTimestamps(rawNode);
  const hash = contentHashOf(node);
  const [existing] = await db
    .select()
    .from(pvOrdersTable)
    .where(eq(pvOrdersTable.printavoId, node.id))
    .limit(1);

  // A classification change must never be skipped as "unchanged", even when
  // the node payload hashes identically.
  if (existing && existing.contentHash === hash && existing.orderType === orderType) {
    await db
      .update(pvOrdersTable)
      .set({ syncedAt: new Date() })
      .where(eq(pvOrdersTable.printavoId, node.id));
    return { outcome: "unchanged", events: 0 };
  }

  const row: InsertPvOrder = {
    printavoId: node.id,
    visualId: node.visualId,
    orderType,
    statusId: node.status?.id ?? null,
    statusName: node.status?.name ?? null,
    nickname: node.nickname ?? null,
    total: moneyStr(node.total),
    amountOutstanding: moneyStr(node.amountOutstanding),
    customerDueAt: dateOrNull(node.customerDueAt),
    invoiceAt: node.invoiceAt ?? null,
    productionDueAt: dateOrNull(node.dueAt),
    paymentDueAt: node.paymentDueAt ?? null,
    contactId: node.contact?.id ?? null,
    contactName: node.contact?.fullName ?? null,
    contactEmail: node.contact?.email ?? null,
    customerId: node.contact?.customer?.id ?? null,
    customerCompany: node.contact?.customer?.companyName ?? null,
    ownerEmail: node.owner?.email ?? null,
    printavoCreatedAt: dateOrNull(node.timestamps?.createdAt),
    printavoUpdatedAt: dateOrNull(node.timestamps?.updatedAt),
    data: node,
    contentHash: hash,
    // Any list-level change may mean new/edited extras (fees, files,
    // mockups, ...) — flag for the backup-module extras drip. Resetting
    // extrasAttemptedAt puts changed orders back in the front
    // (never-attempted, newest-first) tier of the drip, ahead of the
    // backfill backlog and cycled-back permanent failures.
    extrasStale: true,
    extrasAttemptedAt: null,
    // Order content changed — re-scan for mirrorable files (and re-queue
    // the public PDF, whose bytes change under a stable URL).
    filesStale: true,
    syncedAt: new Date(),
  };

  const events: InsertChangeEvent[] = [];
  const base: EventBase = {
    entityType: "order",
    entityId: node.id,
    visualId: node.visualId,
    syncRunId: opts.syncRunId,
  };

  if (existing) {
    if ((existing.statusId ?? null) !== (row.statusId ?? null)) {
      events.push({
        ...base,
        eventType: "status_change",
        field: "status",
        oldValue: existing.statusName,
        newValue: row.statusName,
      });
    }
    pushIfChanged(events, base, "total", existing.total, row.total);
    pushIfChanged(
      events,
      base,
      "amountOutstanding",
      existing.amountOutstanding,
      row.amountOutstanding,
    );
    pushIfChanged(events, base, "nickname", existing.nickname, row.nickname);
    pushIfChanged(events, base, "owner", existing.ownerEmail, row.ownerEmail);
    if (!sameInstant(existing.customerDueAt, row.customerDueAt ?? null)) {
      events.push({
        ...base,
        eventType: "field_change",
        field: "customerDueAt",
        oldValue: existing.customerDueAt?.toISOString() ?? null,
        newValue: row.customerDueAt?.toISOString() ?? null,
      });
    }
    pushIfChanged(events, base, "invoiceAt", existing.invoiceAt, row.invoiceAt);
    if (!sameInstant(existing.productionDueAt, row.productionDueAt ?? null)) {
      events.push({
        ...base,
        eventType: "field_change",
        field: "productionDueAt",
        oldValue: existing.productionDueAt?.toISOString() ?? null,
        newValue: row.productionDueAt?.toISOString() ?? null,
      });
    }
    pushIfChanged(events, base, "paymentDueAt", existing.paymentDueAt, row.paymentDueAt);
    if (existing.orderType === "quote" && orderType === "invoice") {
      return preserveSameIdConversion(node, row, base, events, opts);
    }
    if (events.length === 0) {
      events.push({ ...base, eventType: "updated" });
    }
    await db
      .update(pvOrdersTable)
      .set(row)
      .where(eq(pvOrdersTable.printavoId, node.id));
    const emitted = await persistEvents(events, opts);
    return { outcome: "updated", events: emitted };
  }

  return db.transaction(async tx => {
    let converted = false;
    if (orderType === "invoice" && row.customerId != null) {
      const priorQuotes = await tx
        .select()
        .from(pvOrdersTable)
        .where(
          and(
            eq(pvOrdersTable.visualId, node.visualId),
            eq(pvOrdersTable.customerId, row.customerId),
            eq(pvOrdersTable.orderType, "quote"),
          ),
        )
        .limit(2)
        .for("update");
      // Ambiguous customer/visual identity must not destroy either quote.
      const priorQuote = priorQuotes.length === 1 ? priorQuotes[0] : undefined;
      if (priorQuote) {
        await tx
          .delete(pvOrdersTable)
          .where(eq(pvOrdersTable.printavoId, priorQuote.printavoId));
        row.firstSeenAt = priorQuote.firstSeenAt;
        events.push({
          ...base,
          eventType: "converted",
          field: "orderType",
          oldValue: {
            printavoId: priorQuote.printavoId, orderType: "quote",
            quoteHistoryVersion: "1",
            quoteCreatedAt: priorQuote.printavoCreatedAt?.toISOString() ?? null,
            customerId: priorQuote.customerId, statusName: priorQuote.statusName,
          },
          newValue: {
            printavoId: node.id, orderType: "invoice",
            customerId: row.customerId, statusName: row.statusName,
          },
        });
        converted = true;
      }
    }
    if (!converted) {
      events.push({
        ...base,
        eventType: "created",
        newValue: { statusName: row.statusName, total: row.total },
      });
    }
    await tx.insert(pvOrdersTable).values(row);
    // Conversion evidence is a preservation record, including during quiet seed
    // runs. It must commit atomically with replacement of the original quote.
    const retainedEvents = opts.emitEvents ? events : events.filter(e => e.eventType === "converted");
    if (retainedEvents.length) await tx.insert(changeEventsTable).values(retainedEvents);
    const emitted = retainedEvents.length;
    return { outcome: converted ? "converted" : "created", events: emitted };
  });
}

/**
 * Versioned conversion snapshot for a quote whose Printavo ID survived
 * conversion. `quote` must be the stored pre-update quote row: its creation
 * timestamp is the original quote date (null stays null, never observed time).
 */
export function sameIdConversionEvent(
  quote: Pick<PvOrder, "printavoId" | "printavoCreatedAt" | "customerId" | "statusName" | "visualId">,
  row: Pick<InsertPvOrder, "printavoId" | "customerId" | "statusName">,
  base: EventBase,
): InsertChangeEvent {
  return {
    ...base,
    eventType: "converted",
    field: "orderType",
    oldValue: {
      printavoId: quote.printavoId, orderType: "quote",
      quoteHistoryVersion: "1",
      quoteCreatedAt: quote.printavoCreatedAt?.toISOString() ?? null,
      customerId: quote.customerId, statusName: quote.statusName,
      visualId: quote.visualId,
    },
    newValue: {
      printavoId: row.printavoId, orderType: "invoice",
      customerId: row.customerId, statusName: row.statusName,
      identity: "same_id",
    },
  };
}

/**
 * Same-ID quote→invoice conversion (Printavo sometimes keeps the internal ID
 * when staff change a quote's status into an invoice status). The pre-update
 * quote row is the only place its original creation date and identity live,
 * so the versioned snapshot is written in the same transaction as the update,
 * even during quiet (emitEvents=false) syncs. The row lock plus re-read makes
 * retries and concurrent syncs record at most one snapshot: once the update
 * commits, the row is an invoice and no later sync sees a quote to convert.
 * Dates come only from the stored quote, never from observation time.
 */
async function preserveSameIdConversion(
  node: PvOrderNode,
  row: InsertPvOrder,
  base: EventBase,
  events: InsertChangeEvent[],
  opts: UpsertOpts,
): Promise<UpsertOutcome> {
  return db.transaction(async tx => {
    const [locked] = await tx
      .select()
      .from(pvOrdersTable)
      .where(eq(pvOrdersTable.printavoId, node.id))
      .limit(1)
      .for("update");
    const retained: InsertChangeEvent[] = opts.emitEvents ? [...events] : [];
    let converted = false;
    if (locked?.orderType === "quote") {
      const prior = await tx
        .select()
        .from(changeEventsTable)
        .where(
          and(
            eq(changeEventsTable.entityType, "order"),
            eq(changeEventsTable.eventType, "converted"),
            eq(changeEventsTable.entityId, node.id),
          ),
        );
      const alreadyPreserved = prior.some(e => {
        const old = e.oldValue as Record<string, unknown> | null;
        return old?.printavoId === node.id && old?.quoteHistoryVersion === "1";
      });
      if (!alreadyPreserved) retained.push(sameIdConversionEvent(locked, row, base));
      converted = true;
    }
    await tx.update(pvOrdersTable).set(row).where(eq(pvOrdersTable.printavoId, node.id));
    if (retained.length) await tx.insert(changeEventsTable).values(retained);
    return { outcome: converted ? "converted" : "updated", events: retained.length };
  });
}

export async function upsertCustomer(
  rawNode: PvCustomerNode,
  opts: UpsertOpts,
): Promise<UpsertOutcome> {
  const node = normalizeTimestamps(rawNode);
  const hash = contentHashOf(node);
  const [existing] = await db
    .select()
    .from(pvCustomersTable)
    .where(eq(pvCustomersTable.printavoId, node.id))
    .limit(1);

  if (existing && existing.contentHash === hash) {
    await db
      .update(pvCustomersTable)
      .set({ syncedAt: new Date() })
      .where(eq(pvCustomersTable.printavoId, node.id));
    return { outcome: "unchanged", events: 0 };
  }

  const row = {
    printavoId: node.id,
    companyName: node.companyName ?? null,
    primaryContactId: node.primaryContact?.id ?? null,
    ownerEmail: node.owner?.email ?? null,
    printavoCreatedAt: dateOrNull(node.timestamps?.createdAt),
    printavoUpdatedAt: dateOrNull(node.timestamps?.updatedAt),
    data: node,
    contentHash: hash,
    syncedAt: new Date(),
  };

  const events: InsertChangeEvent[] = [];
  const base: EventBase = {
    entityType: "customer",
    entityId: node.id,
    visualId: null,
    syncRunId: opts.syncRunId,
  };

  if (existing) {
    pushIfChanged(events, base, "companyName", existing.companyName, row.companyName);
    pushIfChanged(events, base, "owner", existing.ownerEmail, row.ownerEmail);
    if (events.length === 0) events.push({ ...base, eventType: "updated" });
    await db
      .update(pvCustomersTable)
      .set(row)
      .where(eq(pvCustomersTable.printavoId, node.id));
    const emitted = await persistEvents(events, opts);
    return { outcome: "updated", events: emitted };
  }

  events.push({
    ...base,
    eventType: "created",
    newValue: { companyName: row.companyName },
  });
  await db.insert(pvCustomersTable).values(row);
  const emitted = await persistEvents(events, opts);
  return { outcome: "created", events: emitted };
}

export async function upsertContact(
  rawNode: PvContactNode,
  opts: UpsertOpts,
): Promise<UpsertOutcome> {
  const node = normalizeTimestamps(rawNode);
  const hash = contentHashOf(node);
  const [existing] = await db
    .select()
    .from(pvContactsTable)
    .where(eq(pvContactsTable.printavoId, node.id))
    .limit(1);

  if (existing && existing.contentHash === hash) {
    await db
      .update(pvContactsTable)
      .set({ syncedAt: new Date() })
      .where(eq(pvContactsTable.printavoId, node.id));
    return { outcome: "unchanged", events: 0 };
  }

  const row = {
    printavoId: node.id,
    fullName: node.fullName ?? null,
    email: node.email ?? null,
    phone: node.phone ?? null,
    customerId: node.customer?.id ?? null,
    printavoCreatedAt: dateOrNull(node.timestamps?.createdAt),
    printavoUpdatedAt: dateOrNull(node.timestamps?.updatedAt),
    data: node,
    contentHash: hash,
    syncedAt: new Date(),
  };

  const events: InsertChangeEvent[] = [];
  const base: EventBase = {
    entityType: "contact",
    entityId: node.id,
    visualId: null,
    syncRunId: opts.syncRunId,
  };

  if (existing) {
    pushIfChanged(events, base, "fullName", existing.fullName, row.fullName);
    pushIfChanged(events, base, "email", existing.email, row.email);
    pushIfChanged(events, base, "phone", existing.phone, row.phone);
    pushIfChanged(events, base, "customer", existing.customerId, row.customerId);
    if (events.length === 0) events.push({ ...base, eventType: "updated" });
    await db
      .update(pvContactsTable)
      .set(row)
      .where(eq(pvContactsTable.printavoId, node.id));
    const emitted = await persistEvents(events, opts);
    return { outcome: "updated", events: emitted };
  }

  events.push({
    ...base,
    eventType: "created",
    newValue: { fullName: row.fullName, email: row.email },
  });
  await db.insert(pvContactsTable).values(row);
  const emitted = await persistEvents(events, opts);
  return { outcome: "created", events: emitted };
}

export async function upsertStatus(
  rawNode: PvStatusNode,
  opts: UpsertOpts,
): Promise<UpsertOutcome> {
  const node = normalizeTimestamps(rawNode);
  const hash = contentHashOf(node);
  const [existing] = await db
    .select()
    .from(pvStatusesTable)
    .where(eq(pvStatusesTable.printavoId, node.id))
    .limit(1);

  if (existing && existing.contentHash === hash) {
    await db
      .update(pvStatusesTable)
      .set({ syncedAt: new Date() })
      .where(eq(pvStatusesTable.printavoId, node.id));
    return { outcome: "unchanged", events: 0 };
  }

  const events: InsertChangeEvent[] = [];
  const base: EventBase = {
    entityType: "status",
    entityId: node.id,
    visualId: null,
    syncRunId: opts.syncRunId,
  };

  if (existing) {
    pushIfChanged(events, base, "name", existing.name, node.name);
    if (events.length === 0) events.push({ ...base, eventType: "updated" });
    await db
      .update(pvStatusesTable)
      .set({ name: node.name, data: node, contentHash: hash, syncedAt: new Date() })
      .where(eq(pvStatusesTable.printavoId, node.id));
    const emitted = await persistEvents(events, opts);
    return { outcome: "updated", events: emitted };
  }

  events.push({ ...base, eventType: "created", newValue: { name: node.name } });
  await db.insert(pvStatusesTable).values({
    printavoId: node.id,
    name: node.name,
    data: node,
    contentHash: hash,
  });
  const emitted = await persistEvents(events, opts);
  return { outcome: "created", events: emitted };
}
