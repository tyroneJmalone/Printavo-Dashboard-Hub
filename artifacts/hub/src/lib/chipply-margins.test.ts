import assert from "node:assert/strict";
import { computeMargins, lineParts, storeAdjustments, marginPct, type MarginLineInput } from "./chipply-margins";

// Unit values copied from a real GCCSA export line (District DT6000) and a Fuel line (Next Level 1533).
const unit = (o: Record<string, number>) => ({ "Product Cost": 0, "Product Price": 0, "Process Cost": 0, "Process Price": 0, Combined: 0, "Oversize Charge": 0, Fundraising: 0, "Options Cost": 0, "Options Price": 0, "Item Price": 0, ...o });
const tee: MarginLineInput = { style: "DT6000", productName: "District Very Important Tee", vendor: "SanMar", quantity: 2, plannedMethod: "heat-transfer",
  unitCents: unit({ "Item Price": 1500, Fundraising: 600, "Product Price": 900, Combined: 900, "Product Cost": 429 }), reconciliation: { actualMethod: "Heat Applied Graphics" } };
const tank: MarginLineInput = { style: "1533", productName: "Next Level Racerback Tank", vendor: "S&S", quantity: 1, plannedMethod: "screenprint",
  unitCents: unit({ "Item Price": 2500, Fundraising: 1250, "Product Price": 500, "Process Price": 750, Combined: 1250, "Product Cost": 275 }), reconciliation: { actualMethod: null } };
const xl = { ...tee, quantity: 1, unitCents: unit({ "Item Price": 1700, Fundraising: 600, "Product Price": 900, "Oversize Charge": 200, "Product Cost": 520 }) };

const p = lineParts(tee);
assert.deepEqual([p.sales, p.fundraising, p.revenue, p.cost, p.consistent], [3000, 1200, 1800, 858, true]);
assert.equal(lineParts(xl).revenue, 1100, "oversize charge stays in Mint revenue");

const byStyle = computeMargins([tee, tank, xl], "style");
assert.equal(byStyle.rows.length, 2);
const dt = byStyle.rows.find(r => r.label === "DT6000")!;
assert.deepEqual([dt.quantity, dt.revenueCents, dt.costCents, dt.marginCents], [3, 2900, 1378, 1522]);
assert.equal(byStyle.total.marginCents, 1522 + (1250 - 275));
assert.equal(byStyle.inconsistent, 0);

const byMethod = computeMargins([tee, tank], "decoration");
assert.ok(byMethod.rows.some(r => r.label === "Heat Applied Graphics"));
assert.ok(byMethod.rows.some(r => r.label === "screenprint (planned, not yet matched)"));

const broken = { ...tank, unitCents: { ...tank.unitCents, "Item Price": 2600 } };
assert.equal(computeMargins([broken], "style").inconsistent, 1);

assert.deepEqual(storeAdjustments({ "Chipply Fees": 5640, "Credit Card Fees": 6836 }).promotions, null, "missing fields are never 0");
assert.equal(marginPct(0, 0), null);
console.log("chipply-margins: ok");
