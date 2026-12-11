// Database integration tests for external vendor history imports. Uses a
// throwaway schema and injected fake vendor clients (never the real ones).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const outdir = "/tmp/external-vendor-tracking-db-test";
const fakeClients = path.join(import.meta.dirname, "tests/externalVendorFakeClients.ts");

/** Swap vendorSubmit for read-only fakes wherever external tracking imports it. */
const fakeVendorClients = {
  name: "fake-vendor-clients",
  setup(b) {
    b.onResolve({ filter: /^\.\/vendorSubmit$/ }, args =>
      /externalVendorTracking\.ts$/.test(args.importer) ? { path: fakeClients } : undefined);
    b.onLoad({ filter: /vendorSubmit\.ts$/ }, () => {
      throw new Error("Real vendor clients must not be bundled into the external tracking DB test");
    });
  },
};

rmSync(outdir, { recursive: true, force: true });
try {
  await build({
    entryPoints: {
      "external-vendor-tracking-db.test": "tests/externalVendorTrackingDb.test.ts",
      "external-vendor-tracking-db.worker": "tests/externalVendorTrackingDbWorker.ts",
    },
    absWorkingDir: import.meta.dirname,
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    sourcemap: "inline",
    external: ["*.node", "pg-native", "lightningcss", "sharp"],
    plugins: [fakeVendorClients],
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';
globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);`,
    },
  });
  const result = spawnSync(
    process.execPath,
    ["--enable-source-maps", "--test", `${outdir}/external-vendor-tracking-db.test.mjs`],
    { stdio: "inherit", env: { ...process.env, EVT_WORKER_PATH: `${outdir}/external-vendor-tracking-db.worker.mjs` } },
  );
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(outdir, { recursive: true, force: true });
}
