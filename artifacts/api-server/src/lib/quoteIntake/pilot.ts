import { randomBytes } from "node:crypto";
import { buildDraftFromFacts, verifySelectedCustomer, type QuoteFacts } from "../quoteDrafts/service";
import { isQuoteIntakeEnabled } from "./index";
import { createPgIntakeStore } from "./pgStore";
import { PILOT } from "./printavoHandoff";
import { IntakeError, type IntakeRecord, type IntakeRequest } from "./types";

/**
 * The one approved non-synthetic pilot: Tyler's Soccer Palooza request for
 * his own Beercelona customer. Created only by an admin in the development
 * Hub, never by an assistant. Creating it writes to the Hub database only
 * (one intake row, one AI Quote Draft, one event); the vendor and Printavo
 * mirror reads are the same ones a normal AI quote draft makes. It never calls
 * Printavo create and never sends anything. Idempotent on PILOT.sourceRef.
 */
export const PILOT_REQUEST: IntakeRequest = {
  customer: { name: PILOT.customerName, customerId: PILOT.customerId },
  contact: { name: PILOT.contactName, email: null },
  garments: [{
    style: "ST350", description: "Sport-Tek ST350 shirt", color: "Maroon", totalQuantity: 100,
    sizes: [{ size: "S", quantity: 12 }, { size: "M", quantity: 12 }, { size: "L", quantity: 76 }],
  }],
  decorations: [
    { location: "Front", method: "Screen print", colorCount: 2, details: null },
    { location: "Back", method: "Screen print", colorCount: 1, details: null },
  ],
  dueDate: "2026-12-11",
  reorder: { isReorder: false, priorJobRef: null, sameAsBefore: null, changes: [] },
  referenceNotes: [{ ref: PILOT.sourceRef, text: "Tyler-approved pilot: one unsent Printavo test quote for Beercelona / Tyler Gauthier. Default Quote status, no notification, no purchasing or production routing." }],
};

function pilotFacts(reference: string): QuoteFacts {
  const g = PILOT_REQUEST.garments[0]!;
  return {
    companyCustomerName: PILOT.customerName,
    contactName: PILOT.contactName,
    nickname: PILOT.nickname,
    dueDate: PILOT_REQUEST.dueDate,
    customerNote: "",
    productionNote: `Hub quote-intake pilot ${reference}. Test quote for Beercelona — do not order.`,
    garments: [{ brand: "Sport-Tek", style: g.style!, description: g.description, color: g.color!, sizes: g.sizes }],
    decorations: PILOT_REQUEST.decorations.map((d) => ({ location: d.location!, method: d.method!, colorCount: d.colorCount, details: d.details })),
    uncertainties: [],
  };
}

export async function createBeercelonaPilot(actor: string): Promise<{ outcome: "created" | "existing"; record: IntakeRecord }> {
  if (!isQuoteIntakeEnabled()) throw new IntakeError("not_found", "Not found");
  const store = createPgIntakeStore();
  const existing = await store.run(`hub_pilot:${PILOT.sourceRef}`, (tx) => tx.findBySource("hub_pilot", PILOT.sourceRef));
  if (existing) return { outcome: "existing", record: existing };

  // Pinned customer/contact, verified against the Printavo mirror (read-only).
  const selected = await verifySelectedCustomer({
    customerId: PILOT.customerId, companyName: PILOT.customerName, contactId: PILOT.contactId,
    contactName: PILOT.contactName, contactEmail: null, matchType: "exact",
  });
  if (!selected || selected.contactId !== PILOT.contactId) throw new IntakeError("invalid", "The pinned Beercelona contact could not be verified in the Printavo mirror.");

  const reference = `QI-${randomBytes(3).toString("hex").toUpperCase()}`;
  // Existing Hub rules (vendor cost, matrices, markup). Reads only.
  const draft = await buildDraftFromFacts(pilotFacts(reference), selected);

  return store.run(`hub_pilot:${PILOT.sourceRef}`, async (tx) => {
    const again = await tx.findBySource("hub_pilot", PILOT.sourceRef);
    if (again) return { outcome: "existing" as const, record: again };
    const created = await tx.createDraft({
      prompt: `Quote intake pilot ${reference}: Soccer Palooza for Beercelona (Hub-created).`,
      draft,
      createdByEmail: actor,
    });
    const record = await tx.insert({
      reference,
      sourceKind: "hub_pilot",
      sourceRef: PILOT.sourceRef,
      threadRef: null,
      synthetic: false,
      status: "handed_off",
      shortJobName: PILOT.nickname,
      request: PILOT_REQUEST,
      missing: [],
      reorder: null,
      approval: null,
      clarificationPreview: null,
      draftId: created.id,
      draftRevision: created.revision,
      revision: 1,
      submittedBy: actor,
    });
    await tx.addEvent(record.id, { kind: "pilot_created", messageRef: null, actor, detail: { draftId: created.id, note: "Hub-created pilot. No Printavo write, no message." } });
    return { outcome: "created" as const, record };
  });
}
