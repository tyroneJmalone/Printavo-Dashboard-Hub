// Synthetic-fixture tests for Finance → Chipply Checks on the live QuickBooks company (fake QuickBooks only).
// The database module is replaced so no query can run; provider calls use injected fakes; the
// logger records every call so tests can prove no token or credential value is ever logged.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
const dir = path.join(import.meta.dirname, ".chipply-checks-production-test");
mkdirSync(dir, { recursive: true });
try {
  await build({ entryPoints: ["tests/chipplyChecksProduction.test.ts"], absWorkingDir: import.meta.dirname,
    outfile: `${dir}/test.mjs`, bundle: true, platform: "node", format: "esm", packages: "external",
    plugins: [{ name: "no-live-side-effects", setup(build) {
      build.onResolve({ filter: /^@workspace\/api-zod$/ }, () => ({ path: path.resolve(import.meta.dirname, "../../lib/api-zod/src/index.ts") }));
      build.onResolve({ filter: /^(@workspace\/db|\.\.\/middlewares\/requireStaff|\.\.\/lib\/logger)$/ }, args => ({ path: args.path, namespace: "blocked" }));
      build.onLoad({ filter: /.*/, namespace: "blocked" }, () => ({
        contents: `const blocked=()=>{throw new Error("LIVE SIDE EFFECT BLOCKED IN TEST")};
        export const pool={query:blocked,connect:blocked};
        globalThis.__qbLogs = globalThis.__qbLogs ?? [];
        const rec = level => (...args) => { globalThis.__qbLogs.push({ level, args }); };
        export const logger={info:rec("info"),warn:rec("warn"),error:rec("error")};
        // Synthetic admin gate: tests choose the caller via the x-test-staff header.
        export const requireAdmin=(req,res,next)=>{ const who=req.headers["x-test-staff"];
          if (who==="admin") { req.staff={id:7}; next(); } else res.status(403).json({error:"Admin access required"}); };`,
      }));
    }}],
  });
  const result = spawnSync(process.execPath, ["--test", `${dir}/test.mjs`], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
