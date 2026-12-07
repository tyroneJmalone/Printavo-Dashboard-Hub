import { aiQuoteDraftsTable, db, pvContactsTable, pvCustomersTable, quoteIntakeEventsTable, quoteIntakePrintavoHandoffsTable, type AiQuoteDraftData, type QuoteIntakePrintavoHandoffRow } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { preparePrintavoQuote, verifySelectedCustomer } from "../quoteDrafts/service";
import { isQuoteIntakeEnabled, getQuoteIntakeService } from "./index";
import { LIVE_SAFE_STATE_EVIDENCE, type CheckItem, type HandoffDeps, type HandoffLedger, type HandoffRow } from "./printavoHandoff";
import type { IntakeRequest } from "./types";

const toRow = (r: QuoteIntakePrintavoHandoffRow): HandoffRow => ({
  id: r.id, intakeId: r.intakeId, draftId: r.draftId, draftRevision: r.draftRevision,
  mode: r.mode as "mock", status: r.status as HandoffRow["status"],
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
      const [existing] = await db.select().from(t).where(and(eq(t.intakeId, input.intakeId), eq(t.mode, input.mode))).limit(1);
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
    async release(id) {
      await db.delete(t).where(and(eq(t.id, id), eq(t.status, "claimed")));
    },
    async addEvent(intakeId, kind, actor, detail) {
      await db.insert(quoteIntakeEventsTable).values({ intakeId, kind, actor, detail, messageRef: null });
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
    prepare: (draftId, rev) => preparePrintavoQuote(draftId, rev),
    safeStateEvidence: () => LIVE_SAFE_STATE_EVIDENCE,
    ledger: createPgHandoffLedger(),
  };
}
