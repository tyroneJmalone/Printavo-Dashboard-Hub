// Tests for automatic Chipply store creation from close emails.
// The database module is replaced so no query can run; Missive calls use injected fakes.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
const dir = path.join(import.meta.dirname, ".chipply-store-fetch-test");
mkdirSync(dir, { recursive: true });
try {
  await build({ entryPoints: ["tests/chipplyStoreCloseEmailFetch.test.ts"], absWorkingDir: import.meta.dirname,
    outfile: `${dir}/test.mjs`, bundle: true, platform: "node", format: "esm", packages: "external",
    plugins: [{ name: "no-live-side-effects", setup(build) {
      build.onResolve({ filter: /^(@workspace\/db|\.\.\/missive\/client)$/ }, args => ({ path: args.path, namespace: "blocked" }));
      build.onLoad({ filter: /.*/, namespace: "blocked" }, () => ({
        contents: `const blocked=()=>{throw new Error("LIVE SIDE EFFECT BLOCKED IN TEST")};
        export const pool={query:blocked,connect:blocked}; export const missiveGet=blocked;`,
      }));
    }}],
  });
  const result = spawnSync(process.execPath, ["--test", `${dir}/test.mjs`], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
