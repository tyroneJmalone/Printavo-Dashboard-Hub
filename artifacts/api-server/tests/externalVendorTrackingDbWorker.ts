/**
 * One simulated server instance for the concurrent-import test. Each worker is
 * a separate process with its own connection pool and its own in-memory
 * "import already running" flag, so only the database advisory lock and the
 * unique (vendor, reference) index stand between them and duplicate rows.
 */
import { installFakes, pinDatabaseToSchema, type Scenario } from "./externalVendorTrackingDbScenario";

pinDatabaseToSchema(process.env.EVT_SCHEMA!);
const scenario = JSON.parse(process.env.EVT_SCENARIO!) as Scenario;
const calls = installFakes(scenario);
const { importExternalVendorOrders } = await import("../src/lib/purchasing/externalVendorTracking");
const { pool } = await import("@workspace/db");

await pool.query("select 1"); // connect before the barrier so start-up skew is minimal
const startAt = Number(process.env.EVT_START_AT);
await new Promise(r => setTimeout(r, Math.max(0, startAt - Date.now())));
try {
  const result = await importExternalVendorOrders();
  process.stdout.write(JSON.stringify({ result, calls }) + "\n");
} finally {
  await pool.end();
}
