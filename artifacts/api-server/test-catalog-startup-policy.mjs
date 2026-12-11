// Tests for the development-only catalog startup policy (mocked, no external requests).
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
const dir = path.join(import.meta.dirname, ".catalog-startup-policy-test");
mkdirSync(dir, { recursive: true });
try {
  await build({ entryPoints: ["tests/catalogStartupPolicy.test.ts"], absWorkingDir: import.meta.dirname,
    outfile: path.join(import.meta.dirname, "tests", ".catalogStartupPolicy.bundle.mjs"), bundle: true,
    platform: "node", format: "esm", packages: "external" });
  const result = spawnSync(process.execPath, ["--test", "tests/.catalogStartupPolicy.bundle.mjs"], { stdio: "inherit", cwd: import.meta.dirname });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(import.meta.dirname, "tests", ".catalogStartupPolicy.bundle.mjs"), { force: true });
}
