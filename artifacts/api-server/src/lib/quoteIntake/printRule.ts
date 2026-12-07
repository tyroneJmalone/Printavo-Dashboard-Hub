/**
 * Mint print rule (approved by Tyler, 2026-12-07) for quote-intake preparation
 * and pricing. Shared by every intake source (voice, Missive comments, direct
 * assistant requests). Pure and deterministic.
 *
 * - An apparel request that simply says "print" means screen print. Any other
 *   named method (DTF, digital, heat transfer, embroidery, …) is kept as given.
 * - Physical ink and billable color count are separate facts. For screen
 *   print, each named ink is one billable color, except white, which is printed
 *   twice and therefore bills as two colors. The ink itself stays white.
 * - An explicitly stated billable count is never doubled again. If it is lower
 *   than the named inks require, the request stops and asks instead of guessing.
 */

export interface PrintRuleInput {
  method: string | null;
  colorCount: number | null;
  inks?: string[] | null;
}

export interface PrintRuleResult {
  method: string | null;
  /** Billable color count used for pricing. */
  colorCount: number | null;
  /** Physical inks, as named. Never changed by the rule. */
  inks: string[];
  /** Plain-language reasons shown in previews. */
  notes: string[];
  /** Set when the stated count and named inks disagree; the request must ask. */
  conflict: string | null;
}

export const SCREEN_PRINT = "Screen print";

/** Method words that mean only "print" with no specific process named. */
const GENERIC_PRINT = /^(?:print|prints|printed|printing|imprint|imprinted|to be printed)$/;

function normMethod(method: string): string {
  return method.trim().toLowerCase().replace(/[.!]+$/, "").replace(/\s+/g, " ");
}

export function isGenericPrint(method: string | null | undefined): boolean {
  return Boolean(method && GENERIC_PRINT.test(normMethod(method)));
}

export function isScreenPrint(method: string | null | undefined): boolean {
  return Boolean(method && /\b(screen|silk)[\s-]?(print|printed|printing|screen)?/i.test(method));
}

/** "white ink" → "White"; empty or over-long names are dropped. Order kept, duplicates removed. */
export function normalizeInks(inks: string[] | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of inks ?? []) {
    const name = raw.trim().replace(/\s+inks?$/i, "").replace(/\s+/g, " ").trim();
    if (!name || name.length > 40) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name.charAt(0).toUpperCase() + name.slice(1));
  }
  return out;
}

const isWhite = (ink: string) => ink.trim().toLowerCase() === "white";
const isBlack = (ink: string) => ink.trim().toLowerCase() === "black";

/** Billable colors for screen-printed inks: white counts twice, every other ink once. */
export function billableColorsForInks(inks: string[]): number {
  return inks.reduce((n, ink) => n + (isWhite(ink) ? 2 : 1), 0);
}

export function applyPrintRule(input: PrintRuleInput): PrintRuleResult {
  const inks = normalizeInks(input.inks);
  const notes: string[] = [];
  let method = input.method?.trim() ? input.method.trim() : null;
  let colorCount = input.colorCount ?? null;
  let conflict: string | null = null;

  if (method && isGenericPrint(method)) {
    notes.push(`"${method}" read as screen print (Mint default when no other print method is named).`);
    method = SCREEN_PRINT;
  }

  if (method && isScreenPrint(method) && inks.length > 0) {
    const derived = billableColorsForInks(inks);
    const inkList = inks.join(", ");
    if (colorCount === null) {
      colorCount = derived;
      if (inks.length === 1 && isBlack(inks[0]!)) {
        notes.push("Black ink only: 1 billable color.");
      } else if (inks.length === 1 && isWhite(inks[0]!)) {
        notes.push("White ink is printed twice, so it bills as 2 colors. The ink is still white.");
      } else {
        const white = inks.some(isWhite) ? " (white is printed twice, so it counts as 2)" : "";
        notes.push(`Inks ${inkList}: ${derived} billable colors${white}.`);
      }
    } else if (colorCount === derived) {
      notes.push(`${colorCount} billable color${colorCount === 1 ? "" : "s"} given for ${inkList}; already counted, not doubled again.`);
    } else if (colorCount < derived) {
      conflict = `${colorCount} color${colorCount === 1 ? " was" : "s were"} given, but ${inkList} ink${inks.length === 1 ? "" : "s"} bill${inks.length === 1 ? "s" : ""} as ${derived} (white is printed twice). Which billable count is right?`;
    } else {
      notes.push(`${colorCount} billable colors given (more than the named inks ${inkList}); the stated count is kept.`);
    }
  } else if (method && !isScreenPrint(method) && inks.some(isWhite)) {
    notes.push(`Method "${method}" was named, so the screen-print white-ink rule does not apply.`);
  }

  return { method, colorCount, inks, notes, conflict };
}

/** One-line physical-ink note for decoration details (kept separate from the billable count). */
export function inkDetail(inks: string[]): string | null {
  return inks.length ? `Ink: ${inks.join(", ")}` : null;
}

export function withInkDetail(details: string | null, inks: string[]): string | null {
  const ink = inkDetail(inks);
  if (!ink) return details;
  if (details && details.toLowerCase().includes(ink.toLowerCase())) return details;
  return [ink, details].filter(Boolean).join(" — ").slice(0, 500);
}
