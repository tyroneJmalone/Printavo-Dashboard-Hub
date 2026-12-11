import test from "node:test";
import assert from "node:assert/strict";
import type { ChipplyProcessComparison, ChipplyQuantityCandidate } from "@workspace/api-client-react";
import { csvCell, processComparisonCsv, downloadProcessComparisonCsv } from "./processComparisonCsv.ts";

const candidate: ChipplyQuantityCandidate = {
  invoiceId: "private-internal-id", visualId: 123,
  detailSyncedAt: "2026-10-16T12:00:00Z", sourceUpdatedAt: "2026-10-16T11:00:00Z",
  state: "different", issues: [], oneSizeNotes: ["Other interpreted as OSFA"],
  rows: [{ style: "PC54", color: "NAVY", size: "M", expected: 10, actual: 8, delta: -2, result: "different" }],
};
const group = (patch: Partial<ChipplyProcessComparison> = {}): ChipplyProcessComparison => ({
  processKey: "screenprint", processNames: ["Screenprint"], state: "single", candidates: [candidate], ...patch,
});

test("CSV escapes quotes, commas, newlines, Unicode and spreadsheet formulas", () => {
  assert.equal(csvCell('Navy, "blue"\r\n青'), '"Navy, ""blue""\r\n青"');
  for (const value of ["=1+1", "+SUM(A1)", "-cmd", "@SUM(A1)", "\t=1", "\r\n =1"]) {
    assert.equal(csvCell(value), `"\'${value}"`);
  }
  assert.equal(csvCell(-2), '"-2"');
  assert.equal(csvCell(null), '""');
});

test("exports normalized quantities, invoice URL, timestamps and one-size notes", () => {
  const csv = processComparisonCsv([group()], "export-time");
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.includes('"PC54","NAVY","M","10","8","-2","different"'));
  for (const value of ["https://www.printavo.com/invoices/123", candidate.detailSyncedAt!, candidate.sourceUpdatedAt!, "Other interpreted as OSFA", "export-time", "Confirmed discrepancy against mirrored evidence"]) assert.ok(csv.includes(value));
  assert.ok(!csv.includes(candidate.invoiceId));
});

test("ambiguity is preserved per candidate, never combined or confirmed", () => {
  const csv = processComparisonCsv([group({ state: "ambiguous", candidates: [candidate, { ...candidate, visualId: 456 }] })]);
  assert.equal(csv.split('"PC54","NAVY","M","10","8","-2"').length - 1, 2);
  assert.ok(csv.includes("ambiguous attribution"));
  assert.ok(csv.includes("possible duplicates or split process"));
  assert.ok(!csv.includes("Confirmed discrepancy"));
});

test("stale and invalid breakdown evidence stays provisional with warnings", () => {
  for (const state of ["stale", "incomplete"] as const) {
    const csv = processComparisonCsv([group({ candidates: [{ ...candidate, state, issues: ['Size totals invalid, "check"\nline 2'] }] })]);
    assert.ok(csv.includes(`"${state}"`));
    assert.ok(csv.includes("Provisional comparison"));
    assert.ok(csv.includes('Size totals invalid, ""check""\nline 2'));
    assert.ok(csv.includes("zero may reflect missing evidence"));
    assert.ok(!csv.includes("Confirmed discrepancy"));
  }
});

test("unmatched and empty candidates remain visible with blank quantities, not invented zeros", () => {
  for (const g of [group({ state: "unmatched", candidates: [] }), group({ candidates: [{ ...candidate, visualId: null, rows: [], state: "incomplete" }] })]) {
    const csv = processComparisonCsv([g]);
    assert.ok(csv.includes("Missing comparison evidence"));
    assert.ok(!csv.includes('"0"'));
    assert.ok(!csv.includes("https://www.printavo.com"));
  }
});

test("does not export buyer or review-actor data, retains stale split state", () => {
  const g = { ...group(), buyerEmail: "buyer@example.test", splitReview: {
    state: "stale", actor: "staff@example.test", reason: "private reason",
  } } as unknown as ChipplyProcessComparison;
  const csv = processComparisonCsv([g]);
  assert.ok(csv.includes("Split review stale: evidence changed"));
  assert.ok(!csv.includes("@example.test"));
  assert.ok(!csv.includes("private reason"));
});

test("download uses CSV Blob and removes temporary anchor and object URL", () => {
  let blob: Blob | undefined;
  let clicked = false;
  let removed = false;
  let revoked = false;
  const anchor = { href: "", download: "", click: () => { clicked = true; }, remove: () => { removed = true; } };
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalTimeout = globalThis.setTimeout;
  try {
    Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => anchor, body: { appendChild: () => {} } } });
    URL.createObjectURL = value => { blob = value as Blob; return "blob:test"; };
    URL.revokeObjectURL = url => { revoked = url === "blob:test"; };
    globalThis.setTimeout = ((fn: () => void) => { fn(); }) as unknown as typeof setTimeout;
    downloadProcessComparisonCsv([group()]);
    assert.equal(blob?.type, "text/csv;charset=utf-8");
    assert.ok(clicked && removed && revoked);
    assert.match(anchor.download, /^chipply-garment-comparison-.*\.csv$/);
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    globalThis.setTimeout = originalTimeout;
  }
});
