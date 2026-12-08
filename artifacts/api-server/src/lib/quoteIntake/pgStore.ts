import {
  aiQuoteDraftsTable,
  db,
  quoteIntakeEventsTable,
  quoteIntakeRequestsTable,
  type QuoteIntakeEventRow,
  type QuoteIntakeRequestRow,
} from "@workspace/db";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DraftSnapshot, IntakeEvent, IntakeRecord, IntakeStore, IntakeTx } from "./types";

type Executor = Pick<typeof db, "select" | "insert" | "update" | "execute">;
type Database = Executor & Pick<typeof db, "transaction">;

function toRecord(row: QuoteIntakeRequestRow): IntakeRecord {
  return {
    id: row.id,
    reference: row.reference,
    sourceKind: row.sourceKind as IntakeRecord["sourceKind"],
    sourceRef: row.sourceRef,
    threadRef: row.threadRef,
    synthetic: row.synthetic,
    status: row.status as IntakeRecord["status"],
    shortJobName: row.shortJobName,
    request: row.request as IntakeRecord["request"],
    missing: row.missing as IntakeRecord["missing"],
    reorder: row.reorder as IntakeRecord["reorder"],
    approval: row.approval as IntakeRecord["approval"],
    clarificationPreview: row.clarificationPreview as IntakeRecord["clarificationPreview"],
    draftId: row.draftId,
    draftRevision: row.draftRevision,
    revision: row.revision,
    submittedBy: row.submittedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toEvent(row: QuoteIntakeEventRow): IntakeEvent {
  return {
    kind: row.kind as IntakeEvent["kind"],
    messageRef: row.messageRef,
    actor: row.actor,
    detail: (row.detail as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function txOps(ex: Executor): IntakeTx {
  const draftSnapshot = (row: { id: string; status: string; revision: number }): DraftSnapshot => ({
    id: row.id, status: row.status, revision: row.revision,
  });
  return {
    async findBySource(kind, ref) {
      const [row] = await ex.select().from(quoteIntakeRequestsTable)
        .where(and(eq(quoteIntakeRequestsTable.sourceKind, kind), eq(quoteIntakeRequestsTable.sourceRef, ref))).limit(1);
      return row ? toRecord(row) : null;
    },
    async findByReference(reference) {
      const [row] = await ex.select().from(quoteIntakeRequestsTable)
        .where(eq(quoteIntakeRequestsTable.reference, reference)).limit(1);
      return row ? toRecord(row) : null;
    },
    async findById(id) {
      const [row] = await ex.select().from(quoteIntakeRequestsTable).where(eq(quoteIntakeRequestsTable.id, id)).limit(1);
      return row ? toRecord(row) : null;
    },
    async insert(record) {
      const [row] = await ex.insert(quoteIntakeRequestsTable).values({ ...record }).returning();
      return toRecord(row!);
    },
    async update(record) {
      const [row] = await ex.update(quoteIntakeRequestsTable).set({
        threadRef: record.threadRef,
        status: record.status,
        shortJobName: record.shortJobName,
        request: record.request,
        missing: record.missing,
        reorder: record.reorder,
        approval: record.approval,
        clarificationPreview: record.clarificationPreview,
        draftId: record.draftId,
        draftRevision: record.draftRevision,
        revision: record.revision,
        updatedAt: new Date(),
      }).where(eq(quoteIntakeRequestsTable.id, record.id)).returning();
      return toRecord(row!);
    },
    async promoteFromSynthetic(id) {
      const [row] = await ex.update(quoteIntakeRequestsTable).set({ synthetic: false, updatedAt: new Date() })
        .where(and(eq(quoteIntakeRequestsTable.id, id), eq(quoteIntakeRequestsTable.synthetic, true))).returning();
      return row ? toRecord(row) : null;
    },
    async addEvent(intakeId, event) {
      const rows = await ex.insert(quoteIntakeEventsTable).values({
        intakeId, kind: event.kind, messageRef: event.messageRef, actor: event.actor, detail: event.detail,
      }).onConflictDoNothing().returning({ id: quoteIntakeEventsTable.id });
      return rows.length > 0;
    },
    async hasEvent(intakeId, messageRef) {
      const [row] = await ex.select({ id: quoteIntakeEventsTable.id }).from(quoteIntakeEventsTable)
        .where(and(eq(quoteIntakeEventsTable.intakeId, intakeId), eq(quoteIntakeEventsTable.messageRef, messageRef))).limit(1);
      return Boolean(row);
    },
    async getDraft(id) {
      const [row] = await ex.select({ id: aiQuoteDraftsTable.id, status: aiQuoteDraftsTable.status, revision: aiQuoteDraftsTable.revision })
        .from(aiQuoteDraftsTable).where(eq(aiQuoteDraftsTable.id, id)).limit(1);
      return row ? draftSnapshot(row) : null;
    },
    async createDraft(input) {
      const [row] = await ex.insert(aiQuoteDraftsTable).values({
        prompt: input.prompt, draft: input.draft, createdByEmail: input.createdByEmail,
      }).returning({ id: aiQuoteDraftsTable.id, status: aiQuoteDraftsTable.status, revision: aiQuoteDraftsTable.revision });
      return draftSnapshot(row!);
    },
    async updateDraftIfRevision(id, expectedRevision, prompt, draft) {
      const [row] = await ex.update(aiQuoteDraftsTable).set({
        prompt, draft, revision: sql`${aiQuoteDraftsTable.revision} + 1`, error: null,
      }).where(and(
        eq(aiQuoteDraftsTable.id, id),
        eq(aiQuoteDraftsTable.status, "draft"),
        eq(aiQuoteDraftsTable.revision, expectedRevision),
      )).returning({ id: aiQuoteDraftsTable.id, status: aiQuoteDraftsTable.status, revision: aiQuoteDraftsTable.revision });
      return row ? draftSnapshot(row) : null;
    },
  };
}

/** Postgres store: each unit of work is one transaction under an advisory lock on its key. */
export function createPgIntakeStore(database: Database = db): IntakeStore {
  return {
    async run(lockKey, fn) {
      return database.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`quote-intake:${lockKey}`}))`);
        return fn(txOps(tx as unknown as Executor));
      });
    },
    async list(limit) {
      const rows = await database.select().from(quoteIntakeRequestsTable)
        .orderBy(desc(quoteIntakeRequestsTable.createdAt)).limit(limit);
      return rows.map(toRecord);
    },
    async get(id) {
      const [row] = await database.select().from(quoteIntakeRequestsTable).where(eq(quoteIntakeRequestsTable.id, id)).limit(1);
      if (!row) return null;
      const events = await database.select().from(quoteIntakeEventsTable)
        .where(eq(quoteIntakeEventsTable.intakeId, id)).orderBy(quoteIntakeEventsTable.createdAt);
      const draft = row.draftId ? await txOps(database).getDraft(row.draftId) : null;
      return { record: toRecord(row), events: events.map(toEvent), draft };
    },
  };
}

/** Hold used by the existing CONFIRM QUOTE route: every intake-linked draft is held (drafts without an intake are unaffected). */
export async function intakeHoldForDraft(draftId: string, database: Executor = db): Promise<string | null> {
  const [row] = await database.select({
    reference: quoteIntakeRequestsTable.reference,
    status: quoteIntakeRequestsTable.status,
    synthetic: quoteIntakeRequestsTable.synthetic,
  }).from(quoteIntakeRequestsTable).where(eq(quoteIntakeRequestsTable.draftId, draftId)).limit(1);
  if (!row) return null;
  if (row.synthetic) return `This draft came from synthetic quote intake ${row.reference} and can never be created in Printavo.`;
  if (row.status !== "handed_off") return `Quote intake ${row.reference} has open questions. Resolve them before creating the quote.`;
  // CONFIRM QUOTE would create need-ordering lines and derive a production
  // date; intake drafts may only go through the gated intake handoff.
  return `This draft belongs to quote intake ${row.reference}. Create it only through that request's gated Printavo handoff.`;
}
