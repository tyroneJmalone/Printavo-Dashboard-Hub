// Mock-only tests for the development direct unsent-quote path (no DB, no network).
// The database module is replaced so no query can run; storage is in memory.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
const dir = path.join(import.meta.dirname, ".quote-intake-direct-test");
mkdirSync(dir, { recursive: true });
try {
  await build({ entryPoints: ["tests/quoteIntakeDirectQuote.test.ts"], absWorkingDir: import.meta.dirname,
    outfile: `${dir}/test.mjs`, bundle: true,
    alias: { "@workspace/printavo": path.resolve(import.meta.dirname, "../../lib/printavo/src/index.ts") }, platform: "node", format: "esm", packages: "external",
    plugins: [{ name: "no-live-side-effects", setup(build) {
      build.onResolve({ filter: /^(@workspace\/db|\.\.\/middlewares\/requireStaff|\.\.\/lib\/logger|\.\.\/missive\/client|\.\.\/emailAccess\/authorization|\.\/pgDirect)$/ }, args => ({ path: args.path, namespace: "blocked" }));
      build.onLoad({ filter: /.*/, namespace: "blocked" }, () => ({
        contents: `const blocked=()=>{throw new Error("LIVE SIDE EFFECT BLOCKED IN TEST")};
        const table=new Proxy({}, {get:()=>blocked});
        export const db=new Proxy({}, {get:()=>blocked}); export const pool={query:blocked,connect:blocked};
        export const aiQuoteDraftsTable=table, quoteIntakeRequestsTable=table, quoteIntakeEventsTable=table, quoteQueueCommentsTable=table, quoteQueueStateTable=table, pvCustomersTable=table, pvContactsTable=table;
        export const requireAdmin=blocked; export const missiveGet=blocked, missiveAccounts=blocked, canReadThread=blocked; export const logger={info(){},warn(){},error(){}}; export const createPgDirectDeps=blocked;`,
      }));
    }}],
  });
  const result = spawnSync(process.execPath, ["--test", `${dir}/test.mjs`], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
