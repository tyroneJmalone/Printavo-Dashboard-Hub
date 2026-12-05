// Legal pages checks (synthetic only; no database, providers or credentials).
// Phase 1: unit/route tests. Phase 2: builds the Hub front end in production mode into a
// temporary folder and proves the admin checklist screen is NOT in the shippable bundle
// while the approved public /terms and /privacy pages ARE.
// Pass --skip-build to run phase 1 only.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
const here = import.meta.dirname;
const dir = path.join(here, ".legal-drafts-test");
mkdirSync(dir, { recursive: true });
let failed = false;
try {
  await build({ entryPoints: ["tests/legalDrafts.test.ts"], absWorkingDir: here, alias: { "@": path.resolve(here, "../hub/src") },
    outfile: `${dir}/test.mjs`, bundle: true, platform: "node", format: "esm", packages: "external",
    define: { "import.meta.dirname": JSON.stringify(path.join(here, "tests")) },
    plugins: [{ name: "no-live-side-effects", setup(b) {
      b.onResolve({ filter: /^(@workspace\/db|\.\.\/middlewares\/requireStaff|\.\.\/lib\/logger)$/ }, a => ({ path: a.path, namespace: "blocked" }));
      b.onLoad({ filter: /.*/, namespace: "blocked" }, () => ({
        contents: `const blocked=()=>{throw new Error("LIVE SIDE EFFECT BLOCKED IN TEST")};
        export const pool={query:blocked,connect:blocked}; export const logger={info(){},warn(){},error(){}};
        export const requireAdmin=(req,res,next)=>{ if (req.headers["x-test-staff"]==="admin") next(); else res.status(403).json({error:"Admin access required"}); };`,
      }));
    }}],
  });
  const r = spawnSync(process.execPath, ["--test", `${dir}/test.mjs`], { stdio: "inherit" });
  if (r.status !== 0) failed = true;

  if (!process.argv.includes("--skip-build")) {
    const out = path.join(dir, "hub-prod");
    const hub = path.resolve(here, "../hub");
    const b = spawnSync("pnpm", ["exec", "vite", "build", "--config", "vite.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"],
      { cwd: hub, stdio: "inherit", env: { ...process.env, NODE_ENV: "production", PORT: "22117", BASE_PATH: "/" } });
    if (b.status !== 0) { console.error("production build failed"); failed = true; }
    else {
      const files = [];
      const walk = d => { for (const f of readdirSync(d)) { const p = path.join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
      walk(out);
      // Admin-only review screen and checklist must never ship.
      const markers = ["legal-drafts", "LegalDraftsPreview", "Legal pages (review)", "Admin review checklist", "Approved · not published",
        "Decision needed", "hosting-region", "provider-retention"];
      const hits = [];
      for (const f of files.filter(f => /\.(js|html|css|map)$/.test(f))) {
        const t = readFileSync(f, "utf8");
        for (const m of markers) if (t.includes(m)) hits.push(`${path.relative(out, f)}: ${m}`);
      }
      // Sanity: the build is real and still contains the ordinary settings screen.
      const all = files.filter(f => f.endsWith(".js")).map(f => readFileSync(f, "utf8")).join("\n");
      if (!all.includes("Updates & Planned Features")) { console.error("sanity check failed: settings screen not found in bundle"); failed = true; }
      // The approved public pages must ship.
      for (const must of ["Mint Hub End-User License Agreement", "Mint Hub Privacy Policy", "it@mintprintworks.com", "does not sell or share"])
        if (!all.includes(must)) { console.error(`public page text missing from bundle: ${must}`); failed = true; }
      if (hits.length) { console.error("DRAFT CONTENT FOUND IN PRODUCTION BUNDLE:\n" + hits.join("\n")); failed = true; }
      else console.log(`production bundle check: ${files.length} files scanned, 0 review-screen markers, public pages present`);
    }
  }
} finally { if (!process.env.KEEP) rmSync(dir, { recursive: true, force: true }); }
process.exitCode = failed ? 1 : 0;
