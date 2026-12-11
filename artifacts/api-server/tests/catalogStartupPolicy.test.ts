import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  catalogAutomationPolicy,
  createCatalogScheduler,
  CATALOG_DEV_AUTO_REFRESH_FLAG as REFRESH,
  CATALOG_DEV_AUTO_TAGGING_FLAG as TAGGING,
  CATALOG_BOOT_STALE_MS,
  CATALOG_TICK_MS,
  type CatalogRefreshRequest,
  type CatalogVendor,
} from "../src/lib/catalog/automationPolicy";

const silent = { info() {}, warn() {}, error() {} };

/** Fully mocked dependencies — no database, vendor or AI calls. */
function harness(opts: { stale?: CatalogVendor[]; hour?: number; active?: boolean } = {}) {
  const calls = {
    orphans: 0,
    staleChecks: [] as number[],
    refreshes: [] as CatalogRefreshRequest[],
    scheduled: [] as number[],
  };
  const deps = {
    failOrphanedRuns: async () => { calls.orphans++; },
    staleVendors: async (ms: number) => { calls.staleChecks.push(ms); return opts.stale ?? ["ss", "sanmar"]; },
    runRefresh: async (req: CatalogRefreshRequest) => { calls.refreshes.push(req); },
    isRefreshActive: () => opts.active ?? false,
    chicagoHour: () => opts.hour ?? 3,
    schedule: (_tick: () => void, ms: number) => { calls.scheduled.push(ms); },
  };
  return { deps, calls };
}

test("policy: development defaults to no automatic catalog work or tagging", () => {
  assert.deepEqual(catalogAutomationPolicy({ NODE_ENV: "development" }), {
    production: false, automaticRefresh: false, automaticTagging: false,
  });
  assert.equal(catalogAutomationPolicy({}).automaticRefresh, false);
});

test("policy: tagging flag alone does not enable anything in development", () => {
  const p = catalogAutomationPolicy({ NODE_ENV: "development", [TAGGING]: "on" });
  assert.equal(p.automaticRefresh, false);
  assert.equal(p.automaticTagging, false);
});

test("policy: production always schedules imports and tagging, ignoring dev flags", () => {
  for (const env of [
    { NODE_ENV: "production" },
    { REPLIT_DEPLOYMENT: "1" },
    { NODE_ENV: "production", [REFRESH]: "off", [TAGGING]: "off" },
  ]) {
    const p = catalogAutomationPolicy(env);
    assert.equal(p.production, true);
    assert.equal(p.automaticRefresh, true);
    assert.equal(p.automaticTagging, true);
  }
});

test("dev restart without opt-in: orphan cleanup only, no stale check, refresh or timer", async () => {
  const { deps, calls } = harness();
  const h = createCatalogScheduler(deps, silent, { NODE_ENV: "development" });
  await h.boot;
  assert.equal(calls.orphans, 1);
  assert.deepEqual(calls.staleChecks, []);
  assert.deepEqual(calls.refreshes, []);
  assert.deepEqual(calls.scheduled, []);
  assert.equal(h.tick, undefined);
});

test("dev with refresh opt-in only: catch-up and nightly runs skip paid tagging", async () => {
  const { deps, calls } = harness({ stale: ["sanmar"] });
  const h = createCatalogScheduler(deps, silent, { NODE_ENV: "development", [REFRESH]: "on" });
  await h.boot;
  assert.deepEqual(calls.staleChecks, [CATALOG_BOOT_STALE_MS]);
  assert.deepEqual(calls.refreshes, [{ trigger: "seed", vendors: ["sanmar"], skipTagging: true }]);
  assert.deepEqual(calls.scheduled, [CATALOG_TICK_MS]);
  await h.tick!();
  assert.deepEqual(calls.refreshes[1], { trigger: "scheduler", vendors: ["sanmar"], skipTagging: true });
});

test("dev with both opt-ins: automatic runs include tagging", async () => {
  const { deps, calls } = harness();
  const h = createCatalogScheduler(deps, silent, { NODE_ENV: "development", [REFRESH]: "on", [TAGGING]: "on" });
  await h.boot;
  assert.equal(calls.refreshes[0].skipTagging, false);
});

test("production: boot catch-up and nightly refresh run with tagging", async () => {
  const { deps, calls } = harness();
  const h = createCatalogScheduler(deps, silent, { NODE_ENV: "production", REPLIT_DEPLOYMENT: "1" });
  await h.boot;
  assert.equal(calls.orphans, 1);
  assert.deepEqual(calls.refreshes, [{ trigger: "seed", vendors: ["ss", "sanmar"], skipTagging: false }]);
  assert.deepEqual(calls.scheduled, [CATALOG_TICK_MS]);
  await h.tick!();
  assert.deepEqual(calls.refreshes[1], { trigger: "scheduler", vendors: ["ss", "sanmar"], skipTagging: false });
});

test("production: fresh catalog at boot starts nothing; tick respects window and active refresh", async () => {
  const fresh = harness({ stale: [] });
  await createCatalogScheduler(fresh.deps, silent, { NODE_ENV: "production" }).boot;
  assert.deepEqual(fresh.calls.refreshes, []);

  const daytime = harness({ hour: 12 });
  const h1 = createCatalogScheduler(daytime.deps, silent, { NODE_ENV: "production" });
  await h1.boot;
  daytime.calls.refreshes.length = 0;
  await h1.tick!();
  assert.deepEqual(daytime.calls.refreshes, []);

  const busy = harness({ active: true });
  const h2 = createCatalogScheduler(busy.deps, silent, { NODE_ENV: "production" });
  await h2.boot;
  busy.calls.refreshes.length = 0;
  await h2.tick!();
  assert.deepEqual(busy.calls.refreshes, []);
});

test("boot failures are contained", async () => {
  const { deps, calls } = harness();
  deps.failOrphanedRuns = async () => { throw new Error("db down"); };
  await createCatalogScheduler(deps, silent, { NODE_ENV: "production" }).boot;
  assert.deepEqual(calls.refreshes, []);
});

test("manual refresh route stays outside the startup policy (tagging not skipped)", () => {
  const src = readFileSync(path.join(import.meta.dirname, "..", "src", "routes", "purchasing.ts"), "utf8");
  assert.match(src, /runCatalogRefresh\(\{ trigger: "manual" \}/);
  assert.doesNotMatch(src, /catalogAutomationPolicy/);
});

test("scheduler wires the real scheduler through the policy", () => {
  const src = readFileSync(path.join(import.meta.dirname, "..", "src", "lib", "catalog", "scheduler.ts"), "utf8");
  assert.match(src, /createCatalogScheduler\(/);
  assert.doesNotMatch(src, /runCatalogRefresh\(\{ trigger: "(seed|scheduler)"/);
});
