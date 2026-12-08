/** Exact catalog identity matching. Never infer merchandise identity from fuzzy search rank. */
export interface ProductIdentity {
  style: string;
  color: string;
  brand?: string | null;
  vendor?: "sanmar" | "ss" | null;
}
export interface PrintavoProduct {
  id: string;
  itemNumber: string | null;
  color: string | null;
  brand: string | null;
  catalog: { id: string; name: string } | null;
}
export class PrintavoProductResolutionError extends Error {}
const normalized = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export function matchPrintavoProduct(identity: ProductIdentity, products: PrintavoProduct[]): PrintavoProduct {
  const label = `${identity.style} / ${identity.color}`;
  if (!normalized(identity.style) || !normalized(identity.color)) {
    throw new PrintavoProductResolutionError(`${label}: enter a style and color to verify the Printavo catalog connection.`);
  }
  const matches = [...new Map(products.filter((p) => {
    if (!p.id || !p.catalog || normalized(p.itemNumber) !== normalized(identity.style) ||
        normalized(p.color) !== normalized(identity.color)) return false;
    if (identity.brand && normalized(p.brand) !== normalized(identity.brand)) return false;
    if (identity.vendor === "sanmar") return normalized(p.catalog.name) === "sanmar";
    if (identity.vendor === "ss") return ["s&s", "s&s activewear"].includes(normalized(p.catalog.name));
    return true;
  }).map((p) => [p.id, p])).values()];
  if (matches.length !== 1) {
    throw new PrintavoProductResolutionError(
      `${label}: ${matches.length ? "multiple exact Printavo catalog products were found" : "no exact Printavo catalog product was found"}${identity.vendor ? ` for ${identity.vendor === "sanmar" ? "SanMar" : "S&S"}` : ""}. Nothing was sent. Check the vendor, brand, style and color; if unresolved, select the product directly in Printavo. Search results may be incomplete.`,
    );
  }
  return matches[0]!;
}

export type ProductQuery = <T>(query: string) => Promise<T>;

/**
 * Owner-approved catalog pins for garments whose Printavo search cannot
 * produce exactly one match (duplicate catalog entries, 25-result cap).
 * A pin replaces the search for that one vendor/brand/style/color only; it
 * never groups entries together and other identities keep the search rule.
 * Printavo has no product-by-id query, so each pin is re-read through the
 * evidence line item that carries it, and the product returned must pass
 * the same exact-field match. Missing, edited or unreadable evidence fails closed.
 */
export interface PrintavoProductPin {
  vendor: "sanmar" | "ss";
  brand: string;
  style: string;
  color: string;
  productId: string;
  evidenceLineItemId: string;
  evidence: string;
}
export const PRINTAVO_PRODUCT_PINS: readonly PrintavoProductPin[] = [
  {
    vendor: "sanmar", brand: "Sport-Tek", style: "ST350", color: "Maroon", productId: "226752",
    evidenceLineItemId: "113565721",
    evidence: "Tyler added ST350 Maroon with Printavo's product picker on quote #24115 (2026-12-07); same entry as #22572 and #22882. Search only returns duplicates 226733/226758/226740. Pin approved by Tyler 2026-12-07.",
  },
  {
    vendor: "sanmar", brand: "Gildan", style: "2000", color: "Red", productId: "315335",
    evidenceLineItemId: "113612892",
    evidence: "Tyler added Gildan 2000 Red (SanMar) with Printavo's product picker on quote #24115 (2026-12-08). Search returns one of three identical SanMar entries (315332/315335/315350) at random. Pin approved by Tyler 2026-12-08.",
  },
  {
    vendor: "ss", brand: "Gildan", style: "2000", color: "Red", productId: "35078",
    evidenceLineItemId: "113612891",
    evidence: "Tyler added Gildan 2000 Red (S&S) with Printavo's product picker on quote #24115 (2026-12-08). Search returns one of two identical S&S entries (35078/35084) at random. Pin approved by Tyler 2026-12-08.",
  },
];

export function findPrintavoProductPin(identity: ProductIdentity, pins: readonly PrintavoProductPin[] = PRINTAVO_PRODUCT_PINS): PrintavoProductPin | null {
  if (!identity.vendor) return null;
  return pins.find((pin) => pin.vendor === identity.vendor &&
    normalized(pin.style) === normalized(identity.style) &&
    normalized(pin.color) === normalized(identity.color) &&
    (!identity.brand || normalized(pin.brand) === normalized(identity.brand))) ?? null;
}

async function verifyPin(identity: ProductIdentity, pin: PrintavoProductPin, query: ProductQuery): Promise<PrintavoProduct> {
  const label = `${identity.style} / ${identity.color}`;
  let product: PrintavoProduct | null | undefined;
  try {
    const result = await query<{ lineItem: { product: PrintavoProduct | null } | null }>(
      `query { lineItem(id: ${JSON.stringify(pin.evidenceLineItemId)}) { product { id itemNumber color brand catalog { id name } } } }`,
    );
    product = result?.lineItem?.product;
  } catch {
    throw new PrintavoProductResolutionError(`${label}: the approved Printavo product ${pin.productId} could not be re-checked in Printavo. Nothing was sent; try previewing again later.`);
  }
  if (!product || product.id !== pin.productId) {
    throw new PrintavoProductResolutionError(`${label}: the approved Printavo product ${pin.productId} could not be confirmed (its reference line in Printavo was removed or changed). Nothing was sent. An admin must re-verify the pin.`);
  }
  try {
    return matchPrintavoProduct({ ...identity, brand: identity.brand ?? pin.brand }, [product]);
  } catch {
    throw new PrintavoProductResolutionError(`${label}: Printavo product ${pin.productId} no longer reads ${pin.brand} / ${pin.style} / ${pin.color} / ${pin.vendor === "sanmar" ? "SanMar" : "S&S"}. Nothing was sent. An admin must re-verify the pin.`);
  }
}

/** Request-scoped caching only: reverify every preview/commit, do not trust an old catalog snapshot. */
export async function resolvePrintavoProducts(identities: ProductIdentity[], query: ProductQuery, pins: readonly PrintavoProductPin[] = PRINTAVO_PRODUCT_PINS): Promise<PrintavoProduct[]> {
  const cache = new Map<string, Promise<PrintavoProduct[]>>();
  const search = (term: string) => {
    if (!cache.has(term)) cache.set(term, (async () => {
      const result = await query<{ products: { nodes: PrintavoProduct[] } }>(
        `query { products(query: ${JSON.stringify(term)}, first: 100) { nodes { id itemNumber color brand catalog { id name } } } }`,
      );
      if (!Array.isArray(result?.products?.nodes)) throw new Error("Incomplete product search response");
      return result.products.nodes;
    })());
    return cache.get(term)!;
  };
  const resolved: PrintavoProduct[] = [];
  for (const identity of identities) {
    if (!identity.style.trim() || !identity.color.trim()) matchPrintavoProduct(identity, []);
    const pin = findPrintavoProductPin(identity, pins);
    if (pin) { resolved.push(await verifyPin(identity, pin, query)); continue; }
    let candidates: PrintavoProduct[];
    try {
      // Printavo has broken pagination and broad search semantics; examine both
      // bounded searches, then exact-match fields, never fabricate cursors.
      candidates = [
        ...await search(identity.style.trim()),
        ...await search(`${identity.style.trim()} ${identity.color.trim()}`),
      ];
    } catch {
      throw new PrintavoProductResolutionError(`${identity.style}: Printavo catalog lookup failed. Nothing was sent; try previewing again later.`);
    }
    resolved.push(matchPrintavoProduct(identity, candidates));
  }
  return resolved;
}
