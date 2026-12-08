/**
 * Tyler's rule (Dec 7 2026): the stated brand decides shared style numbers.
 * Gildan + 2000 (G2000 / G200) is the Gildan tee; Bella 2000 is Bella+Canvas;
 * no brand + a shared number must stop for a person, not be guessed.
 * Vendor clients are stubbed — no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { SanMarClient, type SanMarProductEntry } from "@workspace/sanmar";
import { SSClient } from "@workspace/ss-activewear";
import { brandsMatch, resolveGarmentBrand, optionsForBrand } from "../src/lib/purchasing/brandIdentity";
import { productSearch, styleAliases } from "../src/lib/purchasing/productFinder";
import { autoSelectProduct } from "../src/lib/quoteDrafts/service";
import type { AiQuoteProductOption } from "@workspace/db";

test("brand names match across vendor spellings without fragment matches", () => {
  assert.equal(brandsMatch("Bella", "BELLA + CANVAS"), true);
  assert.equal(brandsMatch("Bella Canvas", "Bella+Canvas"), true);
  assert.equal(brandsMatch("Gildan", "BELLA + CANVAS"), false);
  assert.equal(brandsMatch("gildan", "Gildan"), true);
  assert.equal(brandsMatch("Corner", "CornerStone"), false);
});

test("Gildan shorthand aliases, never for Bella", () => {
  const styles = (q: string, hint?: string) => styleAliases(q, hint).map((a) => a.style).sort();
  assert.deepEqual(styles("G2000"), ["2000", "G200"]);
  assert.deepEqual(styles("g200"), ["2000", "G2000"]);
  assert.deepEqual(styles("Gildan G2000"), ["2000", "G200"]);
  assert.deepEqual(styles("2000", "Gildan"), ["G200", "G2000"]);
  assert.deepEqual(styles("2000", "BELLA + CANVAS"), []);
  assert.deepEqual(styles("Bella 2000"), []);
  assert.deepEqual(styles("G5000"), ["5000", "G500"]);
  assert.deepEqual(styles("8000", "Gildan"), ["G800", "G8000"]);
});

const offer = (cost: number) => ({ size: "M", cost, salePrice: null, inventoryTotal: 10 });
const option = (vendor: "sanmar" | "ss", brand: string, cost: number): AiQuoteProductOption => ({
  vendor, matchType: "exact", styleName: "2000", brand, title: `${brand} 2000`, image: null,
  colors: [{ name: "Red", image: null, sizes: [offer(cost)] }],
});
const bellaCheap = option("ss", "BELLA + CANVAS", 2.0);
const gildanSanMar = option("sanmar", "Gildan", 3.45);
const gildanSS = option("ss", "Gildan", 3.1);
const garment = (style: string, brand: string | null) => ({ style, brand, color: "Red", sizes: [{ size: "M", quantity: 100 }] });

test("stated or named brand decides; cheaper other-brand options are never picked", () => {
  const all = [bellaCheap, gildanSanMar, gildanSS];
  assert.equal(autoSelectProduct(garment("2000", "Gildan"), all, "regular")?.brand, "Gildan");
  assert.equal(autoSelectProduct(garment("2000", "Gildan"), all, "regular")?.vendor, "ss");
  assert.equal(autoSelectProduct(garment("Gildan 2000", null), all, "regular")?.brand, "Gildan");
  assert.equal(autoSelectProduct(garment("Bella 2000", null), all, "regular")?.brand, "BELLA + CANVAS");
  assert.equal(autoSelectProduct(garment("2000", "Bella"), all, "regular")?.brand, "BELLA + CANVAS");
  assert.equal(optionsForBrand(all, "Gildan").length, 2);
});

test("no brand and a shared number: nothing is picked and the brands are listed", () => {
  const all = [bellaCheap, gildanSanMar];
  assert.equal(autoSelectProduct(garment("2000", null), all, "regular"), null);
  assert.deepEqual(resolveGarmentBrand(all, null, "2000").ambiguous, ["BELLA + CANVAS", "Gildan"]);
  // One brand only: nothing to ask.
  assert.equal(autoSelectProduct(garment("2000", null), [gildanSanMar], "regular")?.brand, "Gildan");
});

test("productSearch carries the brand: S&S Gildan 2000 wins over Bella 2000 listed first", async () => {
  const keys = ["SANMAR_ACCOUNT_NUMBER", "SANMAR_USERNAME", "SANMAR_PASSWORD", "SS_ACCOUNT_NUMBER", "SS_API_KEY"];
  const old = keys.map((k) => process.env[k]);
  keys.forEach((k) => { process.env[k] = "test-only"; });
  const origSan = SanMarClient.prototype.getProductInfo;
  const origSearch = SSClient.prototype.searchStyles;
  const origProducts = SSClient.prototype.getProducts;
  try {
    SanMarClient.prototype.getProductInfo = async function (style) {
      return style.toUpperCase() === "2000" ? [{
        style: "2000", brandName: "Gildan", productTitle: "Gildan Ultra Cotton", catalogColor: "Red", size: "M",
        casePrice: 3.45, piecePrice: 4.45, caseSalePrice: null, pieceSalePrice: null, saleEndDate: null,
        inventoryKey: "k", sizeIndex: 1, colorSwatchImage: null, colorProductImage: null,
      } as SanMarProductEntry] : [];
    };
    SSClient.prototype.searchStyles = async function (query) {
      if (query !== "2000" && query !== "Bella 2000") return [];
      return [
        { styleID: 1, styleName: "2000", brandName: "BELLA + CANVAS", title: "Bella tee", styleImage: null },
        { styleID: 2, styleName: "2000", brandName: "Gildan", title: "Ultra Cotton T-Shirt", styleImage: null },
      ] as never;
    };
    SSClient.prototype.getProducts = async function (styleId) {
      return [{ colorName: "Red", sizeName: "M", sku: `s${styleId}`, piecePrice: styleId === 1 ? 2 : 3.1,
        salePrice: null, saleExpiration: null, qty: 5, warehouses: [], colorSwatchImage: null, colorFrontImage: null }] as never;
    };
    const gildan = await productSearch("2000", { brandHint: "Gildan" });
    const ss = gildan.vendors.find((v) => v.lookup.vendor === "ss")!.lookup;
    assert.equal(ss.brand, "Gildan");
    assert.equal(ss.matchType, "exact");
    assert.equal(gildan.vendors.find((v) => v.lookup.vendor === "sanmar")!.lookup.brand, "Gildan");
    const bella = await productSearch("Bella 2000");
    assert.equal(bella.aliasesTried.length, 0);
    assert.equal(bella.vendors.find((v) => v.lookup.vendor === "ss")!.lookup.brand, "BELLA + CANVAS");
  } finally {
    SanMarClient.prototype.getProductInfo = origSan;
    SSClient.prototype.searchStyles = origSearch;
    SSClient.prototype.getProducts = origProducts;
    keys.forEach((k, i) => { if (old[i] === undefined) delete process.env[k]; else process.env[k] = old[i]; });
  }
});
