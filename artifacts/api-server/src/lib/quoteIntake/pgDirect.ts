import { randomBytes } from "node:crypto";
import { aiConsumersTable, db } from "@workspace/db";
import { eq } from "drizzle-orm";
import { buildDraftFromFacts, verifySelectedCustomer } from "../quoteDrafts/service";
import { directEvidence, type DirectDeps } from "./directQuote";
import { isQuoteIntakeEnabled } from "./index";
import { createPgHandoffDeps, createPrintavoLiveWriter, createPrintavoPilotReader } from "./pgHandoff";
import { createPgIntakeStore } from "./pgStore";

/** Production wiring for the direct path. Reads ai_consumers metadata only, never token values. */
export function createPgDirectDeps(): DirectDeps {
  return {
    enabled: () => isQuoteIntakeEnabled(),
    env: () => process.env,
    evidence: directEvidence,
    now: () => new Date(),
    store: createPgIntakeStore(),
    async consumerTrust(consumerId) {
      const [c] = await db.select({
        createdByEmail: aiConsumersTable.createdByEmail, active: aiConsumersTable.active,
        revokedAt: aiConsumersTable.revokedAt, scopes: aiConsumersTable.scopes,
      }).from(aiConsumersTable).where(eq(aiConsumersTable.id, consumerId)).limit(1);
      return c ? { createdByEmail: c.createdByEmail, active: c.active, revoked: Boolean(c.revokedAt), scopes: c.scopes } : null;
    },
    verifyCustomer: (selected) => verifySelectedCustomer(selected),
    buildDraft: (facts, selected) => buildDraftFromFacts(facts, selected),
    handoff: createPgHandoffDeps(),
    writer: createPrintavoLiveWriter(),
    reader: createPrintavoPilotReader(),
    newReference: () => `QI-${randomBytes(3).toString("hex").toUpperCase()}`,
  };
}
