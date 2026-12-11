// Real importer + Drizzle SQL, isolated PostgreSQL temp tables; no vendor/AI calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";

const require = createRequire(new URL("../../lib/db/package.json", import.meta.url));
const { Client } = require("pg");
const bundle = await build({
  stdin: {
    contents: `export { upsertProduct } from "./src/lib/catalog/importers";
      export { useClient } from "@workspace/db";`,
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{
    name: "isolated-catalog-fixture",
    setup(b) {
      b.onLoad({ filter: /\/catalog\/importers\.ts$/ }, async args => ({
        // Expose the private entry point only in this test bundle.
        contents: await readFile(args.path, "utf8") + "\nexport { upsertProduct };",
        loader: "ts",
      }));
      b.onResolve({ filter: /^@workspace\/db$/ }, () => ({
        path: "fixture-db", namespace: "fixture",
      }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: `import { drizzle } from "drizzle-orm/node-postgres";
          export * from "../../lib/db/src/schema/catalog";
          export let db;
          export function useClient(client) { db = drizzle(client); }`,
        resolveDir: import.meta.dirname,
        loader: "js",
      }));
    },
  }],
});
globalThis.require = require;
const { upsertProduct, useClient } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("catalog evidence UPSERT accepts nullable swatches and preserves evidence policy", async t => {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL required for temporary-table fixtures");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // upsertProduct commits its own transaction, so fixtures live in
    // session-scoped temp tables (dropped when this connection ends) rather
    // than inside an outer rolled-back transaction. Only pg_temp is on the
    // search path, so no public catalog row can be read or written.
    await client.query("SET search_path TO pg_temp");
    for (const table of ["catalog_products", "catalog_colors", "catalog_color_evidence"]) {
      await client.query(`CREATE TEMP TABLE ${table}
        (LIKE public.${table} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)`);
      // Copied serial defaults must never advance a public sequence.
      await client.query(`CREATE TEMP SEQUENCE ${table}_fixture_seq`);
      await client.query(`ALTER TABLE ${table} ALTER COLUMN id
        SET DEFAULT nextval('pg_temp.${table}_fixture_seq')`);
    }
    useClient(client);
    // Any accidental network request from importer code must fail.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("External requests forbidden in catalog fixtures"); };
    try {
      const url = "https://fixture.invalid/swatch-a.jpg";
      const measured = {
        source_swatch_hash: "fixture-hash", rgb_r: 10, rgb_g: 20, rgb_b: 30,
        lab_l: 40, lab_a: 5, lab_b: -6, measurement_method: "fixture",
        color_profile: "sRGB", illuminant: "D65", confidence: "high",
        quality: "good", reason: "fixture reason", algorithm_version: "fixture-v1",
        attempts: 3, priority: 10,
        retry_at: new Date("2026-01-01T00:00:00Z"),
        measured_at: new Date("2026-01-01T00:00:00Z"),
      };
      const product = (swatch, colorName = "Navy / White") => ({
        vendor: "ss", styleName: "FIXTURE", styleId: "fixture", brand: "Fixture",
        title: "Fixture", description: null, category: null, styleImage: null,
        priceMin: null, priceMax: null, sizes: ["M"],
        colors: [{ colorName, swatchImage: swatch, productImage: null }],
      });
      const row = async () => (await client.query(
        "SELECT * FROM catalog_color_evidence WHERE color_name = 'Navy / White'",
      )).rows[0];
      const seed = async () => {
        const fields = Object.keys(measured);
        await client.query(`UPDATE catalog_color_evidence SET
          status='measured', verified_pantone_code='289 C',
          verified_pantone_source='staff_verification',
          ${fields.map((field, i) => `${field}=$${i + 1}`).join(",")}
          WHERE color_name='Navy / White'`, Object.values(measured));
      };
      const verifyReset = (r, status) => {
        assert.equal(r.status, status);
        for (const key of Object.keys(measured)) {
          assert.equal(r[key], ["attempts", "priority"].includes(key) ? 0 : null, key);
        }
        assert.equal(r.verified_pantone_code, "289 C");
        assert.equal(r.verified_pantone_source, "staff_verification");
      };

      await t.test("new URL inserts pending evidence with exact identity", async () => {
        await upsertProduct(product(`  ${url}  `));
        const r = await row();
        assert.equal(r.status, "pending");
        assert.equal(r.source_swatch_url, url);
        assert.equal(r.vendor, "ss");
        assert.equal(r.style_name, "FIXTURE");
        assert.equal(r.color_name, "Navy / White");
        assert.equal(r.verified_pantone_code, null);
      });
      await t.test("unchanged URL retains all measured and verified evidence", async () => {
        await seed();
        const before = await row();
        await upsertProduct(product(url));
        const after = await row();
        delete before.updated_at;
        delete after.updated_at;
        assert.deepEqual(after, before);
      });
      await t.test("changed URL resets measurements but keeps identity and verification", async () => {
        const id = (await row()).id;
        await upsertProduct(product("https://fixture.invalid/swatch-b.jpg"));
        const r = await row();
        verifyReset(r, "pending");
        assert.equal(r.id, id);
        assert.equal(r.source_swatch_url, "https://fixture.invalid/swatch-b.jpg");
      });
      await t.test("missing URL clears stale measurements and marks unavailable", async () => {
        await seed();
        await upsertProduct(product(null));
        const r = await row();
        verifyReset(r, "unavailable");
        assert.equal(r.source_swatch_url, null);
      });
      await t.test("unchanged missing/blank URL preserves existing evidence", async () => {
        const before = await row();
        await upsertProduct(product("   "));
        const after = await row();
        delete before.updated_at;
        delete after.updated_at;
        assert.deepEqual(after, before);
      });
      await t.test("new missing, undefined, empty and blank URLs insert unavailable", async () => {
        for (const [i, missing] of [null, undefined, "", "  "].entries()) {
          const color = `Missing ${i}`;
          await upsertProduct(product(missing, color));
          const r = (await client.query(
            "SELECT * FROM catalog_color_evidence WHERE color_name=$1", [color],
          )).rows[0];
          assert.equal(r.status, "unavailable");
          assert.equal(r.source_swatch_url, null);
          assert.equal(r.verified_pantone_code, null);
        }
      });
      await t.test("a URL arriving after absence schedules measurement", async () => {
        await upsertProduct(product(url));
        verifyReset(await row(), "pending");
        assert.equal((await row()).source_swatch_url, url);
        assert.equal((await client.query(
          "SELECT count(*)::int AS count FROM catalog_color_evidence",
        )).rows[0].count, 5, "color identities must not be merged or duplicated");
      });

      // ---- Failure injection: a write failing midway must leave the prior
      // product, colors and evidence exactly as they were. Failures are
      // injected with CHECK constraints on the temp tables only.
      const snapshot = async (styleName) => {
        const strip = (rows) => rows.map(({ updated_at, ...r }) => r);
        const product = (await client.query(
          "SELECT * FROM catalog_products WHERE style_name=$1", [styleName],
        )).rows;
        const colors = (await client.query(
          `SELECT c.* FROM catalog_colors c JOIN catalog_products p ON p.id = c.product_id
           WHERE p.style_name=$1 ORDER BY c.id`, [styleName],
        )).rows;
        const evidence = (await client.query(
          "SELECT * FROM catalog_color_evidence WHERE style_name=$1 ORDER BY id", [styleName],
        )).rows;
        return { product, productUpdatedAt: product.map((r) => r.updated_at?.toISOString()),
          colors, evidence: strip(evidence),
          evidenceUpdatedAt: evidence.map((r) => r.updated_at?.toISOString()) };
      };
      const rich = (overrides = {}) => ({
        vendor: "sanmar", styleName: "ATOMIC", styleId: "atomic-1", brand: "Fixture",
        title: "Original title", description: "Original description", category: "Tees",
        styleImage: "https://fixture.invalid/style.jpg", priceMin: 2.5, priceMax: 4.75,
        sizes: ["S", "M"],
        colors: [
          { colorName: "Black", swatchImage: "https://fixture.invalid/black.jpg", productImage: null },
          { colorName: "White", swatchImage: "https://fixture.invalid/white.jpg", productImage: null },
        ],
        ...overrides,
      });
      const seedAtomic = async () => {
        await upsertProduct(rich());
        // Staff verification + a completed measurement on Black.
        await client.query(`UPDATE catalog_color_evidence SET status='measured',
          source_swatch_hash='h', rgb_r=1, rgb_g=2, rgb_b=3, attempts=1,
          verified_pantone_code='Black 6 C', verified_pantone_source='staff_verification'
          WHERE style_name='ATOMIC' AND color_name='Black'`);
        // Backdate freshness so a failed refresh that leaked last_seen_at shows.
        await client.query(`UPDATE catalog_products SET last_seen_at='2026-01-01T00:00:00Z'
          WHERE style_name='ATOMIC'`);
        return snapshot("ATOMIC");
      };
      const refreshed = rich({
        title: "Refreshed title", priceMin: 9.99, sizes: ["XL"],
        colors: [
          { colorName: "Black", swatchImage: "https://fixture.invalid/black-v2.jpg", productImage: null },
          { colorName: "Red", swatchImage: "https://fixture.invalid/red.jpg", productImage: null },
          { colorName: "Poison", swatchImage: "https://fixture.invalid/poison.jpg", productImage: null },
        ],
      });
      const expectFailure = async (constraint, input = refreshed) => {
        await assert.rejects(upsertProduct(input), (err) => {
          assert.match(String(err?.cause?.message ?? err?.message), new RegExp(constraint));
          return true;
        });
      };

      await t.test("failed evidence write rolls back product, colors and evidence", async () => {
        const before = await seedAtomic();
        assert.equal(before.colors.length, 2);
        assert.equal(before.evidence.length, 2);
        // Black/Red evidence writes succeed first; Poison (last) fails.
        await client.query(`ALTER TABLE catalog_color_evidence ADD CONSTRAINT fixture_fail_evidence
          CHECK (color_name <> 'Poison')`);
        try {
          await expectFailure("fixture_fail_evidence");
        } finally {
          await client.query("ALTER TABLE catalog_color_evidence DROP CONSTRAINT fixture_fail_evidence");
        }
        assert.deepEqual(await snapshot("ATOMIC"), before);
        const black = before.evidence.find((r) => r.color_name === "Black");
        assert.equal(black.verified_pantone_code, "Black 6 C");
        assert.equal(black.status, "measured");
      });

      await t.test("failed color insert keeps the prior colors that were deleted", async () => {
        const before = await snapshot("ATOMIC");
        await client.query(`ALTER TABLE catalog_colors ADD CONSTRAINT fixture_fail_colors
          CHECK (color_name <> 'Poison')`);
        try {
          await expectFailure("fixture_fail_colors");
        } finally {
          await client.query("ALTER TABLE catalog_colors DROP CONSTRAINT fixture_fail_colors");
        }
        assert.deepEqual(await snapshot("ATOMIC"), before);
      });

      await t.test("failed first import leaves no row, so resume retries the style", async () => {
        await client.query(`ALTER TABLE catalog_colors ADD CONSTRAINT fixture_fail_new
          CHECK (color_name <> 'Poison')`);
        try {
          await expectFailure("fixture_fail_new", { ...refreshed, styleName: "BRANDNEW" });
        } finally {
          await client.query("ALTER TABLE catalog_colors DROP CONSTRAINT fixture_fail_new");
        }
        const s = await snapshot("BRANDNEW");
        assert.deepEqual([s.product.length, s.colors.length, s.evidence.length], [0, 0, 0]);
      });

      await t.test("retry after a failure refreshes atomically with identity and verification kept", async () => {
        const before = await snapshot("ATOMIC");
        await upsertProduct(refreshed);
        const after = await snapshot("ATOMIC");
        assert.equal(after.product[0].id, before.product[0].id, "product identity preserved");
        assert.equal(after.product[0].title, "Refreshed title");
        assert.ok(after.product[0].last_seen_at > before.product[0].last_seen_at);
        assert.deepEqual(after.colors.map((c) => c.color_name).sort(), ["Black", "Poison", "Red"]);
        const black = after.evidence.find((r) => r.color_name === "Black");
        const blackBefore = before.evidence.find((r) => r.color_name === "Black");
        assert.equal(black.id, blackBefore.id, "evidence identity preserved");
        assert.equal(black.verified_pantone_code, "Black 6 C");
        assert.equal(black.status, "pending", "changed swatch schedules re-measurement");
        // White left the vendor feed but its Hub-owned evidence is retained.
        assert.ok(after.evidence.some((r) => r.color_name === "White"));
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await client.end();
  }
});
