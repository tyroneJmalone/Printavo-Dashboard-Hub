// Account Summary PROFIT CHECK note parsing. Run: node test-chipply-account-summary.mjs
import { build } from "esbuild";
import assert from "node:assert/strict";
const out = "/tmp/test-chipply-account-summary.bundle.mjs";
await build({ stdin: { contents: `export { parseAccountSummaryText } from "./src/lib/chipply/accountSummary";`, resolveDir: process.cwd(), loader: "ts" },
  bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "error",
  plugins: [{ name: "no-db", setup(b) {
    b.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const pool = null;", loader: "js" }));
  } }] });
const { parseAccountSummaryText } = await import(out);

const pdf = (noteLines) => [
  "Hollis Brookline Fall '26", "Full Store Account Summary", "Sales Order: 625254",
  "Fees", "Fundraising", "$29.00", "Organization Fees", "$0.00", "Net Total", "$29.00",
  "Notes:", ...noteLines, "Operational Fees", "Chipply Fees", "$14.38",
].join("\n");

// The real Hollis wording: label on its own line, payee + address below.
let pc = parseAccountSummaryText(pdf(["Profit checks made to:", "Hollis Brookline Cal Ripken", "PO Box 112", "Hollis, NH 03049"])).profitCheck;
assert.equal(pc.payeeName, "Hollis Brookline Cal Ripken");
assert.equal(pc.mailTo, "PO Box 112, Hollis, NH 03049");
assert.equal(pc.problem, null);

// Existing wordings keep working.
pc = parseAccountSummaryText(pdf(["PROFIT CHECK:", "Gate City Charter School for the Arts", "7 Henry Clay Dr, Merrimack, NH 03054"])).profitCheck;
assert.equal(pc.payeeName, "Gate City Charter School for the Arts");
assert.equal(pc.mailTo, "7 Henry Clay Dr, Merrimack, NH 03054");
pc = parseAccountSummaryText(pdf(["PROFIT CHECK: Gate City PTO", "7 Henry Clay Dr", "Merrimack, NH 03054"])).profitCheck;
assert.equal(pc.payeeName, "Gate City PTO");
pc = parseAccountSummaryText(pdf(["Profit check payable to: Hollis Boosters", "PO Box 9", "Hollis, NH 03049"])).profitCheck;
assert.equal(pc.payeeName, "Hollis Boosters");

// Unknown wording that leaves a label fragment fails closed instead of becoming the payee.
pc = parseAccountSummaryText(pdf(["Profit check goes to:", "Hollis Brookline Cal Ripken", "PO Box 112", "Hollis, NH 03049"])).profitCheck;
assert.match(pc.problem ?? "", /looks like part of a label/);
console.log("chipply-account-summary: ok");
