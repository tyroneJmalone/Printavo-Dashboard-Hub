/**
 * Startup / scheduling policy for automatic catalog work.
 *
 * Automatic catalog work = the boot catch-up import and the nightly refresh.
 * Both call the vendor APIs, and by default each refresh ends with an AI
 * tagging pass (paid model calls). In production that is the intended
 * behaviour. In development, every API restart (often done just to verify an
 * unrelated fix) would otherwise kick off a catch-up import + paid tagging
 * whenever the dev catalog is more than 26h old — so development requires an
 * explicit opt-in:
 *
 *   CATALOG_DEV_AUTO_REFRESH=on  → development runs the boot catch-up and the
 *                                  nightly refresh (vendor imports only).
 *   CATALOG_DEV_AUTO_TAGGING=on  → those automatic development runs also run
 *                                  the paid AI tagging pass. Has no effect
 *                                  without CATALOG_DEV_AUTO_REFRESH=on.
 *
 * Production (NODE_ENV=production or a Replit deployment) ignores both flags
 * and always schedules imports + tagging. Manual refreshes started from
 * Purchasing are intentional and are NOT governed by this policy.
 *
 * This module has no database or network imports so the policy can be tested
 * with mocked dependencies.
 */

export const CATALOG_DEV_AUTO_REFRESH_FLAG = "CATALOG_DEV_AUTO_REFRESH";
export const CATALOG_DEV_AUTO_TAGGING_FLAG = "CATALOG_DEV_AUTO_TAGGING";

type Env = Record<string, string | undefined>;
export type CatalogVendor = "ss" | "sanmar";

export interface CatalogAutomationPolicy {
  production: boolean;
  /** Boot catch-up + nightly refresh may run. */
  automaticRefresh: boolean;
  /** Automatic refreshes include the paid AI tagging pass. */
  automaticTagging: boolean;
}

const isOn = (v: string | undefined) => v === "on" || v === "true" || v === "1";

export function catalogAutomationPolicy(env: Env = process.env): CatalogAutomationPolicy {
  const production = env.NODE_ENV === "production" || !!env.REPLIT_DEPLOYMENT;
  if (production) return { production, automaticRefresh: true, automaticTagging: true };
  const automaticRefresh = isOn(env[CATALOG_DEV_AUTO_REFRESH_FLAG]);
  return {
    production,
    automaticRefresh,
    automaticTagging: automaticRefresh && isOn(env[CATALOG_DEV_AUTO_TAGGING_FLAG]),
  };
}

export interface CatalogRefreshRequest {
  trigger: "scheduler" | "seed";
  vendors: CatalogVendor[];
  skipTagging: boolean;
}

interface MinimalLogger {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export interface CatalogSchedulerDeps {
  failOrphanedRuns: () => Promise<void>;
  staleVendors: (maxAgeMs: number) => Promise<CatalogVendor[]>;
  runRefresh: (req: CatalogRefreshRequest) => Promise<void>;
  isRefreshActive: () => boolean;
  chicagoHour: () => number;
  /** Schedules the recurring tick; returns nothing (real impl unref's the timer). */
  schedule: (tick: () => void, intervalMs: number) => void;
}

export const CATALOG_TICK_MS = 15 * 60 * 1000;
export const CATALOG_FRESH_MS = 20 * 60 * 60 * 1000;
/** Boot catch-up: a vendor with no success in this long gets refreshed at
 * startup instead of waiting for the nightly window. A dev workspace is
 * usually asleep at 1–6 AM, so the window alone can starve a vendor forever. */
export const CATALOG_BOOT_STALE_MS = 26 * 60 * 60 * 1000;

export interface CatalogSchedulerHandle {
  policy: CatalogAutomationPolicy;
  /** Resolves when the boot step (orphan cleanup + optional catch-up) is done. */
  boot: Promise<void>;
  /** The recurring tick, exposed for tests. Undefined when automation is off. */
  tick?: () => Promise<void>;
}

export function createCatalogScheduler(
  deps: CatalogSchedulerDeps,
  log: MinimalLogger,
  env: Env = process.env,
): CatalogSchedulerHandle {
  const policy = catalogAutomationPolicy(env);
  const skipTagging = !policy.automaticTagging;

  if (!policy.automaticRefresh) {
    log.warn(
      { flag: CATALOG_DEV_AUTO_REFRESH_FLAG },
      "catalog automatic refresh is OFF in development — no boot catch-up, nightly refresh or AI tagging; manual refresh still works",
    );
  } else if (skipTagging) {
    log.warn(
      { flag: CATALOG_DEV_AUTO_TAGGING_FLAG },
      "catalog automatic refresh is ON in development without AI tagging",
    );
  }

  // Orphan cleanup is local bookkeeping only (no vendor/AI calls) — always run
  // it so runs killed by a restart never look forever-running.
  const boot = (async () => {
    try {
      await deps.failOrphanedRuns();
      if (!policy.automaticRefresh) return;
      const vendors = await deps.staleVendors(CATALOG_BOOT_STALE_MS);
      if (vendors.length > 0) {
        log.info({ vendors, skipTagging }, "catalog stale at boot — starting catch-up import");
        await deps.runRefresh({ trigger: "seed", vendors: [...vendors], skipTagging });
      }
    } catch (err) {
      log.warn({ err }, "catalog boot check failed");
    }
  })();

  if (!policy.automaticRefresh) return { policy, boot };

  const tick = async () => {
    try {
      if (deps.isRefreshActive()) return;
      const hour = deps.chicagoHour();
      if (hour < 1 || hour >= 6) return;
      const vendors = await deps.staleVendors(CATALOG_FRESH_MS);
      if (vendors.length === 0) return;
      log.info({ vendors, skipTagging }, "starting nightly catalog refresh");
      await deps.runRefresh({ trigger: "scheduler", vendors: [...vendors], skipTagging });
    } catch (err) {
      log.error({ err }, "catalog scheduler tick failed");
    }
  };
  deps.schedule(() => void tick(), CATALOG_TICK_MS);
  return { policy, boot, tick };
}
