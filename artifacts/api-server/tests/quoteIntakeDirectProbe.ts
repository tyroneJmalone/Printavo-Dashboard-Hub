/**
 * No-write integration probe for the direct unsent-quote path (development).
 *
 * Runs the real wiring (database reads, Printavo mirror lookup, vendor
 * pricing reads) up to the first write, then stops:
 * - every Hub write inside the intake store is refused and rolled back;
 * - the Printavo writer is replaced by one that refuses;
 * - no tokens, scopes or settings are changed; no token values are read.
 * Prints booleans, counts and blocker text only.
 */
import { aiConsumersTable, db, pvCustomersTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { findContextTool } from "../src/lib/contextCore/tools";
import { isQuoteIntakeEnabled } from "../src/lib/quoteIntake";
import { CREATE_SCOPE, PREVIEW_SCOPE, createUnsentQuote, directGateBlockers, previewDirectQuote, type DirectDeps } from "../src/lib/quoteIntake/directQuote";
import { createPgDirectDeps } from "../src/lib/quoteIntake/pgDirect";
import { PILOT } from "../src/lib/quoteIntake/printavoHandoff";
import type { IntakeStore, IntakeTx } from "../src/lib/quoteIntake/types";

class ProbeStop extends Error {}
const out: Array<[string, unknown]> = [];
const log = (k: string, v: unknown) => { out.push([k, v]); console.log(`${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`); };

function readOnlyStore(real: IntakeStore, writes: string[]): IntakeStore {
  const stop = (what: string) => { writes.push(what); throw new ProbeStop(`probe stopped before ${what}`); };
  return {
    ...real,
    run: (key, fn) => real.run(key, (tx) => fn({
      ...tx,
      insert: () => stop("intake insert"), update: () => stop("intake update"), addEvent: () => stop("event insert"),
      createDraft: () => stop("draft insert"), updateDraftIfRevision: () => stop("draft update"),
    } as IntakeTx)),
  };
}

async function main() {
  log("environment.developmentHub", isQuoteIntakeEnabled());
  for (const name of [PREVIEW_SCOPE, CREATE_SCOPE]) {
    const t = findContextTool(name);
    log(`tool.${name}`, t ? { registered: true, explicitScope: t.requiresExplicitScope, tiers: t.allowedTiers } : { registered: false });
  }
  const base = createPgDirectDeps();
  log("create.gateBlockers", directGateBlockers(base));
  log("printavo.credentialsConfigured", Boolean(process.env.PRINTAVO_API_TOKEN && process.env.PRINTAVO_API_EMAIL));

  const consumers = await db.select({ name: aiConsumersTable.name, scopes: aiConsumersTable.scopes, active: aiConsumersTable.active, revokedAt: aiConsumersTable.revokedAt, createdBy: aiConsumersTable.createdByEmail }).from(aiConsumersTable);
  log("consumers.withPreviewScope", consumers.filter((c) => c.scopes.includes(PREVIEW_SCOPE)).map((c) => c.name));
  log("consumers.withCreateScope", consumers.filter((c) => c.scopes.includes(CREATE_SCOPE)).map((c) => c.name));
  log("consumers.tyrone", consumers.filter((c) => /tyrone/i.test(c.name)).map((c) => ({ active: c.active && !c.revokedAt, scopes: c.scopes, createdBy: c.createdBy })));
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(pvCustomersTable);
  log("mirror.customers", n);

  const writes: string[] = [];
  let writerCalls = 0;
  const deps: DirectDeps = {
    ...base,
    store: readOnlyStore(base.store, writes),
    writer: { mode: "live", async createQuote() { writerCalls++; throw new ProbeStop("probe writer refuses"); } },
  };
  const caller = { consumerId: "probe-no-token", name: "probe", tier: "internal" as const, scopes: [PREVIEW_SCOPE, CREATE_SCOPE] };
  const due = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
  try {
    await previewDirectQuote(deps, caller, {
      requestRef: "probe-no-write-0001",
      customer: { printavoCustomerId: PILOT.customerId, name: PILOT.customerName },
      contact: { printavoContactId: PILOT.contactId, name: PILOT.contactName },
      nickname: "Probe no write", customerDueDate: due,
      garments: [{ brand: "Sport-Tek", style: "ST350", color: "Maroon", sizes: [{ size: "M", quantity: 12 }] }],
      decorations: [{ location: "Front", method: "Screen print", colorCount: 1 }],
      instruction: "Integration probe; writes nothing.",
    });
    log("preview.result", "UNEXPECTED: completed without reaching the write stop");
  } catch (err) {
    log("preview.stoppedAt", err instanceof ProbeStop ? err.message : `failed before any write: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await createUnsentQuote(deps, caller, { requestRef: "probe-no-write-0001", previewDigest: "0".repeat(64), previewTotal: "0.00", instruction: "probe" });
    log("create.result", "UNEXPECTED");
  } catch (err) {
    log("create.refused", err instanceof Error ? err.message : String(err));
  }
  log("writes.attempted", writes);
  log("printavo.writerCalls", writerCalls);
  if (writerCalls !== 0) process.exitCode = 1;
}

main().then(() => process.exit(process.exitCode ?? 0), (err) => { console.error(err); process.exit(1); });
