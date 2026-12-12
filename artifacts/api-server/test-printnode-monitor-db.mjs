// Isolated DB integration run for the PrintNode monitor: concurrent workers,
// restart recovery, atomic persistence, event keys, pacing, batches, cutoff.
// Uses a throwaway schema and mocked PrintNode GETs; never prints or calls Printavo.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const root = import.meta.dirname;
const dbPackage = path.resolve(root, "../../lib/db");
const pg = createRequire(path.join(dbPackage, "package.json"))("pg");
const dir = mkdtempSync(path.join(tmpdir(), "printnode-monitor-db-"));
const schema = `printnode_monitor_test_${randomBytes(6).toString("hex")}`;
const fixture = path.join(root, "tests/printNodeMonitorDbFixture.ts");
try {
  await build({
    entryPoints: { test: "tests/printNodeMonitorDb.integration.test.ts", worker: "tests/printNodeMonitorDbWorker.ts" },
    absWorkingDir: root, outdir: dir, outExtension: { ".js": ".mjs" },
    bundle: true, platform: "node", format: "esm", sourcemap: "inline",
    external: ["*.node", "pg-native"], nodePaths: [path.join(dbPackage, "node_modules")],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    plugins: [{ name: "isolated-printnode-monitor", setup(b) {
      b.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: fixture }));
      b.onResolve({ filter: /(?:printavoGateway|\/pdf|\/statusJobs|\/hubPoBatch|\/engine|\/retryWorker)$/ }, () => {
        throw new Error("PrintNode monitor tests must not import printing or Printavo mutation services");
      });
    } }],
  });
  const result = spawnSync(process.execPath, ["--enable-source-maps", "--test", "--test-concurrency=1", path.join(dir, "test.mjs")], {
    stdio: "inherit",
    env: { ...process.env, PRINTNODE_MONITOR_TEST_SCHEMA: schema, PRINTNODE_MONITOR_WORKER: path.join(dir, "worker.mjs") },
  });
  process.exitCode = result.status ?? 1;
} finally {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  try { await client.connect(); await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  catch (err) { console.error("cleanup failed", err); process.exitCode = 1; }
  finally { await client.end().catch(() => {}); }
  rmSync(dir, { recursive: true, force: true });
}
