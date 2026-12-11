// Real-PostgreSQL correction harness. Creates a throwaway schema with copies
// of the five tables the correction path touches, runs the tests (including
// separate child processes that race or are SIGKILLed), then drops the schema.
// Upstream Printavo/category/status calls are synthetic; no printer code loads.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
if (process.env.REPLIT_DEPLOYMENT === "1") throw Error("Never run this fixture in deployment");
const root = import.meta.dirname;
const dbModules = path.resolve(root, "../../lib/db/node_modules");
const { Pool } = createRequire(path.join(dbModules, "x.js"))("pg");
const admin = new Pool({ connectionString: process.env.DATABASE_URL });
const schema = "followup_db_test_" + randomUUID().replaceAll("-", "");
const tests = "/tmp/autoprint-followup-db-test.mjs";
const childBundle = "/tmp/autoprint-followup-db-child.mjs";
const plugin = { name: "isolated-followup-db", setup(b) {
  b.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: path.join(root, "tests/autoPrintFollowupDbPool.ts") }));
  b.onResolve({ filter: /(?:\/config|printavoGateway|liveDiscovery|chipply\/categoryReview|\/statusJobs|\/workorderDetailQuery)$/ }, args =>
    args.importer.endsWith("/autoPrint/followup.ts") ? { path: path.join(root, "tests/autoPrintFollowupDbUpstream.ts") } : undefined);
  b.onResolve({ filter: /(?:\/pdf|\/printNode|\/engine|\/retryWorker)$/ }, () => { throw Error("Forbidden printer/engine dependency in correction path"); });
} };
const common = { absWorkingDir: root, bundle: true, platform: "node", format: "esm", nodePaths: [dbModules],
  external: ["pg-native"], plugins: [plugin],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } };
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  for (const t of ["app_settings", "pq_print_runs", "pq_print_jobs", "pq_status_jobs", "chipply_category_claims"]) {
    // UUID/now() defaults only; the test asserts no nextval default was copied.
    await admin.query(`CREATE TABLE "${schema}".${t} (LIKE public.${t} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)`);
  }
  await build({ ...common, entryPoints: ["tests/autoPrintFollowupDb.test.ts"], outfile: tests });
  await build({ ...common, entryPoints: ["tests/autoPrintFollowupDbChild.ts"], outfile: childBundle });
  process.exitCode = spawnSync(process.execPath, ["--test", "--test-concurrency=1", tests], { stdio: "inherit",
    env: { ...process.env, FOLLOWUP_DB_SCHEMA: schema, FOLLOWUP_CHILD_BUNDLE: childBundle } }).status ?? 1;
} finally {
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
  rmSync(tests, { force: true }); rmSync(childBundle, { force: true });
}
