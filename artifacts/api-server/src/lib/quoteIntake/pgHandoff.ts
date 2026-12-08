import { aiQuoteDraftsTable, db, pvContactsTable, pvCustomersTable, quoteIntakeEventsTable, quoteIntakePrintavoHandoffsTable, type AiQuoteDraftData, type QuoteIntakePrintavoHandoffRow } from "@workspace/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { PrintavoApiError, quotesPageQuery, invoicesPageQuery, singleOrderStatusQuery } from "@workspace/printavo";
import { getPrintavoClient } from "../printavoGateway";
import { preparePrintavoQuote, verifySelectedCustomer } from "../quoteDrafts/service";
import { isQuoteIntakeEnabled, getQuoteIntakeService } from "./index";
import {
  LIVE_SAFE_STATE_EVIDENCE, WriterRejectedError, assertQuoteCreateOnly, liveGateBlockers,
  type CheckItem, type HandoffDeps, type HandoffLedger, type HandoffMode, type HandoffRow, type LiveQuoteWriter,
  type PilotCandidate, type PilotReader, type PilotReview, type QuoteTotals,
} from "./printavoHandoff";
import type { IntakeRequest } from "./types";

const toRow = (r: QuoteIntakePrintavoHandoffRow): HandoffRow => ({
  id: r.id, intakeId: r.intakeId, draftId: r.draftId, draftRevision: r.draftRevision,
  mode: r.mode as HandoffMode, status: r.status as HandoffRow["status"],
  requestDigest: r.requestDigest, requestPreview: r.requestPreview,
  resultQuoteId: r.resultQuoteId, resultVisualId: r.resultVisualId, error: r.error, actor: r.actor,
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

export function createPgHandoffLedger(): HandoffLedger {
  const t = quoteIntakePrintavoHandoffsTable;
  return {
    async get(intakeId, mode) {
      const [r] = await db.select().from(t).where(and(eq(t.intakeId, intakeId), eq(t.mode, mode))).limit(1);
      return r ? toRow(r) : null;
    },
    async claim(input) {
      const [inserted] = await db.insert(t).values({ ...input, status: "claimed" }).onConflictDoNothing().returning();
      if (inserted) return { claimed: true, row: toRow(inserted) };
      // Live: the global one-shot index may be held by another intake.
      const [existing] = await db.select().from(t).where(input.mode === "live" ? eq(t.mode, "live") : and(eq(t.intakeId, input.intakeId), eq(t.mode, input.mode))).limit(1);
      if (!existing) throw new Error("Handoff claim conflicted but no existing row was found.");
      return { claimed: false, existing: toRow(existing) };
    },
    async complete(id, result) {
      const [r] = await db.update(t).set({ status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId, error: null, updatedAt: new Date() })
        .where(and(eq(t.id, id), eq(t.status, "claimed"))).returning();
      if (!r) throw new Error("The handoff result could not be saved; it stays locked.");
      return toRow(r);
    },
    async markUnknown(id, error) {
      await db.update(t).set({ status: "unknown", error, updatedAt: new Date() }).where(and(eq(t.id, id), eq(t.status, "claimed")));
    },
    async getLive() {
      const [r] = await db.select().from(t).where(eq(t.mode, "live")).limit(1);
      return r ? toRow(r) : null;
    },
    async resolveUnknown(id, result) {
      const [r] = await db.update(t).set({ status: "created", resultQuoteId: result.quoteId, resultVisualId: result.visualId, updatedAt: new Date() })
        .where(and(eq(t.id, id), eq(t.status, "unknown"))).returning();
      if (!r) throw new Error("The uncertain attempt could not be resolved; it stays locked.");
      return toRow(r);
    },
    async latestReview(intakeId) {
      const e = quoteIntakeEventsTable;
      const [r] = await db.select({ detail: e.detail }).from(e)
        .where(and(eq(e.intakeId, intakeId), eq(e.kind, "pilot_reviewed"))).orderBy(desc(e.createdAt)).limit(1);
      return r ? (r.detail as PilotReview) : null;
    },
    async release(id) {
      await db.delete(t).where(and(eq(t.id, id), eq(t.status, "claimed")));
    },
    async addEvent(intakeId, kind, actor, detail) {
      await db.insert(quoteIntakeEventsTable).values({ intakeId, kind, actor, detail, messageRef: null });
    },
    // Serialized by a transaction-scoped advisory lock so the trial cap and
    // the per-intake uniqueness hold under concurrent calls.
    async claimDirect(input, max, opts) {
      const mode = opts?.mode ?? "direct";
      return db.transaction(async (trx) => {
        await trx.execute(sql`select pg_advisory_xact_lock(hashtext(${`quote_intake_${mode}_claim`}))`);
        const [mine] = await trx.select().from(t).where(and(eq(t.intakeId, input.intakeId), eq(t.mode, mode))).limit(1);
        if (mine) return { claimed: false as const, existing: toRow(mine), capReached: false };
        const [{ n }] = await trx.select({ n: sql<number>`count(*)::int` }).from(t)
          .where(opts?.since ? and(eq(t.mode, mode), sql`${t.createdAt} >= ${opts.since.toISOString()}`) : eq(t.mode, mode));
        if ((n ?? 0) >= max) return { claimed: false as const, existing: null, capReached: true };
        const [inserted] = await trx.insert(t).values({ ...input, mode, status: "claimed" }).onConflictDoNothing().returning();
        if (!inserted) return { claimed: false as const, existing: null, capReached: false };
        return { claimed: true as const, row: toRow(inserted) };
      });
    },
  };
}

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Unique verified customer and contact, read from the Printavo mirror only.
 * The selected customer must be the only customer with that exact name, match
 * the requested name, and the contact must be the only one on that customer
 * with the requested name.
 */
export async function verifyCustomerContactFromMirror(draft: AiQuoteDraftData, request: IntakeRequest): Promise<CheckItem> {
  const fail = (message: string): CheckItem => ({ code: "customer_contact", ok: false, message });
  const selected = draft.selectedCustomer;
  if (!selected?.contactId) return fail("No Printavo customer and contact are selected on the draft yet. Select them in the draft review.");
  let verified;
  try {
    verified = await verifySelectedCustomer(selected);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "The selected customer could not be verified.");
  }
  if (!verified?.contactId) return fail("The selected customer has no verified contact.");
  if (request.customer.name && norm(verified.companyName) !== norm(request.customer.name)) {
    return fail(`Selected customer "${verified.companyName}" is not the requested "${request.customer.name}".`);
  }
  const sameName = await db.select({ id: pvCustomersTable.printavoId }).from(pvCustomersTable)
    .where(sql`lower(trim(${pvCustomersTable.companyName})) = ${norm(verified.companyName)}`);
  if (sameName.length !== 1) return fail(`${sameName.length} Printavo customers are named "${verified.companyName}"; the customer is not unique.`);
  if (request.contact.name) {
    if (norm(verified.contactName) !== norm(request.contact.name)) return fail(`Selected contact is not the requested "${request.contact.name}".`);
    const contacts = await db.select({ id: pvContactsTable.printavoId }).from(pvContactsTable)
      .where(and(eq(pvContactsTable.customerId, verified.customerId), sql`lower(trim(${pvContactsTable.fullName})) = ${norm(request.contact.name)}`));
    if (contacts.length !== 1) return fail(`${contacts.length} contacts named "${request.contact.name}" exist on this customer; the contact is not unique.`);
  }
  return { code: "customer_contact", ok: true, message: `${verified.companyName} / ${verified.contactName} verified in the Printavo mirror (unique).` };
}

export function createPgHandoffDeps(): HandoffDeps {
  const ledger = createPgHandoffLedger();
  return {
    enabled: () => isQuoteIntakeEnabled(),
    async loadIntake(id) {
      const found = await getQuoteIntakeService().get(id);
      if (!found) return null;
      const draftId = found.record.draftId;
      if (!draftId) return { record: found.record, draft: null };
      const [d] = await db.select({ id: aiQuoteDraftsTable.id, status: aiQuoteDraftsTable.status, revision: aiQuoteDraftsTable.revision, draft: aiQuoteDraftsTable.draft })
        .from(aiQuoteDraftsTable).where(eq(aiQuoteDraftsTable.id, draftId)).limit(1);
      return { record: found.record, draft: d ? { ...d, draft: d.draft as AiQuoteDraftData } : null };
    },
    verifyCustomerContact: verifyCustomerContactFromMirror,
    // Intake only: goods status unset (stays out of Purchasing) and the
    // reviewed production due time; never the derived CONFIRM QUOTE default.
    prepare: (draftId, rev, productionDueAt, options) => preparePrintavoQuote(draftId, rev, { goodsStatus: "unset", productionDueAt, discountDollars: options?.discountDollars }),
    productionDueAt: async (record) => (await ledger.latestReview(record.id))?.productionDueAt ?? null,
    // Prefill only: the latest requested time noted in the pilot's history.
    async requestedProductionDueAt(record) {
      const e = quoteIntakeEventsTable;
      const [r] = await db.select({ detail: e.detail }).from(e)
        .where(and(eq(e.intakeId, record.id), eq(e.kind, "production_due_requested"))).orderBy(desc(e.createdAt)).limit(1);
      const v = (r?.detail as { productionDueAt?: unknown } | undefined)?.productionDueAt;
      return typeof v === "string" ? v : null;
    },
    safeStateEvidence: () => LIVE_SAFE_STATE_EVIDENCE,
    liveGateBlockers: () => liveGateBlockers(process.env, isQuoteIntakeEnabled(), LIVE_SAFE_STATE_EVIDENCE),
    ledger,
  };
}

/**
 * The live pilot writer: exactly one quoteCreate through the shared client's
 * non-retrying mutate. Only rate limiting and HTTP 4xx client errors are
 * treated as "refused before creation"; anything else is uncertain.
 */
export function createPrintavoLiveWriter(): LiveQuoteWriter {
  return {
    mode: "live",
    async createQuote(request) {
      assertQuoteCreateOnly(request);
      try {
        const r = await getPrintavoClient().mutate<{ quoteCreate: { id: string; visualId: number } }>(request);
        return { quoteId: r.quoteCreate.id, visualId: r.quoteCreate.visualId ?? null };
      } catch (err) {
        const code = err instanceof PrintavoApiError ? err.httpStatus ?? 0 : 0;
        if (code === 429 || (code >= 400 && code < 500 && code !== 408)) {
          throw new WriterRejectedError((err as Error).message);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
  };
}

interface OrderNode {
  id: string; visualId: number | null; nickname: string | null; createdAt: string;
  status: { id: string; name: string } | null;
  contact: { id: string; customer: { id: string } | null } | null;
}

interface OrderConnection { nodes: OrderNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }

const MAX_RECONCILE_PAGES = 4;

/** Read-only Printavo lookups for the live pilot (newest-first quote and invoice lists, status read). */
export function createPrintavoPilotReader(): PilotReader {
  const client = () => getPrintavoClient();
  async function scan(kind: "quote" | "invoice", since: number): Promise<{ complete: boolean; orders: PilotCandidate[] }> {
    const orders: PilotCandidate[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_RECONCILE_PAGES; page++) {
      const q: string = kind === "quote" ? quotesPageQuery({ after, sortDescending: true }) : invoicesPageQuery({ after, sortDescending: true });
      const res: Record<string, OrderConnection> = await client().query<Record<string, OrderConnection>>(q);
      const conn: OrderConnection = res[kind === "quote" ? "quotes" : "invoices"]!;
      for (const n of conn.nodes) {
        orders.push({ id: n.id, visualId: n.visualId, kind, nickname: n.nickname ?? "", customerId: n.contact?.customer?.id ?? null,
          contactId: n.contact?.id ?? null, createdAt: n.createdAt, statusName: n.status?.name ?? null });
      }
      // Newest-first by visual id; a page that ends before `since` means everything newer has been seen.
      if (conn.nodes.some((n) => Date.parse(n.createdAt) < since) || !conn.pageInfo.hasNextPage) return { complete: true, orders };
      after = conn.pageInfo.endCursor;
      if (!after) break;
    }
    return { complete: false, orders };
  }
  return {
    async recentOrders(since) {
      const ms = Date.parse(since);
      const quotes = await scan("quote", ms);
      const invoices = await scan("invoice", ms);
      return { complete: quotes.complete && invoices.complete, orders: [...quotes.orders, ...invoices.orders] };
    },
    async quoteStatus(quoteId) {
      const r = await client().query<{ quote: { status: { id: string; name: string } | null } | null }>(singleOrderStatusQuery("quote", quoteId));
      return r.quote?.status ?? null;
    },
    async quoteTotals(quoteId) {
      if (!/^\d{1,20}$/.test(quoteId)) throw new Error("Invalid quote id.");
      const r = await client().query<{ quote: QuoteTotals | null }>(`query { quote(id: "${quoteId}") { subtotal discount discountAsPercentage salesTax salesTaxAmount total } }`);
      return r.quote ?? null;
    },
  };
}
