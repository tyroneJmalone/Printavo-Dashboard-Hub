/**
 * Store margins computed from a Chipply Data Export (Dec 14, 2026: replaces the need for
 * Chipply's separate Margin Report). All money is integer cents.
 *
 * Per item line (unit values × quantity), as verified against imported exports:
 *   Item Price = Product Price + Process Price + Options Price + Oversize Charge + Fundraising
 *   Mint revenue = Item Price − Fundraising (the organization's share is passed through)
 *   Cost = Product Cost + Process Cost + Options Cost (Chipply's known costs; decoration labor is not in Chipply)
 *   Margin = Mint revenue − Cost
 * Lines whose prices don't add up this way are counted and reported, never silently adjusted.
 */
export interface MarginLineInput {
  style: string; productName: string; vendor: string; quantity: number;
  plannedMethod: string | null; unitCents: Record<string, number>;
  reconciliation?: { actualMethod?: string | null } | null;
}
export interface MarginRow {
  key: string; label: string; detail: string; quantity: number;
  salesCents: number; fundraisingCents: number; revenueCents: number;
  garmentCostCents: number; otherCostCents: number; costCents: number; marginCents: number;
}
export type MarginGroup = "style" | "decoration";

const u = (l: MarginLineInput, k: string) => (l.unitCents[k] ?? 0) * l.quantity;

export function lineParts(l: MarginLineInput) {
  const sales = u(l, "Item Price"), fundraising = u(l, "Fundraising");
  const parts = u(l, "Product Price") + u(l, "Process Price") + u(l, "Options Price") + u(l, "Oversize Charge") + fundraising;
  const garment = u(l, "Product Cost"), other = u(l, "Process Cost") + u(l, "Options Cost");
  return { sales, fundraising, revenue: sales - fundraising, garment, other, cost: garment + other, consistent: parts === sales };
}

export function computeMargins(lines: MarginLineInput[], group: MarginGroup) {
  const rows = new Map<string, MarginRow>();
  let inconsistent = 0;
  for (const l of lines) {
    const p = lineParts(l);
    if (!p.consistent) inconsistent++;
    const method = l.reconciliation?.actualMethod ?? null;
    const key = group === "style" ? `${l.vendor}|${l.style}` : method ?? `planned:${l.plannedMethod ?? "unknown"}`;
    const label = group === "style" ? l.style || "No style" : method ?? (l.plannedMethod ? `${l.plannedMethod} (planned, not yet matched)` : "Unknown");
    const detail = group === "style" ? [l.vendor, l.productName].filter(Boolean).join(" · ") : "";
    const r = rows.get(key) ?? { key, label, detail, quantity: 0, salesCents: 0, fundraisingCents: 0, revenueCents: 0, garmentCostCents: 0, otherCostCents: 0, costCents: 0, marginCents: 0 };
    r.quantity += l.quantity; r.salesCents += p.sales; r.fundraisingCents += p.fundraising; r.revenueCents += p.revenue;
    r.garmentCostCents += p.garment; r.otherCostCents += p.other; r.costCents += p.cost; r.marginCents += p.revenue - p.cost;
    rows.set(key, r);
  }
  const list = [...rows.values()].sort((a, b) => b.revenueCents - a.revenueCents || a.label.localeCompare(b.label));
  const total = list.reduce<MarginRow>((t, r) => ({ ...t, quantity: t.quantity + r.quantity, salesCents: t.salesCents + r.salesCents,
    fundraisingCents: t.fundraisingCents + r.fundraisingCents, revenueCents: t.revenueCents + r.revenueCents,
    garmentCostCents: t.garmentCostCents + r.garmentCostCents, otherCostCents: t.otherCostCents + r.otherCostCents,
    costCents: t.costCents + r.costCents, marginCents: t.marginCents + r.marginCents }),
  { key: "total", label: "Total", detail: "", quantity: 0, salesCents: 0, fundraisingCents: 0, revenueCents: 0, garmentCostCents: 0, otherCostCents: 0, costCents: 0, marginCents: 0 });
  return { rows: list, total, inconsistent };
}

/** Store-level money from the export's order totals. Missing fields stay null (never assumed 0). */
export function storeAdjustments(orderCents: Record<string, number>) {
  const get = (k: string) => (typeof orderCents[k] === "number" ? orderCents[k] : null);
  return { chipplyFees: get("Chipply Fees"), cardFees: get("Credit Card Fees"), promotions: get("Promo Total"),
    shipping: get("Shipping Total"), handling: get("Handling Total") };
}

export const marginPct = (marginCents: number, revenueCents: number) => (revenueCents > 0 ? (marginCents / revenueCents) * 100 : null);
