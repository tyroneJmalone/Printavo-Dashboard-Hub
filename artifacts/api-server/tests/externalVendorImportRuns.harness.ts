// DB-backed check that import runs persist (dev database). Vendor HTTP is
// stubbed, so no vendor, Printavo or carrier calls are made.
import { strict as assert } from "node:assert";
import { test, after } from "node:test";
import { db, pool, externalVendorImportRunsTable as runs, externalVendorOrdersTable as external } from "@workspace/db";
import { inArray, sql } from "drizzle-orm";
import { importExternalVendorOrders, getExternalVendorImportStatus } from "../src/lib/purchasing/externalVendorTracking";

process.env.SS_ACCOUNT_NUMBER = "test"; process.env.SS_API_KEY = "test";
process.env.SANMAR_ACCOUNT_NUMBER = "test"; process.env.SANMAR_USERNAME = "test"; process.env.SANMAR_PASSWORD = "test";
const created: string[] = [];
const original = globalThis.fetch;
after(async () => {
  globalThis.fetch = original;
  if (created.length) await db.delete(runs).where(inArray(runs.id, created));
  await pool.end();
});

test("persists a failed run with per-vendor errors and retry guidance", async () => {
  const before = await db.select({ n: sql<number>`count(*)::int` }).from(external);
  globalThis.fetch = async () => { throw new Error("network down"); };
  const run = await importExternalVendorOrders();
  created.push(run.id);
  assert.equal(run.status, "failed");
  assert.deepEqual(run.vendors.map(v => [v.vendor, v.status, v.dateBasis]), [["ss", "failed", "Order placed"], ["sanmar", "failed", "Status updated"]]);
  assert.ok(run.vendors.every(v => v.errors.length > 0));
  const status = await getExternalVendorImportStatus();
  assert.equal(status.latest?.id, run.id);
  assert.equal(status.running, false);
  assert.equal(status.retryNeeded, true);
  assert.deepEqual(status.retryVendors, ["ss", "sanmar"]);
  const after = await db.select({ n: sql<number>`count(*)::int` }).from(external);
  assert.equal(after[0].n, before[0].n, "no tracking records written");
});

test("partial run keeps S&S successful window and only flags SanMar for retry", async () => {
  globalThis.fetch = async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET", "S&S history must be read-only");
    if (String(url).includes("ssactivewear")) return new Response("[]", { status: 200 });
    throw new Error("SanMar unavailable");
  };
  const run = await importExternalVendorOrders();
  created.push(run.id);
  assert.equal(run.status, "partial");
  const status = await getExternalVendorImportStatus();
  assert.deepEqual(status.retryVendors, ["sanmar"]);
  const ss = status.lastSuccessful.find(l => l.vendor === "ss");
  assert.equal(ss?.since, run.since);
  assert.equal(ss?.through, run.through);
});

test("a run left 'running' by a restart is reported as interrupted, never as a success", async () => {
  const [row] = await db.insert(runs).values({ status: "running", since: new Date(Date.now() - 7 * 86400000), through: new Date(),
    vendors: [{ vendor: "ss", status: "succeeded", dateBasis: "Order placed", since: "2026-01-01T00:00:00.000Z", through: "2026-01-08T00:00:00.000Z", imported: 1, updated: 0, skippedHub: 0, errors: [] },
      { vendor: "sanmar", status: "running", dateBasis: "Status updated", since: "x", through: "x", imported: 0, updated: 0, skippedHub: 0, errors: [] }] }).returning();
  created.push(row.id);
  const status = await getExternalVendorImportStatus();
  assert.equal(status.latest?.status, "interrupted");
  assert.equal(status.running, false);
  assert.equal(status.retryNeeded, true);
  assert.deepEqual(status.retryVendors, ["sanmar"]);
  assert.equal(status.latest?.vendors.find(v => v.vendor === "sanmar")?.status, "interrupted");
  assert.ok(status.latest?.errors.some(e => /interrupted/.test(e)));
});
