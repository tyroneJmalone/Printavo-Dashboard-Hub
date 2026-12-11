import type { Logger } from "pino";
import { db, catalogRefreshRunsTable } from "@workspace/db";
import { desc, eq, and } from "drizzle-orm";
import { runCatalogRefresh, isRefreshActive, failOrphanedCatalogRuns } from "./refresh";
import { createCatalogScheduler, type CatalogVendor } from "./automationPolicy";

/**
 * Nightly catalog refresh scheduler (same shape as the auto-print scheduler:
 * idempotent start, unref'd interval, guarded async tick). Runs the full
 * vendor import + tagging once per night inside a 1–6 AM Chicago window,
 * gated on "no successful vendor run in the last 20h" so a manual daytime
 * refresh naturally skips that night's run.
 *
 * Development requires explicit opt-in for automatic catalog work and paid
 * AI tagging — see ./automationPolicy.ts. Production always runs.
 */

const VENDORS: CatalogVendor[] = ["ss", "sanmar"];

let started = false;

function chicagoHour(): number {
  return Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }).format(new Date()),
  );
}

/** Per-vendor last successful run. One vendor's success must never mask the
 * other vendor's failed/missing import. */
async function staleVendors(maxAgeMs: number): Promise<CatalogVendor[]> {
  const stale: CatalogVendor[] = [];
  for (const vendor of VENDORS) {
    const [row] = await db
      .select({ finishedAt: catalogRefreshRunsTable.finishedAt })
      .from(catalogRefreshRunsTable)
      .where(and(eq(catalogRefreshRunsTable.status, "completed"), eq(catalogRefreshRunsTable.vendor, vendor)))
      .orderBy(desc(catalogRefreshRunsTable.finishedAt))
      .limit(1);
    const last = row?.finishedAt ?? null;
    if (!last || Date.now() - last.getTime() > maxAgeMs) stale.push(vendor);
  }
  return stale;
}

export function startCatalogScheduler(log: Logger): void {
  if (started) return;
  started = true;
  createCatalogScheduler(
    {
      failOrphanedRuns: failOrphanedCatalogRuns,
      staleVendors,
      runRefresh: (req) => runCatalogRefresh(req, log),
      isRefreshActive,
      chicagoHour,
      schedule: (tick, ms) => {
        setInterval(tick, ms).unref();
      },
    },
    log,
  );
}
