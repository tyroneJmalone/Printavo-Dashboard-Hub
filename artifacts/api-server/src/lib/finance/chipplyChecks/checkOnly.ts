import { createHash } from "node:crypto";
import type {
  Address,
  ChecksProvider,
  ChipplyCheckCandidate,
  PayeePick,
  PayeeSuggestion,
  VendorDecision,
} from "./types";
import {
  canonicalJson,
  completeAddress,
  sameAddress,
  sameText,
} from "./engine";

const hash = (data: unknown) =>
  createHash("sha256").update(canonicalJson(data)).digest("hex");
export async function companyKey(provider: ChecksProvider) {
  if (provider.companyKey) return provider.companyKey();
  if (provider.mode !== "sandbox")
    throw new Error("Missing QuickBooks company identity");
  return hash(["sandbox", await provider.companyName()]);
}

// Ignore import timestamps: a new copy of unchanged reports is still the same instruction.
export function sourceEvidence(c: ChipplyCheckCandidate) {
  return hash([
    c.storeId,
    c.eventId,
    c.organizationName,
    c.storeName,
    c.closedAt,
    c.label,
    c.report,
    c.notes,
    c.hasAccountSummary,
    c.partialInstructions,
    c.pendingEmail,
    c.sourceHolds,
    c.priorChecks.filter((p) => p.verified),
  ]);
}
export function suggestionEvidence(
  c: ChipplyCheckCandidate,
  s: PayeeSuggestion,
  key: string,
) {
  return hash([
    sourceEvidence(c),
    key,
    s.vendorId,
    s.displayName,
    s.printOnCheckName,
    s.mailingAddress,
    s.addressText,
  ]);
}
export function linkConflict(
  d: VendorDecision | null | undefined,
  p: PayeePick,
) {
  if (!d) return false;
  return (
    d.kind !== "link" ||
    d.vendorId !== p.vendorId ||
    !sameText(d.displayName, p.displayName) ||
    !sameText(d.printOnCheckName, p.printOnCheckName) ||
    !sameAddress(d.mailingAddress, p.mailingAddress)
  );
}
const states = new Set(
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU AS MP VI AA AE AP".split(
    " ",
  ),
);
export function parseCheckAddress(raw: unknown): Address | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const field = (key: string) =>
    typeof a[key] === "string" ? a[key].trim().replace(/ +/g, " ") : "";
  if (
    Object.entries(a).some(
      ([k, v]) =>
        !["line1", "line2", "city", "state", "postalCode"].includes(k) ||
        (!(k === "line2" && v === null) &&
          (typeof v !== "string" ||
            v.length > 100 ||
            /[\x00-\x1f\x7f]/.test(v))),
    )
  )
    return null;
  const addr = {
    line1: field("line1"),
    line2: field("line2") || null,
    city: field("city"),
    state: field("state").toUpperCase(),
    postalCode: field("postalCode"),
  };
  return completeAddress(addr) &&
    states.has(addr.state) &&
    addr.city.length <= 60 &&
    /[a-z]/i.test(addr.city) &&
    /^(?:\d+[a-z]?(?:-\d+)?\s+.*[a-z]|(?:p\.?\s*o\.?|post office)\s*box\s*\d+[a-z]?$)/i.test(
      addr.line1,
    ) &&
    !/^00000/.test(addr.postalCode)
    ? addr
    : null;
}
