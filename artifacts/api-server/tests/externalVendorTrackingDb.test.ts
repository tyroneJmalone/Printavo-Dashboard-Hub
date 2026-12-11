/**
 * Database integration tests for external (non-Hub) vendor history imports.
 *
 * Runs the real import/refresh code against real Postgres transactions,
 * advisory locks and unique indexes, but:
 *  - every connection is pinned to a throwaway schema (dropped afterwards)
 *    holding copies of external_vendor_orders, vendor_orders and pv_orders,
 *    none of which use sequences;
 *  - vendor clients are injected read-only fakes (see externalVendorFakeClients),
 *    so no real orders, carrier tracking calls or Printavo writes can happen.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  TABLES, installFakes, pinDatabaseToSchema, ssOrder, type Scenario,
} from "./externalVendorTrackingDbScenario";

const schema = `evt_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const tag = schema.slice(-6).toUpperCase(); // makes fixture references unique to this run
const ref = (s: string) => `${s}-${tag}`;
const publicUrl = process.env.DATABASE_URL!;
pinDatabaseToSchema(schema);

type Mod = typeof import("../src/lib/purchasing/externalVendorTracking");
type DbMod = typeof import("@workspace/db");
let mod: Mod;
let pool: DbMod["pool"];

type Snapshot = { terminal: boolean; tracking: { trackingNumber: string; carrier: string | null }[]; orderDate: string | null; warehouse: string | null; vendorStatus: string | null; orderNumbers: string[] };
type ExternalRow = { id: string; vendor: string; reference: string; po_number: string; snapshot: Snapshot; checked_at: Date };

before(async () => {
  ({ pool } = await import("@workspace/db"));
  mod = await import("../src/lib/purchasing/externalVendorTracking");
  await pool.query(`CREATE SCHEMA ${schema}`);
  for (const t of TABLES) {
    await pool.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)`);
  }
  const { rows } = await pool.query(`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = $1 AND column_default LIKE 'nextval%'`, [schema]);
  assert.deepEqual(rows, [], "fixture tables must not share live sequences");
  assert.equal((await pool.query("show search_path")).rows[0].search_path, schema);
});

after(async () => {
  if (pool) {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${TABLES.join(", ")}`);
});

async function externalRows(): Promise<ExternalRow[]> {
  return (await pool.query<ExternalRow>("SELECT * FROM external_vendor_orders ORDER BY vendor, reference")).rows;
}
const byRef = async () => new Map((await externalRows()).map(r => [`${r.vendor}:${r.reference}`, r]));

async function addHubOrder(vendor: string, poNumber: string, mode = "live", vendorOrderNumbers: string[] = []) {
  await pool.query(
    `INSERT INTO vendor_orders (po_file_id, vendor, mode, status, po_number, vendor_order_numbers)
     VALUES ($1, $2, $3, 'submitted', $4, $5::jsonb)`,
    [randomUUID(), vendor, mode, poNumber, JSON.stringify(vendorOrderNumbers)]);
}
const hubSnapshot = async () => JSON.stringify((await pool.query("SELECT * FROM vendor_orders ORDER BY id")).rows);

async function seedExternal(vendor: string, reference: string, poNumber: string, snapshot: Partial<Snapshot>, checkedAt = new Date("2026-01-02T03:04:05Z")) {
  const full: Snapshot & { dateBasis: string; deliveryStatus: null } = {
    dateBasis: "Order placed", orderDate: null, vendorStatus: "In Progress", deliveryStatus: null, warehouse: null,
    orderNumbers: [reference], tracking: [], terminal: false, ...snapshot,
  };
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO external_vendor_orders (vendor, reference, po_number, snapshot, checked_at) VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING id`,
    [vendor, reference, poNumber, JSON.stringify(full), checkedAt]);
  return rows[0].id;
}

function runWorker(workerPath: string, scenario: Scenario, startAt: number) {
  return new Promise<{ result: Awaited<ReturnType<Mod["importExternalVendorOrders"]>>; calls: string[] }>((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath], {
      env: { ...process.env, DATABASE_URL: publicUrl, EVT_SCHEMA: schema, EVT_SCENARIO: JSON.stringify(scenario), EVT_START_AT: String(startAt) },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.on("error", reject);
    child.on("exit", code => {
      if (code !== 0) return reject(new Error(`worker exited ${code}: ${out}`));
      try { resolve(JSON.parse(out.trim().split("\n").pop()!)); } catch (e) { reject(e); }
    });
  });
}

test("concurrent imports from separate server processes create exactly one row per vendor order", async () => {
  const workerPath = process.env.EVT_WORKER_PATH;
  assert.ok(workerPath, "runner must provide the bundled worker path");
  await addHubOrder("ss", ref("HUB"));
  const hubBefore = await hubSnapshot();
  const scenario: Scenario = {
    delayMs: 15,
    ss: {
      recent: [ssOrder(ref("S1"), { poNumber: ref("PO-1") }), ssOrder(ref("S2"), { poNumber: ref("PO-2") }), ssOrder(ref("SH"), { poNumber: ref("HUB") })],
      details: {
        [ref("S1")]: [ssOrder(ref("S1"), { poNumber: ref("PO-1") })],
        [ref("S2")]: [ssOrder(ref("S2"), { poNumber: ref("PO-2"), trackingNumber: "1Z-S2", shippingCarrier: "UPS" })],
      },
    },
    sanmar: {
      history: [{ poNumber: ref("SM-1"), orderNumber: "11" }, { poNumber: "NOT AVAILABLE", orderNumber: ref("SO") }],
      orders: {
        [ref("SM-1")]: { statuses: ["In Production"], factoryOrderNumbers: ["F-11"] },
        [ref("SO")]: { statuses: ["Shipped"], factoryOrderNumbers: ["F-22"], packages: [{ orderNumber: "F-22", trackingNumber: "TRK-SO", carrier: "FedEx" }] },
      },
    },
  };
  const workers = 4;
  const startAt = Date.now() + 1500;
  const outputs = await Promise.all(Array.from({ length: workers }, () => runWorker(workerPath, scenario, startAt)));

  for (const { result, calls } of outputs) {
    assert.deepEqual(result.errors, [], "no worker may hit a unique violation or other error");
    assert.equal(result.skippedHub, 1);
    assert.equal(result.imported + result.updated, 4);
    assert.ok(!calls.includes(`ss.getOrders:${ref("SH")}`), "Hub-owned orders are never looked up");
  }
  assert.equal(outputs.reduce((n, o) => n + o.result.imported, 0), 4, "each vendor order is imported by exactly one worker");
  assert.equal(outputs.reduce((n, o) => n + o.result.updated, 0), 4 * (workers - 1));

  const rows = await externalRows();
  assert.deepEqual(rows.map(r => `${r.vendor}:${r.reference}`).sort(),
    [`sanmar:${ref("SM-1")}`, `sanmar:SO:${ref("SO")}`, `ss:${ref("S1")}`, `ss:${ref("S2")}`].sort());
  const so = rows.find(r => r.reference === `SO:${ref("SO")}`)!;
  assert.equal(so.po_number, "NOT AVAILABLE");
  assert.deepEqual(so.snapshot.tracking, [{ trackingNumber: "TRK-SO", carrier: "FedEx" }]);
  assert.equal(await hubSnapshot(), hubBefore, "Hub purchasing records are untouched");
});

test("an overlapping import in the same server is refused and the guard resets afterwards", async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  installFakes({ ss: { recent: [] }, sanmar: { history: [] } });
  const fakes = (globalThis as { __externalVendorFakes: { ss: { getRecentOrders: (since: Date) => Promise<unknown> } } }).__externalVendorFakes;
  const original = fakes.ss.getRecentOrders;
  fakes.ss.getRecentOrders = async (since: Date) => { await gate; return original(since); };

  const first = mod.importExternalVendorOrders();
  await assert.rejects(mod.importExternalVendorOrders(), /already running/);
  release();
  assert.deepEqual((await first).errors, []);
  fakes.ss.getRecentOrders = original;
  assert.deepEqual((await mod.importExternalVendorOrders()).errors, [], "a later import can run once the first finished");
});

test("repeating an import after partial vendor failure fills gaps without duplicating earlier rows", async () => {
  const a = ref("A"), b = ref("B"), c = ref("C"), p = ref("SMP");
  const recent = [ssOrder(a, { poNumber: ref("PA") }), ssOrder(b, { poNumber: ref("PB") }), ssOrder(c, { poNumber: ref("PC") })];
  installFakes({
    ss: { recent, details: {
      [a]: [ssOrder(a, { poNumber: ref("PA"), trackingNumber: "T-A1", shippingCarrier: "UPS" })],
      [b]: "S&S returned 503",
      [c]: [ssOrder(ref("UNRELATED"))],
    } },
    sanmar: { historyError: "SOAP timeout" },
  });
  const first = await mod.importExternalVendorOrders();
  assert.equal(first.imported, 1);
  assert.equal(first.updated, 0);
  assert.equal(first.errors.length, 3);
  assert.match(first.errors.join("\n"), new RegExp(`S&S order ${b}: S&S returned 503`));
  assert.match(first.errors.join("\n"), new RegExp(`S&S order ${c}: Vendor order details were not returned`));
  assert.match(first.errors.join("\n"), /SanMar: SOAP timeout/);
  assert.deepEqual((await externalRows()).map(r => r.reference), [a]);

  const recovered: Scenario = {
    ss: { recent, details: {
      [a]: [ssOrder(a, { poNumber: ref("PA"), trackingNumber: "T-A2", shippingCarrier: "UPS" })],
      [b]: [ssOrder(b, { poNumber: ref("PB") })],
      [c]: [ssOrder(c, { poNumber: ref("PC") })],
    } },
    sanmar: { history: [{ poNumber: p, orderNumber: "9" }, { poNumber: p, orderNumber: "10" }], orders: { [p]: { statuses: ["Open"] } } },
  };
  const calls = installFakes(recovered);
  const second = await mod.importExternalVendorOrders();
  assert.deepEqual(second.errors, []);
  assert.equal(second.imported, 3);
  assert.equal(second.updated, 1);
  assert.equal(calls.filter(c => c.startsWith(`sanmar.getOrderStatus:${p}`)).length, 1, "duplicate SanMar history entries are looked up once");

  const rows = await byRef();
  assert.equal(rows.size, 4);
  assert.deepEqual(rows.get(`ss:${a}`)!.snapshot.tracking.map(t => t.trackingNumber), ["T-A1", "T-A2"], "earlier tracking is kept");

  installFakes(recovered);
  const third = await mod.importExternalVendorOrders();
  assert.deepEqual({ imported: third.imported, updated: third.updated, errors: third.errors }, { imported: 0, updated: 4, errors: [] });
  assert.equal((await externalRows()).length, 4);
});

test("Hub-submitted orders are excluded by exact PO or confirmed vendor order number, per vendor and live mode only", async () => {
  await addHubOrder("ss", `  ${ref("hub-po").toLowerCase()} `);
  await addHubOrder("ss", ref("OTHER"), "live", [ref("SS-VO")]);
  await addHubOrder("ss", ref("TEST-ONLY"), "test");
  await addHubOrder("ss", ref("DRY"), "dry_run");
  await addHubOrder("sanmar", ref("CROSS"));
  await addHubOrder("ss", `315/315-${tag}`);
  await addHubOrder("sanmar", ref("SM-HUB"));
  await addHubOrder("sanmar", ref("SM-OTHER"), "live", ["SM-FO-77"]);
  const hubBefore = await hubSnapshot();

  const imported = { test: ref("O-TEST"), dry: ref("O-DRY"), cross: ref("O-CROSS"), punct: ref("O-PUNCT") };
  const calls = installFakes({
    ss: {
      recent: [
        ssOrder(ref("O-HUB"), { poNumber: ref("HUB-PO") }),
        ssOrder(ref("ss-vo").toLowerCase(), { poNumber: ref("UNRELATED") }),
        ssOrder(imported.test, { poNumber: ref("TEST-ONLY") }),
        ssOrder(imported.dry, { poNumber: ref("DRY") }),
        ssOrder(imported.cross, { poNumber: ref("CROSS") }),
        ssOrder(imported.punct, { poNumber: `315315-${tag}` }),
        ssOrder(ref("O-LATE")),
      ],
      details: {
        [imported.test]: [ssOrder(imported.test, { poNumber: ref("TEST-ONLY") })],
        [imported.dry]: [ssOrder(imported.dry, { poNumber: ref("DRY") })],
        [imported.cross]: [ssOrder(imported.cross, { poNumber: ref("CROSS") })],
        [imported.punct]: [ssOrder(imported.punct, { poNumber: `315315-${tag}` })],
        // The summary had no PO; the detail reveals a Hub PO, caught inside the locked save.
        [ref("O-LATE")]: [ssOrder(ref("O-LATE"), { poNumber: ref("HUB-PO") })],
      },
    },
    sanmar: {
      history: [
        { poNumber: ref("sm-hub").toLowerCase(), orderNumber: "1" },
        { poNumber: "N/A", orderNumber: ref("SO-HUB") },
        { poNumber: ref("SM-EXT"), orderNumber: "3" },
      ],
      orders: {
        [ref("SO-HUB")]: { statuses: ["Shipped"], factoryOrderNumbers: ["sm-fo-77"] },
        [ref("SM-EXT")]: { statuses: ["Open"], factoryOrderNumbers: ["F-3"] },
      },
    },
  });
  const result = await mod.importExternalVendorOrders();
  assert.deepEqual(result.errors, []);
  assert.equal(result.skippedHub, 5);
  assert.equal(result.imported, 5);
  for (const id of [ref("O-HUB"), ref("ss-vo").toLowerCase()]) assert.ok(!calls.includes(`ss.getOrders:${id}`));
  assert.ok(!calls.some(c => c.includes(ref("sm-hub").toLowerCase())), "Hub SanMar POs are never looked up");

  const rows = await byRef();
  assert.deepEqual([...rows.keys()].sort(), [
    `sanmar:${ref("SM-EXT")}`, `ss:${imported.cross}`, `ss:${imported.dry}`, `ss:${imported.punct}`, `ss:${imported.test}`,
  ].sort());
  assert.equal(await hubSnapshot(), hubBefore, "exclusion never edits Hub purchasing records");

  // A Hub submission identified later hides the existing external row without deleting it.
  await addHubOrder("ss", ref("NEW-HUB"), "live", [imported.cross.toLowerCase()]);
  const listed = await mod.listExternalVendorOrders();
  assert.deepEqual(listed.map(r => r.reference).sort(), [ref("SM-EXT"), imported.dry, imported.punct, imported.test].sort());
  assert.ok((await byRef()).has(`ss:${imported.cross}`));
});

test("terminal orders are skipped by routine imports while active orders refresh and keep earlier tracking", async () => {
  const oldCheck = new Date("2026-01-02T03:04:05Z");
  await seedExternal("ss", ref("T-SS"), ref("P1"), { terminal: true, vendorStatus: "Complete", tracking: [{ trackingNumber: "X1", carrier: "UPS" }] });
  await seedExternal("sanmar", ref("T-SM"), ref("T-SM"), { terminal: true, vendorStatus: "Complete" });
  await seedExternal("ss", ref("ACT"), ref("P2"), { tracking: [{ trackingNumber: "Y1", carrier: "UPS" }] });
  const before = await byRef();

  const scenario: Scenario = {
    ss: {
      recent: [ssOrder(ref("T-SS"), { poNumber: ref("P1") }), ssOrder(ref("ACT"), { poNumber: ref("P2") })],
      details: {
        [ref("T-SS")]: "terminal S&S orders must not be fetched",
        [ref("ACT")]: [ssOrder(ref("ACT"), { poNumber: ref("P2"), orderStatus: "Shipped", deliveryStatus: "Shipped - Delivered", trackingNumber: "Y2", shippingCarrier: "UPS" })],
      },
    },
    sanmar: { history: [{ poNumber: ref("T-SM"), orderNumber: "5" }], orders: { [ref("T-SM")]: "terminal SanMar orders must not be fetched" } },
  };
  let calls = installFakes(scenario);
  const first = await mod.importExternalVendorOrders();
  assert.deepEqual(first.errors, []);
  assert.deepEqual({ imported: first.imported, updated: first.updated }, { imported: 0, updated: 3 });
  assert.deepEqual(calls.filter(c => !c.includes("getRecent")), [`ss.getOrders:${ref("ACT")}`]);

  const after1 = await byRef();
  for (const k of [`ss:${ref("T-SS")}`, `sanmar:${ref("T-SM")}`]) {
    assert.deepEqual(after1.get(k)!.snapshot, before.get(k)!.snapshot);
    assert.equal(after1.get(k)!.checked_at.getTime(), oldCheck.getTime(), "terminal rows are not rewritten");
  }
  const active = after1.get(`ss:${ref("ACT")}`)!;
  assert.deepEqual(active.snapshot.tracking.map(t => t.trackingNumber), ["Y1", "Y2"]);
  assert.equal(active.snapshot.terminal, true, "delivered S&S order becomes terminal");
  assert.ok(active.checked_at.getTime() > oldCheck.getTime());

  calls = installFakes({ ...scenario, ss: { ...scenario.ss, details: { ...scenario.ss!.details, [ref("ACT")]: "now terminal; must not be fetched" } } });
  const second = await mod.importExternalVendorOrders();
  assert.deepEqual(second.errors, []);
  assert.deepEqual(calls.filter(c => !c.includes("getRecent")), []);
});

test("explicit refresh retains shipment data the vendor stops reporting and leaves rows intact on failure", async () => {
  const ssId = await seedExternal("ss", ref("R1"), ref("PR"), {
    orderDate: "2026-12-01T09:00:00", warehouse: "NV", tracking: [{ trackingNumber: "K1", carrier: "FedEx" }],
  });
  const soId = await seedExternal("sanmar", `SO:${ref("777")}`, "NOT AVAILABLE", { tracking: [{ trackingNumber: "S1", carrier: "UPS" }] });
  const hubBefore = await hubSnapshot();

  let calls = installFakes({
    ss: { details: { [ref("R1")]: [ssOrder(ref("R1"), { poNumber: ref("PR"), orderDate: null, warehouse: null, orderStatus: "Shipped" })] } },
    sanmar: { orders: { [ref("777")]: { statuses: ["Shipped"], factoryOrderNumbers: ["F-777"], packages: [{ orderNumber: "F-777", trackingNumber: "S2", carrier: "UPS" }] } } },
  });
  const refreshed = await mod.refreshExternalVendorOrder(ssId);
  assert.ok(refreshed);
  assert.equal(refreshed.vendorStatus, "Shipped");
  assert.equal(refreshed.orderDate, "2026-12-01T09:00:00");
  assert.equal(refreshed.warehouse, "NV");
  assert.deepEqual(refreshed.tracking, [{ trackingNumber: "K1", carrier: "FedEx" }]);

  const so = await mod.refreshExternalVendorOrder(soId);
  assert.deepEqual(so!.tracking.map(t => t.trackingNumber), ["S1", "S2"]);
  assert.ok(calls.includes(`sanmar.getOrderStatus:${ref("777")}:2`), "sales-order rows are looked up by sales order, not PO");

  const beforeFailure = await byRef();
  calls = installFakes({
    ss: { details: { [ref("R1")]: [ssOrder(ref("SOMEONE-ELSE"))] } },
    sanmar: { orders: { [ref("777")]: { missing: true } } },
  });
  await assert.rejects(mod.refreshExternalVendorOrder(ssId), /previous tracking retained/);
  await assert.rejects(mod.refreshExternalVendorOrder(soId), /no longer reports/);
  assert.deepEqual(await byRef(), beforeFailure, "failed refreshes change nothing");
  assert.equal(await mod.refreshExternalVendorOrder(randomUUID()), null);
  assert.equal(await hubSnapshot(), hubBefore);
});

test("fixtures never reached the live public tables", async () => {
  // Explicitly schema-qualified: the only place this file reads live tables.
  const leaked = await pool.query(
    `SELECT (SELECT count(*) FROM public.external_vendor_orders WHERE reference LIKE $1 OR po_number LIKE $1)::int AS ext,
            (SELECT count(*) FROM public.vendor_orders WHERE po_number LIKE $1)::int AS hub`, [`%${tag}%`]);
  assert.deepEqual(leaked.rows[0], { ext: 0, hub: 0 });
});
