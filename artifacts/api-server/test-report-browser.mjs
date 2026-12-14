// Fake-only tests for the development-only Browserbase report-browser pilot.
// The database module is replaced so no query can run; provider calls use injected fakes.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
const dir = path.join(import.meta.dirname, ".report-browser-test");
mkdirSync(dir, { recursive: true });
try {
  await build({ entryPoints: ["tests/reportBrowser.test.ts", "tests/chipplyReportPilot.test.ts", "tests/chipplyReportLive.test.ts", "tests/chipplyAutoFetch.test.ts"], absWorkingDir: import.meta.dirname,
    outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external",
    plugins: [{ name: "no-live-side-effects", setup(build) {
      build.onResolve({ filter: /^(@workspace\/db|\.\.\/middlewares\/requireStaff|\.\.\/lib\/logger)$/ }, args => ({ path: args.path, namespace: "blocked" }));
      build.onLoad({ filter: /.*/, namespace: "blocked" }, () => ({
        contents: `const blocked=()=>{throw new Error("LIVE SIDE EFFECT BLOCKED IN TEST")};
        export const pool={query:blocked,connect:blocked}; export const requireAdmin=blocked;
        export const logger={info(){},warn(){},error(){}};`,
      }));
    }}],
  });
  const result = spawnSync(process.execPath, ["--test", `${dir}/reportBrowser.test.mjs`, `${dir}/chipplyReportPilot.test.mjs`, `${dir}/chipplyReportLive.test.mjs`, `${dir}/chipplyAutoFetch.test.mjs`], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
