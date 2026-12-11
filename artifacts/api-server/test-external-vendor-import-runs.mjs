// Dev-DB harness for persisted external import runs. Vendor HTTP is stubbed.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
if (process.env.REPLIT_DEPLOYMENT === "1") throw new Error("Development only");
const outfile = "/tmp/external-vendor-import-runs.test.mjs";
try {
  await build({entryPoints:[`${import.meta.dirname}/tests/externalVendorImportRuns.harness.ts`],outfile,bundle:true,platform:"node",format:"esm",
    external:["sharp","pg-native"],
    banner:{js:"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"}});
  process.exitCode = spawnSync(process.execPath,["--test",outfile],{stdio:"inherit",env:{...process.env,NODE_ENV:"production"}}).status ?? 1;
} finally { rmSync(outfile,{force:true}); }
