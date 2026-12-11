import type { ChipplyProcessComparison } from "@workspace/api-client-react";

type Cell = string | number | null | undefined;

// Quote every cell and neutralize spreadsheet formulas in source-controlled text.
// Numbers remain numeric (including negative deltas).
export function csvCell(value: Cell): string {
  let text = value == null ? "" : String(value);
  if (typeof value === "string" && /^[\s\uFEFF]*[=+@-]/u.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function processComparisonCsv(comparisons: ChipplyProcessComparison[], exportedAt = new Date().toISOString()): string {
  const rows: Cell[][] = [[
    "Process", "Process key", "Candidate invoice number", "Candidate invoice link",
    "Normalized style", "Normalized color", "Normalized size",
    "Expected quantity (Chipply)", "Mirrored quantity (Printavo)", "Delta (Printavo minus Chipply)",
    "Row comparison", "Evidence label", "Process candidate state", "Candidate ambiguity",
    "Candidate evidence state", "Details synced at", "Source updated at",
    "Invalid breakdown / evidence warnings", "One-size interpretation notes",
    "Split review state", "Comparison scope", "Exported at",
  ]];
  for (const group of comparisons) {
    // Keep missing/empty evidence in the export rather than silently dropping it.
    const candidates = group.candidates.length ? group.candidates : [null];
    for (const candidate of candidates) {
      const reliable = candidate?.state === "matched" || candidate?.state === "different";
      const ambiguous = group.state === "ambiguous";
      const scope = "Each candidate versus complete source process; invoices are not combined. Quantity matching does not verify production method.";
      const warnings = [
        ...candidate?.issues ?? [],
        ...(!candidate ? ["No supported invoice candidate: missing match evidence, not a confirmed shortage."] : []),
        ...(candidate?.state === "stale" ? ["Mirror details are stale or not fully synced. Counts are provisional; zero may reflect missing evidence."] : []),
        ...(candidate?.state === "incomplete" ? ["Invalid or incomplete size breakdown or product identity. Counts are provisional; zero may reflect missing evidence."] : []),
        ...(ambiguous ? ["Multiple candidates: possible duplicates or split process. Candidate differences do not establish a process-level shortage."] : []),
        ...(group.splitReview?.state === "stale" ? ["Split review stale: evidence changed; attribution withheld until reviewed again."] : []),
      ].join("\n");
      for (const row of candidate?.rows.length ? candidate.rows : [null]) {
        const label = !candidate || !row ? "Missing comparison evidence — not a confirmed discrepancy"
          : !reliable ? "Provisional comparison — incomplete evidence"
          : ambiguous ? "Candidate-only comparison — ambiguous attribution; not a confirmed process discrepancy"
          : row.result === "matched" ? "Matched against mirrored evidence"
          : "Confirmed discrepancy against mirrored evidence";
        rows.push([
          group.processNames.join(" / "), group.processKey, candidate?.visualId,
          candidate?.visualId == null ? "" : `https://www.printavo.com/invoices/${candidate.visualId}`,
          row?.style, row?.color, row?.size, row?.expected, row?.actual, row?.delta,
          row?.result, label, group.state, ambiguous ? "Multiple candidates — explicit review required" : "No",
          candidate?.state, candidate?.detailSyncedAt, candidate?.sourceUpdatedAt,
          warnings, candidate?.oneSizeNotes.join("\n"), group.splitReview?.state,
          scope, exportedAt,
        ]);
      }
    }
  }
  return "\uFEFF" + rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function downloadProcessComparisonCsv(comparisons: ChipplyProcessComparison[]): void {
  const exportedAt = new Date().toISOString();
  const url = URL.createObjectURL(new Blob([processComparisonCsv(comparisons, exportedAt)], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `chipply-garment-comparison-${exportedAt.replace(/[:.]/g, "-")}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Allow the browser to start reading the download before releasing its URL.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
