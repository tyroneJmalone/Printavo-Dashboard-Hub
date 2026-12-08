/**
 * Brand identity for shared style numbers (Tyler, Dec 7 2026): when a brand
 * and a style number are stated together, the stated brand decides the
 * product. "Gildan 2000" / "G2000" / "G200" is the Gildan Ultra Cotton tee,
 * never Bella+Canvas; "Bella 2000" is Bella+Canvas. A shared number with no
 * brand at all must be asked about, not guessed.
 */

export function normBrand(value: string | null | undefined): string {
  const words = (value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  const joined = words.join(" ");
  // Bella+Canvas is written many ways: "Bella", "BELLA + CANVAS", "Bella Canvas".
  if (["bella", "bella canvas", "bella and canvas", "bc"].includes(joined)) return "bella canvas";
  return joined;
}

/**
 * True when two brand names refer to the same brand. Phrase-boundary
 * containment keeps useful variants ("Independent Trading" vs "Independent
 * Trading Company") without letting fragments match ("co" vs "cotton").
 */
export function brandsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normBrand(a);
  const y = normBrand(b);
  if (!x || !y) return false;
  return ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `);
}

/**
 * Keep only vendor options that can be the stated brand. With no stated
 * brand, every option stays (the ambiguity check decides what happens next).
 */
export function optionsForBrand<T extends { brand: string | null }>(
  options: T[],
  statedBrand: string | null | undefined,
): T[] {
  if (!normBrand(statedBrand)) return options;
  return options.filter((option) => brandsMatch(statedBrand, option.brand));
}

/** Distinct brands among vendor options (Bella spellings collapse to one). */
export function distinctBrands(options: Array<{ brand: string | null }>): string[] {
  const brands: string[] = [];
  for (const option of options) {
    if (!option.brand) continue;
    if (!brands.some((b) => brandsMatch(b, option.brand))) brands.push(option.brand);
  }
  return brands;
}

/** The single brand among `brands` that the style text names ("Gildan 2000", "bella 2000"), else null. */
export function brandNamedInText(styleText: string, brands: string[]): string | null {
  const text = ` ${normBrand(styleText)} `;
  const named = brands.filter((b) => {
    const n = normBrand(b);
    return text.includes(` ${n} `) || (n === "bella canvas" && text.includes(" bella "));
  });
  return named.length === 1 ? named[0]! : null;
}

/**
 * The brand that decides the product: the stated brand, else the one brand
 * the style text names. `ambiguous` lists the competing brands when neither
 * exists and the vendors returned more than one brand for the number.
 */
export function resolveGarmentBrand(
  options: Array<{ brand: string | null }>,
  statedBrand: string | null | undefined,
  styleText: string,
): { brand: string | null; ambiguous: string[] } {
  if (normBrand(statedBrand)) return { brand: statedBrand!.trim(), ambiguous: [] };
  const brands = distinctBrands(options);
  const named = brandNamedInText(styleText, brands);
  if (named) return { brand: named, ambiguous: [] };
  return { brand: null, ambiguous: brands.length > 1 ? brands : [] };
}
