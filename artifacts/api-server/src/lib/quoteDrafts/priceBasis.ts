import type { AiQuoteDraftData } from "@workspace/db";

export type GarmentPriceBasis = "regular" | "sale";

/**
 * Default is the vendor's regular price (SanMar case price / S&S piece price),
 * which is what Printavo's catalog pricing uses. "sale" applies an active
 * vendor sale price (SanMar case sale price) where one exists.
 */
export function draftPriceBasis(draft: Pick<AiQuoteDraftData, "garmentPriceBasis">): GarmentPriceBasis {
  return draft.garmentPriceBasis === "sale" ? "sale" : "regular";
}

export function effectiveSizeCost(
  size: { cost: number | null; salePrice: number | null },
  basis: GarmentPriceBasis,
): number | null {
  return basis === "sale" ? size.salePrice ?? size.cost : size.cost;
}

/** Both reference prices for display: highest requested-size cost under each basis. */
export function selectionPrices(
  sizes: Array<{ cost: number | null; salePrice: number | null } | undefined>,
): { regularCost: number | null; saleCost: number | null } {
  const regular = sizes.map((size) => size?.cost ?? null);
  const sale = sizes.map((size) => (size ? size.salePrice ?? size.cost : null));
  const hasSale = sizes.some((size) => size?.salePrice != null && size.salePrice !== size.cost);
  return {
    regularCost: regular.some((c) => c === null) ? null : Math.max(...(regular as number[])),
    saleCost: !hasSale || sale.some((c) => c === null) ? null : Math.max(...(sale as number[])),
  };
}
