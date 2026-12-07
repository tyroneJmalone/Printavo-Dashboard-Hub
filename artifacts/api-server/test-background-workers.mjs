// Tests for the development-only background-worker isolation switch.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
const dir = path.join(import.meta.dirname, ".background-workers-test");
mkdirSync(dir, { recursive: true });
try {
  await build({ entryPoints: ["tests/backgroundWorkers.test.ts"], absWorkingDir: import.meta.dirname,
    outfile: path.join(import.meta.dirname, "tests", ".backgroundWorkers.bundle.mjs"), bundle: true,
    platform: "node", format: "esm", packages: "external" });
  const result = spawnSync(process.execPath, ["--test", "tests/.backgroundWorkers.bundle.mjs"], { stdio: "inherit", cwd: import.meta.dirname });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(import.meta.dirname, "tests", ".backgroundWorkers.bundle.mjs"), { force: true });
}
