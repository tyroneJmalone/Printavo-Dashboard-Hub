import { createHash, randomBytes } from "node:crypto";

/**
 * Mint Ask pilot — fixed question set and synthetic sample order.
 * Development only. Nothing here is linked to real customers or Printavo.
 */

export type QuestionKey = "garment_color" | "individual_names" | "in_hand_date";
export const QUESTION_KEYS: QuestionKey[] = ["garment_color", "individual_names", "in_hand_date"];

/** Query/form field name for each question (short, readable in links). */
export const FIELD: Record<QuestionKey, string> = { garment_color: "color", individual_names: "names", in_hand_date: "date" };

export interface ChoiceOption { value: string; label: string; hint?: string; swatch?: string; swatchBorder?: string }

export const COLOR_OPTIONS: ChoiceOption[] = [
  { value: "black", label: "Black", swatch: "#151515" },
  { value: "navy", label: "Navy", swatch: "#1f2b48" },
  { value: "heather_gray", label: "Heather Gray", swatch: "#b8bbbf", swatchBorder: "#9a9da1" },
];
export const NAMES_OPTIONS: ChoiceOption[] = [
  { value: "yes", label: "Yes", hint: "Add a name to each shirt" },
  { value: "no", label: "No", hint: "Keep all shirts the same" },
  { value: "undecided", label: "Undecided", hint: "We'll check back with you" },
];

export const QUESTION_TITLE: Record<QuestionKey, string> = {
  garment_color: "Garment color",
  individual_names: "Individual names on the back",
  in_hand_date: "Required in-hand date",
};

export interface SampleOrder {
  contactFirstName: string;
  contactName: string;
  organization: string;
  orderTitle: string;
  quantity: number;
  garment: string;
  decoration: string;
  salesRep: string;
}

/** Fixed synthetic sample — clearly fictional, used for every test record. */
export function syntheticSample(): SampleOrder {
  return {
    contactFirstName: "Jordan",
    contactName: "Jordan Avery (sample)",
    organization: "Harbor Point Rowing Club (sample)",
    orderTitle: "Spring Regatta Team Tees",
    quantity: 48,
    garment: "Bella+Canvas 3001 Unisex Jersey Tee",
    decoration: "1-color screen print · left chest + full back",
    salesRep: "The Mint Printworks team",
  };
}

export const LINK_TTL_DAYS = 14;

export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
/** Tokens are 43 base64url chars; reject anything else before touching the DB. */
export function plausibleToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

/** Today's date in Eastern time as YYYY-MM-DD. */
export function easternToday(now = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}
export function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export const MIN_LEAD_DAYS = 10;
export const MAX_LEAD_DAYS = 180;
export function dateBounds(now = new Date()): { min: string; max: string } {
  const today = easternToday(now);
  return { min: addDays(today, MIN_LEAD_DAYS), max: addDays(today, MAX_LEAD_DAYS) };
}

export function formatDate(ymd: string): string {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "long", day: "numeric", year: "numeric" });
}

/** Normalize one raw value; returns null when absent or invalid. */
export function parseAnswer(key: QuestionKey, raw: unknown, now = new Date()): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v) return null;
  if (key === "garment_color") return COLOR_OPTIONS.some((o) => o.value === v) ? v : null;
  if (key === "individual_names") return NAMES_OPTIONS.some((o) => o.value === v) ? v : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T12:00:00Z`))) return null;
  const { min, max } = dateBounds(now);
  return v >= min && v <= max ? v : null;
}

/** Explains why a provided date was rejected (for the response page). */
export function dateProblem(raw: unknown, now = new Date()): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  if (parseAnswer("in_hand_date", raw, now)) return null;
  const { min, max } = dateBounds(now);
  return `Please choose a date between ${formatDate(min)} and ${formatDate(max)}.`;
}

export function answerLabel(key: QuestionKey, value: string): string {
  if (key === "garment_color") return COLOR_OPTIONS.find((o) => o.value === value)?.label ?? value;
  if (key === "individual_names") return NAMES_OPTIONS.find((o) => o.value === value)?.label ?? value;
  return formatDate(value);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
