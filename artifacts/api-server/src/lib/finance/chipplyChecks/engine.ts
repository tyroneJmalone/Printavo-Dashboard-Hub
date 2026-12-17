import { createHash } from "node:crypto";
import type {
  Address, CheckPayee, ChecksProvider, ChipplyCheckCandidate, DraftOverride, EditableField, Hold, PayeeSuggestion, PayoutDraft, ProviderVendor, Review, SourceDescription, VendorCandidate, VendorNearMiss,
  VendorDecision, VendorPlan,
} from "./types";
import { EDITABLE_FIELDS } from "./types";

// ---------- money (integer cents; never floats) ----------
export function toCents(value: string): number | null {
  const m = /^(-)?(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "0").padEnd(2, "0"));
  return m[1] ? -cents : cents;
}
export function fromCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

// ---------- comparisons ----------
const squash = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
/** Printed names must match exactly apart from surrounding/repeated whitespace. */
export function sameText(a: string | null | undefined, b: string | null | undefined) { return squash(a) === squash(b); }
export function sameAddress(a: Address | null | undefined, b: Address | null | undefined): boolean {
  if (!a || !b) return false;
  const up = (v: string | null | undefined) => squash(v).toUpperCase();
  const zip = (v: string) => squash(v).replace(/\s/g, "");
  return up(a.line1) === up(b.line1) && up(a.line2) === up(b.line2) && up(a.city) === up(b.city) &&
    up(a.state) === up(b.state) && zip(a.postalCode) === zip(b.postalCode);
}
export function completeAddress(a: Address | null | undefined): a is Address {
  return !!a && !!squash(a.line1) && !!squash(a.city) && /^[A-Za-z]{2}$/.test(squash(a.state)) &&
    /^\d{5}(?:-\d{4})?$/.test(squash(a.postalCode));
}
export function formatAddress(a: Address): string {
  return [a.line1, a.line2, `${a.city}, ${a.state} ${a.postalCode}`].filter(v => squash(v)).map(squash).join(", ");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
export function draftHash(draft: PayoutDraft): string {
  return createHash("sha256").update(canonical(draft)).digest("hex");
}

const hold = (code: string, message: string, vendor?: Hold["vendor"]): Hold => (vendor ? { code, message, vendor } : { code, message });

/**
 * Source-only evaluation: amount, payee and accounts from the candidate.
 * Chipply notes are primary; a verified prior check to the same organization
 * is the only fallback when notes are incomplete.
 */
export function buildDraft(c: ChipplyCheckCandidate, accounts: SourceDescription["accounts"]): { draft: PayoutDraft | null; holds: Hold[] } {
  const holds: Hold[] = [];
  if (c.label !== "check_ready") holds.push(hold("not_labeled", "This store is not ready for a check: upload its Account Summary (older SalesReport stores need “Check status: ready” in Notes), or remove a “Check status: hold” Notes line."));
  if (c.recordedPayout) holds.push(hold("existing_recorded_payout", `A payout is already recorded for this store (${c.recordedPayout.reference}).`));

  let amountCents: number | null = null;
  let feeCents = 0;
  const r = c.report;
  let addressConfirmationToken: string | undefined;
  if (c.payeePick?.pendingName && !c.sourceHolds?.some(h => h.nameOnly && h.fragment === c.payeePick?.pendingName)) {
    holds.push(hold("payee_instructions_changed", "The Account Summary instructions changed after this selection. Clear the pick and review the updated payee."));
  }
  for (const h of c.sourceHolds ?? []) {
    const picked = c.payeePick;
    if (h.code === "profit_check_note_problem" && h.fragment && picked && !c.notes && !c.partialInstructions &&
        !c.pendingEmail && !c.priorChecks.some(p => p.verified) && completeAddress(picked.mailingAddress)) {
      const street = squash(picked.mailingAddress.line1).toLowerCase();
      const fragment = squash(h.fragment).toLowerCase();
      // Accept exact street lines or a final abbreviated direction/suffix, not arbitrary prefixes.
      const expanded = fragment.replace(/ (w|e|s|n|st|rd|ave|dr|ln)\.?$/, (_, word: string) =>
        " " + ({ w:"west", e:"east", s:"south", n:"north", st:"street", rd:"road", ave:"avenue", dr:"drive", ln:"lane" } as Record<string,string>)[word]);
      if ((!picked.pendingName || (h.nameOnly && h.fragment === picked.pendingName)) &&
          (h.nameOnly ? compatiblePayeeName(fragment, picked) : street === fragment || street === expanded)) {
        const { addressConfirmation, ...identity } = picked;
        const token = createHash("sha256").update(canonicalJson([c.storeId,c.eventId,c.organizationName,c.report,h.fragment,identity])).digest("hex");
        if (addressConfirmation?.token === token) { addressConfirmationToken = token; continue; }
        holds.push({ ...h, confirmationToken: token, message: `Account Summary lists only “${h.fragment}”. Compare the QuickBooks printed name and mailing address before confirming.` });
        continue;
      }
    }
    holds.push(h);
  }
  if (!r) holds.push(hold("report_missing", "No Chipply report is attached. Upload the store's Data Export and its Account Summary PDF on the store page."));
  // Tyler (2026-12-11): "Complete" on the store means ready to run; no Complete date is needed.
  // A source hold already explains why completion could not be confirmed; don't add a vaguer one.
  else if (r.status !== "finalized" && !(c.sourceHolds ?? []).length) holds.push(hold("report_not_finalized", "The Chipply store is not marked Complete."));
  if (r) {
    const gross = toCents(r.fundraisingTotal);
    let feeUnknown = false;
    for (const fee of r.orgFees) {
      const cents = toCents(fee.amount);
      if (cents === null || cents < 0) { feeUnknown = true; holds.push(hold("org_fee_invalid", `Organization fee "${fee.description}" is not a valid amount.`)); }
      else if (!fee.verified) holds.push(hold("org_fee_unverified", `Organization fee "${fee.description}" is not verified, so it cannot be deducted.`));
      else feeCents += cents;
    }
    if (gross === null) holds.push(hold("amount_invalid", "The fundraising total is not a valid amount."));
    else if (feeUnknown) { /* unknown fee: no payout amount is computed, never the gross */ }
    else {
      amountCents = gross - feeCents;
      if (amountCents <= 0) holds.push(hold("amount_not_positive", "The payout after verified organization fees is not positive."));
    }
  }

  // Payee: notes first; a verified prior check only when notes are incomplete.
  const n = c.notes;
  const notesComplete = !!n && !!squash(n.payeeName) && completeAddress(n.mailingAddress);
  const verifiedPrior = c.priorChecks.filter(p => p.verified);
  let payee: { payeeName: string; printOnCheckName: string; mailingAddress: Address; source: PayoutDraft["payeeSource"] } | null = null;
  // An admin's pick from QuickBooks check history: only used when nothing else names the payee,
  // and any later source that disagrees with it holds instead of silently replacing it.
  const pick = c.payeePick ?? null;
  const pickDisagrees = (who: string, printOn: string, addr: Address) => {
    if (pick && (!sameText(pick.printOnCheckName, printOn) || !sameAddress(pick.mailingAddress, addr))) {
      holds.push(hold("payee_pick_superseded", `${who} now names a payee (“${printOn}”) that differs from the QuickBooks payee an admin picked earlier (“${pick.printOnCheckName}”). Check which is right, then clear the pick or fix the source.`));
    }
  };
  if (notesComplete) {
    payee = { payeeName: squash(n!.payeeName), printOnCheckName: squash(n!.printOnCheckName) || squash(n!.payeeName),
      mailingAddress: n!.mailingAddress!, source: "chipply_notes" };
    for (const p of verifiedPrior) {
      if (!sameText(p.printOnCheckName, payee.printOnCheckName) || !sameAddress(p.mailingAddress, payee.mailingAddress)) {
        holds.push(hold("prior_check_mismatch", `Chipply notes disagree with verified prior check ${p.reference} on the printed name or address.`));
      }
    }
    pickDisagrees("Chipply", payee.printOnCheckName, payee.mailingAddress);
  } else if (verifiedPrior.length === 0 && pick) {
    // Chipply named a payee but no full address: the pick must still be that payee.
    if (squash(n?.payeeName) && !sameText(n!.payeeName, pick.displayName) && !sameText(n!.payeeName, pick.printOnCheckName)) {
      holds.push(hold("payee_pick_superseded", `Chipply now names the payee “${squash(n!.payeeName)}”, which differs from the QuickBooks payee an admin picked earlier (“${pick.printOnCheckName}”). Check which is right, then clear the pick or complete the Chipply payee details.`));
    }
    payee = { payeeName: squash(pick.displayName), printOnCheckName: squash(pick.printOnCheckName), mailingAddress: pick.mailingAddress, source: "qb_check_history" };
  } else if (verifiedPrior.length === 0) {
    holds.push(hold("missing_notes_no_verified_prior_check",
      "Chipply notes are missing the payee or a complete mailing address, and there is no verified prior check to this organization."));
  } else {
    const first = verifiedPrior[0];
    const agree = verifiedPrior.every(p => sameText(p.printOnCheckName, first.printOnCheckName) && sameAddress(p.mailingAddress, first.mailingAddress));
    if (!agree) holds.push(hold("prior_check_ambiguous", "Verified prior checks to this organization disagree on the printed name or address."));
    else {
      payee = { payeeName: squash(first.payeeName), printOnCheckName: squash(first.printOnCheckName), mailingAddress: first.mailingAddress, source: "verified_prior_check" };
      pickDisagrees("A verified prior check", payee.printOnCheckName, payee.mailingAddress);
    }
  }

  if (!squash(accounts.bankAccountName) || !squash(accounts.expenseAccountName)) {
    holds.push(hold("accounts_missing", "Bank and expense account names are not configured."));
  }

  if (!payee || amountCents === null || amountCents <= 0 || !r) return { draft: null, holds };
  const draft: PayoutDraft = {
    storeId: c.storeId, eventId: c.eventId, storeName: c.storeName, organizationName: c.organizationName,
    reportFinalizedAt: r.finalizedAt, fundraisingTotal: fromCents(toCents(r.fundraisingTotal)!),
    orgFeesDeducted: fromCents(feeCents), cardFeesNotDeducted: fromCents(toCents(r.cardFees) ?? 0),
    amount: fromCents(amountCents), payeeName: payee.payeeName, printOnCheckName: payee.printOnCheckName,
    mailingAddress: {
      line1: squash(payee.mailingAddress.line1), line2: squash(payee.mailingAddress.line2) || null,
      city: squash(payee.mailingAddress.city), state: squash(payee.mailingAddress.state).toUpperCase(),
      postalCode: squash(payee.mailingAddress.postalCode),
    },
    payeeSource: payee.source,
    ...(addressConfirmationToken ? { addressConfirmationToken } : {}),
    bankAccountName: squash(accounts.bankAccountName), expenseAccountName: squash(accounts.expenseAccountName),
    memo: DEFAULT_CHECK_MEMO,
    sourceLinks: c.sourceLinks,
  };
  return { draft, holds };
}

/** Hub-side duplicates: another store with the same Chipply event, or an existing Hub check for this store. */
export function duplicateHolds(c: ChipplyCheckCandidate, all: ChipplyCheckCandidate[], reviews: Review[]): Hold[] {
  const holds: Hold[] = [];
  if (c.eventId && all.some(o => o.storeId !== c.storeId && o.eventId === c.eventId)) {
    holds.push(hold("duplicate_event", `Another store uses Chipply event #${c.eventId}.`));
  }
  const othersWithCheck = reviews.filter(r => r.check && r.storeId !== c.storeId && c.eventId && r.draft?.eventId === c.eventId);
  if (othersWithCheck.length) holds.push(hold("duplicate_check", "A Hub check already exists for this Chipply event."));
  return holds;
}

export interface ProviderFindings {
  vendorPlan: VendorPlan;
  /** Possible existing vendors (same address, no exact name match). Empty when an exact match exists. */
  vendorCandidates: VendorCandidate[];
  /** Vendors whose name points at the payee but whose address differs (information only). */
  vendorNearMisses: VendorNearMiss[];
  bankAccountId: string | null;
  expenseAccountId: string | null;
  companyName: string | null;
  holds: Hold[];
}

// ---------- possible existing vendors (suggestions only; an admin must choose) ----------
const INITIAL_SKIP = new Set(["for", "the", "of", "and", "at", "a", "an", "in", "on"]);
const words = (s: string) => squash(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
/** Initials of a name, with and without short joining words: "Gate City Charter School for the Arts" → GCCSA, GCCSFTA. */
export function nameInitials(name: string): string[] {
  const w = words(name);
  if (w.length < 2) return [];
  return [...new Set([w.filter(x => !INITIAL_SKIP.has(x)).map(x => x[0]).join(""), w.map(x => x[0]).join("")])].filter(x => x.length >= 2);
}
const looseSame = (a: string, b: string) => words(a).join(" ") === words(b).join(" ");
/** True when `needle` appears as whole word(s) inside `hay` (case and punctuation ignored). */
export function containsWords(hay: string, needle: string): boolean {
  const n = words(needle).join(" ");
  if (n.replace(/ /g, "").length < 3) return false;
  return ` ${words(hay).join(" ")} `.includes(` ${n} `);
}

const ADDR_WORDS: Record<string, string> = {
  drive: "dr", street: "st", road: "rd", avenue: "ave", av: "ave", lane: "ln", boulevard: "blvd", court: "ct", place: "pl",
  parkway: "pkwy", highway: "hwy", circle: "cir", terrace: "ter", square: "sq", turnpike: "tpke", north: "n", south: "s",
  east: "e", west: "w", suite: "ste", apartment: "apt", building: "bldg", floor: "fl",
};
const addrNorm = (s: string) => words(s.replace(/\bp\.?\s*o\.?\s*box\b/gi, "po box").replace(/\bpost office box\b/gi, "po box"))
  .map(w => ADDR_WORDS[w] ?? w).join(" ").replace(/\bnew hampshire\b/g, "nh");
const hasPhrase = (hay: string, needle: string) => !!needle && ` ${hay} `.includes(` ${needle} `);
export function partialAddressFits(addr: Address, s: PayeeSuggestion) {
  const partial = s.mailingAddress;
  if (partial) {
    for (const k of ["city","state","postalCode"] as const) {
      if (partial[k] && addrNorm(partial[k]) !== addrNorm(addr[k])) return false;
    }
  }
  const allowed = [addr.line1,addr.line2,addr.city,addr.state,addr.postalCode,s.displayName,s.printOnCheckName,s.companyName].filter(Boolean).map(x=>addrNorm(x!));
  const lines = [partial?.line1,partial?.line2,...(s.addressText??"").split(",")];
  return lines.every(line => !line?.trim() || allowed.includes(addrNorm(line)) || addrNorm(line)===addrNorm(`${addr.state} ${addr.postalCode}`));
}
// A check-only destination must not acquire a different apartment, attention
// line or ZIP extension on readback. Allow QuickBooks to prepend the payee.
export function checkOnlyDestinationMatches(d: PayoutDraft, chk: import("./types").ProviderCheck) {
  const raw = chk.remitText || (chk.remitTo && formatAddress(chk.remitTo));
  if (!raw) return false;
  const destination = formatAddress(d.mailingAddress);
  return [destination, `${d.printOnCheckName}, ${destination}`, `${d.payeeName}, ${destination}`]
    .some(candidate => addrNorm(candidate) === addrNorm(raw));
}

/**
 * Same mailing address, tolerant of how QuickBooks stores it: the name on line 1,
 * "Drive" vs "Dr", punctuation, ZIP+4. Street, city, state and 5-digit ZIP must all be present.
 */
export function sameMailingAddress(draftAddr: Address, v: ProviderVendor): boolean {
  if (v.billAddr && sameAddress(v.billAddr, draftAddr)) return true;
  const raw = v.addressText ?? (v.billAddr ? formatAddress(v.billAddr) : "");
  if (!raw) return false;
  const hay = addrNorm(raw);
  const zip5 = squash(draftAddr.postalCode).slice(0, 5);
  return hasPhrase(hay, addrNorm(draftAddr.line1)) && (!squash(draftAddr.line2) || hasPhrase(hay, addrNorm(draftAddr.line2 ?? "")))
    && hasPhrase(hay, addrNorm(draftAddr.city)) && hasPhrase(hay, addrNorm(draftAddr.state)) && /^\d{5}$/.test(zip5) && new RegExp(`(^|\\D)${zip5}(\\D|$)`).test(raw);
}

/**
 * Vendors that may already be this payee under another name. Required: active and the
 * exact mailing address. Name evidence is listed for the admin but never decides on its own.
 */
export function vendorCandidates(draft: PayoutDraft, vendors: ProviderVendor[], related: Array<{ label: string; value: string }> = []): VendorCandidate[] {
  return vendorSuggestions(draft, vendors, related).candidates;
}

/** Candidates (same address) plus name-only near misses (different address, never selectable). */
export function vendorSuggestions(draft: PayoutDraft, vendors: ProviderVendor[], related: Array<{ label: string; value: string }> = []) {
  const initials = nameInitials(draft.payeeName);
  const evidence = [{ label: "Chipply store name", value: draft.storeName }, ...(draft.organizationName ? [{ label: "Chipply organization", value: draft.organizationName }] : []), ...related];
  const out: VendorCandidate[] = [];
  const near: VendorNearMiss[] = [];
  for (const v of vendors) {
    if (!v.active) continue;
    const nameReasons: string[] = [];
    const names = [v.displayName, v.companyName ?? "", v.printOnCheckName ?? ""].filter(Boolean);
    if (v.companyName && looseSame(v.companyName, draft.payeeName)) nameReasons.push(`Its Company field is "${v.companyName}", the payee's name`);
    if (v.printOnCheckName && looseSame(v.printOnCheckName, draft.payeeName)) nameReasons.push(`It prints "${v.printOnCheckName}", the payee's name`);
    if (looseSame(v.displayName, draft.payeeName)) nameReasons.push(`Its name matches the payee apart from capitals or punctuation`);
    if (initials.some(i => words(v.displayName).join("") === i)) nameReasons.push(`"${v.displayName}" is the payee's initials`);
    const seen = new Set<string>();
    for (const e of evidence) {
      if (seen.has(e.label)) continue;
      const hit = names.find(n => containsWords(e.value, n));
      if (hit) { seen.add(e.label); nameReasons.push(`"${hit}" appears in the ${e.label.toLowerCase()} ("${e.value.slice(0, 80)}")`); }
    }
    const addressText = v.addressText ?? (v.billAddr ? formatAddress(v.billAddr) : "");
    if (sameMailingAddress(draft.mailingAddress, v)) {
      out.push({ id: v.id, displayName: v.displayName, companyName: v.companyName ?? null, printOnCheckName: v.printOnCheckName ?? v.displayName,
        billAddr: v.billAddr ?? draft.mailingAddress, addressText, reasons: ["Same mailing address as the payee", ...nameReasons] });
    } else if (nameReasons.length) {
      near.push({ id: v.id, displayName: v.displayName, addressText: addressText || "No address on file", reasons: nameReasons });
    }
  }
  const rank = <T extends { reasons: string[]; displayName: string }>(a: T, b: T) => b.reasons.length - a.reasons.length || a.displayName.localeCompare(b.displayName);
  return { candidates: out.sort(rank).slice(0, 10), nearMisses: near.sort(rank).slice(0, 5) };
}

// ---------- payee lookup from QuickBooks check history (suggestions only; an admin must pick) ----------
/** How far back the on-demand payee lookup reads QuickBooks checks. */
export const PAYEE_LOOKUP_YEARS = 3;
export function payeeLookupSince(now: Date = new Date()): string {
  const d = new Date(now); d.setUTCFullYear(d.getUTCFullYear() - PAYEE_LOOKUP_YEARS);
  return d.toISOString().slice(0, 10);
}
/** Words common to many organization names: they count a little but never match on their own. */
const COMMON_NAME_WORDS = new Set([
  "the", "of", "and", "for", "at", "a", "an", "in", "on", "inc", "llc", "co", "company", "corp", "group", "org", "organization",
  "school", "schools", "high", "middle", "elementary", "academy", "charter", "district", "regional", "public", "club", "clubs", "booster", "boosters",
  "team", "teams", "association", "assoc", "foundation", "league", "youth", "pto", "pta", "parents", "parent", "friends",
  "sports", "athletic", "athletics", "soccer", "hockey", "lacrosse", "baseball", "softball", "basketball", "football", "volleyball",
  "swim", "swimming", "track", "tennis", "golf", "wrestling", "cheer", "dance", "band", "chorus", "theater", "theatre", "music",
  "store", "shop", "merch", "apparel", "spirit", "wear", "gear", "online", "fundraiser", "fundraising", "fall", "spring", "summer", "winter",
  "new", "nh", "ma", "me", "vt", "fc", "sc", "united", "city", "town", "county", "st", "saint", "north", "south", "east", "west",
]);
const distinctive = (w: string) => w.length >= 3 && !COMMON_NAME_WORDS.has(w) && !/^\d+$/.test(w);

// A name fragment can invite a comparison, never authorize a payment.
// Require whole leading words in BOTH the vendor and printed names.
export function compatiblePayeeName(fragment: string, vendor: Pick<PayeeSuggestion, "displayName" | "printOnCheckName">) {
  const name = squash(fragment).toLowerCase();
  if (!words(name).some(distinctive)) return false;
  return [vendor.displayName, vendor.printOnCheckName].every(value => {
    const full = squash(value).toLowerCase();
    return full === name || (name.split(" ").length >= 2 && full.startsWith(name + " "));
  });
}

/**
 * Rank vendors paid by check before against this store's names (organization, store, Printavo
 * customer and invoice names). A suggestion needs a shared distinctive word or matching initials;
 * the admin sees why each one was suggested and chooses. Nothing here decides the payee.
 */
export function rankPayeeSuggestions(c: Pick<ChipplyCheckCandidate, "organizationName" | "storeName" | "relatedNames">,
  payees: CheckPayee[], vendors: ProviderVendor[], limit = 8): PayeeSuggestion[] {
  const evidence = [
    ...(c.organizationName ? [{ label: "Chipply organization", value: c.organizationName }] : []),
    { label: "Chipply store name", value: c.storeName },
    ...(c.relatedNames ?? []),
  ].filter(e => squash(e.value));
  const byId = new Map(vendors.filter(v => v.active).map(v => [v.id, v]));
  const out: PayeeSuggestion[] = [];
  for (const p of payees) {
    const v = byId.get(p.vendorId);
    if (!v || !p.checks.length) continue;
    const names = [...new Set([v.displayName, v.printOnCheckName ?? "", v.companyName ?? ""].filter(x => squash(x)))];
    const vendorWords = new Set(names.flatMap(words));
    const vendorInitials = new Set(names.map(n => words(n).join("")).filter(x => x.length >= 2));
    let score = 0; const reasons: string[] = []; const counted = new Set<string>();
    for (const e of evidence) {
      const shared = [...new Set(words(e.value))].filter(w => vendorWords.has(w) && w.length >= 2);
      const strong = shared.filter(distinctive);
      const initials = nameInitials(e.value).find(i => vendorInitials.has(i));
      if (!strong.length && !initials) continue;
      for (const w of shared) if (!counted.has(w)) { counted.add(w); score += distinctive(w) ? 3 : 1; }
      if (initials && !counted.has(`#${initials}`)) { counted.add(`#${initials}`); score += 3; }
      if (looseSame(e.value, v.displayName) || (v.printOnCheckName && looseSame(e.value, v.printOnCheckName))) score += 4;
      reasons.push(initials && !strong.length
        ? `"${v.displayName}" is the initials of the ${e.label.toLowerCase()} ("${e.value.slice(0, 80)}")`
        : `Shares ${strong.map(w => `"${w}"`).join(", ")} with the ${e.label.toLowerCase()} ("${e.value.slice(0, 80)}")`);
    }
    if (!reasons.length) continue;
    const checks = [...p.checks].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    const addr = v.billAddr ?? null;
    out.push({ vendorId: v.id, displayName: v.displayName, companyName: v.companyName ?? null, printOnCheckName: v.printOnCheckName ?? v.displayName,
      mailingAddress: addr, addressText: v.addressText ?? (addr ? formatAddress(addr) : null), addressComplete: completeAddress(addr),
      checkCount: checks.length, recentChecks: checks.slice(0, 3), score, reasons: reasons.slice(0, 4) });
  }
  return out.sort((a, b) => b.score - a.score || (b.recentChecks[0]?.date ?? "").localeCompare(a.recentChecks[0]?.date ?? "") || a.displayName.localeCompare(b.displayName))
    .slice(0, limit);
}

/**
 * How far back QuickBooks is searched for an earlier payout. Stores are paid only after they
 * close, so a payment for this store can only be recent (Tyler, Dec 2026: 30 days is enough).
 */
export const PAYOUT_LOOKBACK_DAYS = 30;
export function payoutLookbackSince(now: Date = new Date()): string {
  return new Date(now.getTime() - PAYOUT_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
}
/** Earliest of the lookback start and an optional approval date (a Hub check can't predate its approval). */
export function markerLookbackSince(now: Date, approvedAt?: string | null): string {
  const a = payoutLookbackSince(now), b = approvedAt?.slice(0, 10);
  return b && b < a ? b : a;
}

/**
 * What differs between a check read back from QuickBooks and what was approved (empty = matches).
 * The remit-to address is compared tolerantly: QuickBooks puts the payee name on line 1.
 */
export function checkReadbackProblems(chk: import("./types").ProviderCheck | null,
  want: { amount: string; vendorId: string; bankAccountId: string; address: Address }): string[] {
  if (!chk) return ["the check could not be read back"];
  const out: string[] = [];
  if (chk.paymentType !== "Check") out.push(`payment type is "${chk.paymentType}"`);
  if (chk.printStatus !== "NeedToPrint") out.push(`print status is "${chk.printStatus ?? "none"}", not Print Later`);
  if (chk.totalAmt !== want.amount) out.push(`amount is ${chk.totalAmt}, approved ${want.amount}`);
  if (chk.vendorId !== want.vendorId) out.push(`payee is vendor ${chk.vendorId ?? "none"}, approved ${want.vendorId}`);
  if (chk.bankAccountId !== want.bankAccountId) out.push(`bank account is ${chk.bankAccountId ?? "none"}, approved ${want.bankAccountId}`);
  if ((chk.remitTo || chk.remitText) && !sameMailingAddress(want.address, { id: chk.id, displayName: "", printOnCheckName: null, active: true,
    billAddr: chk.remitTo, addressText: chk.remitText ?? null })) {
    out.push(`address reads "${chk.remitText ?? (chk.remitTo ? formatAddress(chk.remitTo) : "")}", approved "${formatAddress(want.address)}"`);
  }
  return out;
}

/** Default printed memo on every fundraiser check (Tyler, Dec 2026). Staff can still edit it per draft. */
export const DEFAULT_CHECK_MEMO = "Merch Fundraiser Proceeds - Nice Work!";

/**
 * Key-order-independent JSON. Stored reviews live in JSONB, which reorders object keys,
 * so values read back from the database must never be compared with plain JSON.stringify.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).filter(k => rec[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

/** The vendor's address exactly as QuickBooks holds it, for binding an address acceptance. */
export function vendorAddressSnapshot(v: ProviderVendor): string {
  return canonicalJson({ billAddr: v.billAddr ?? null, addressText: v.addressText ?? null });
}

/** A saved vendor decision still applies only to the payee name and address it was made for. */
export function decisionFits(decision: VendorDecision, draft: PayoutDraft): boolean {
  return sameText(decision.payeeName, draft.payeeName) && sameAddress(decision.mailingAddress, draft.mailingAddress);
}

export function vendorMatches(v: ProviderVendor, d: PayoutDraft): boolean {
  // Address uses the same tolerant comparison as a chosen vendor: QuickBooks often keeps the name on line 1.
  return v.active && sameText(v.displayName, d.payeeName) && sameText(v.printOnCheckName ?? v.displayName, d.printOnCheckName) &&
    sameMailingAddress(d.mailingAddress, v);
}

/** Provider lookups: vendor reuse/creation, accounts, open bills and recorded payouts. Reads only. */
export async function providerFindings(draft: PayoutDraft, provider: ChecksProvider | null,
  opts: { ownPaymentMarker?: string; pinnedAccounts?: { bankAccountId: string; expenseAccountId: string } | null;
    checkOnlyPick?: import("./types").PayeePick; vendorDecision?: VendorDecision | null; relatedNames?: Array<{ label: string; value: string }>; now?: Date; pickedVendorId?: string | null } = {}): Promise<ProviderFindings> {
  const where = provider?.mode === "production" ? "QuickBooks company" : "sandbox company";
  const out: ProviderFindings = { vendorPlan: { kind: "unavailable", reason: provider ? "" : "QuickBooks is not connected" }, vendorCandidates: [], vendorNearMisses: [], bankAccountId: null, expenseAccountId: null, companyName: null, holds: [] };
  if (!provider) return out;
  out.companyName = await provider.companyName();

  const accounts = async (name: string, wantBank: boolean) => {
    const found = (await provider.findAccountsByName(name)).filter(a => a.active && sameText(a.name, name));
    const typed = found.filter(a => (a.accountType === "Bank") === wantBank);
    if (typed.length === 1) return typed[0].id;
    out.holds.push(hold(typed.length ? "account_ambiguous" : "account_missing",
      `${wantBank ? "Bank" : "Expense"} account "${name}" ${typed.length ? "matches more than one account" : "was not found"} in the ${where}.`));
    return null;
  };
  out.bankAccountId = await accounts(draft.bankAccountName, true);
  out.expenseAccountId = await accounts(draft.expenseAccountName, false);
  // Production: the accounts chosen in settings are pinned by id, so a renamed or
  // re-created account with the same name can never be used silently.
  const pin = opts.pinnedAccounts;
  if (pin && ((out.bankAccountId && out.bankAccountId !== pin.bankAccountId) || (out.expenseAccountId && out.expenseAccountId !== pin.expenseAccountId))) {
    out.holds.push(hold("account_changed", "The bank or expense account in QuickBooks no longer matches the one chosen in settings. Choose the accounts again."));
    out.bankAccountId = null; out.expenseAccountId = null;
  }

  /** Reuse checks for an existing vendor: open bills and payouts already recorded. */
  const reuseChecks = async (vendorId: string) => {
    const bills = await provider.findOpenBills(vendorId);
    if (bills.length) out.holds.push(hold("open_bill", `Vendor has ${bills.length} open bill(s) in the ${where}.`));
    const since = payoutLookbackSince(opts.now ?? new Date());
    const payments = (await provider.findPaymentsToVendorSince(vendorId, since))
      .filter(p => !opts.ownPaymentMarker || !(p.privateNote ?? "").includes(opts.ownPaymentMarker));
    if (payments.length) out.holds.push(hold("existing_recorded_payout", `A payment to this vendor is already recorded in the last ${PAYOUT_LOOKBACK_DAYS} days (since ${since}).`));
  };

  const vendors = (await provider.findVendorsByDisplayName(draft.payeeName)).filter(v => v.active);
  const manual = opts.checkOnlyPick;
  if (manual?.checkOnly) {
    const v = await provider.getVendor(manual.vendorId);
    const problem = !v?.active || v.id !== manual.vendorId ? "The selected vendor is inactive or unavailable."
      : vendors.some(other => other.id !== v.id) || vendors.length > 1 ? "Another vendor matches the selected name."
      : !sameText(v.displayName, manual.displayName) || !sameText(v.printOnCheckName ?? v.displayName, manual.printOnCheckName) ? "The vendor or printed name changed."
      : vendorAddressSnapshot(v) !== manual.checkOnly.vendorSnapshot || completeAddress(v.billAddr) ? "The QuickBooks address changed."
      : draft.payeeSource !== "qb_check_history" || !sameAddress(manual.mailingAddress,draft.mailingAddress) ||
        !sameText(draft.payeeName,manual.displayName) || !sameText(draft.printOnCheckName,manual.printOnCheckName) ? "The draft no longer matches the confirmed payee and address." : null;
    if (problem) {
      out.vendorPlan = {kind:"unavailable",reason:problem};
      out.holds.push(hold("vendor_changed", `${problem} Undo the check-only address and review the payee again.`));
    } else {
      out.vendorPlan = {kind:"reuse",vendorId:manual.vendorId,displayName:manual.displayName};
      await reuseChecks(manual.vendorId);
    }
    return out;
  }
  // Drafts collapse whitespace; a literal DisplayName query can miss the selected
  // vendor. Never substitute a same-address vendor or override a conflicting hit.
  if (!vendors.length && draft.payeeSource === "qb_check_history" && opts.pickedVendorId) {
    const picked = await provider.getVendor(opts.pickedVendorId);
    if (!picked?.active || picked.id !== opts.pickedVendorId || !sameText(picked.displayName, draft.payeeName)) {
      out.holds.push(hold("payee_pick_vendor_changed", "The selected QuickBooks vendor is missing, inactive, or renamed. Review the payee and search again."));
      out.vendorPlan = { kind: "unavailable", reason: "Picked vendor changed" };
      return out;
    }
    vendors.push(picked); // Same printed-name, address, bill and duplicate checks below.
  }
  const addressAcceptance = opts.vendorDecision?.kind === "accept_draft_address" ? opts.vendorDecision : null;
  const decision = vendors.length === 0 && !addressAcceptance ? opts.vendorDecision ?? null : null;
  const fits = !!decision && decisionFits(decision, draft);
  if (decision && !fits) {
    out.holds.push(hold("vendor_choice_stale", "The payee name or mailing address changed after an admin chose the vendor. Choose the vendor again."));
  }
  if (vendors.length === 0 && fits && decision!.kind === "link") {
    const v = await provider.getVendor(decision!.vendorId);
    if (!v || !v.active || !sameMailingAddress(draft.mailingAddress, v)) {
      out.holds.push(hold("linked_vendor_changed", `The chosen ${provider.mode === "production" ? "QuickBooks" : "sandbox"} vendor "${decision!.displayName}" is inactive, missing, or no longer has the payee's mailing address. Choose the vendor again.`));
      out.vendorPlan = { kind: "unavailable", reason: "Chosen vendor changed" };
    } else {
      out.vendorPlan = { kind: "reuse", vendorId: v.id, displayName: v.displayName, printsAs: v.printOnCheckName ?? v.displayName };
      await reuseChecks(v.id);
    }
    return out;
  }
  if (vendors.length === 0 && provider.listActiveVendors) {
    const found = vendorSuggestions(draft, await provider.listActiveVendors(), opts.relatedNames);
    out.vendorCandidates = found.candidates; out.vendorNearMisses = found.nearMisses;
    const dismissed = fits && decision!.kind === "create_new" && out.vendorCandidates.every(c => decision!.kind === "create_new" && decision!.candidateIds.includes(c.id));
    if (out.vendorCandidates.length && !dismissed) {
      out.holds.push(hold("possible_existing_vendor", `No vendor is named exactly "${draft.payeeName}", but ${out.vendorCandidates.length === 1 ? `vendor "${out.vendorCandidates[0].displayName}" has` : `${out.vendorCandidates.length} vendors have`} the same mailing address. Choose an existing vendor, or confirm a new one is needed.`));
    }
  }
  if (vendors.length > 1) {
    out.holds.push(hold("vendor_ambiguous", `More than one ${provider.mode === "production" ? "QuickBooks" : "sandbox"} vendor is named "${draft.payeeName}".`));
    out.vendorPlan = { kind: "unavailable", reason: "Ambiguous vendor" };
  } else if (vendors.length === 1 && draft.payeeSource === "qb_check_history" && opts.pickedVendorId && vendors[0].id !== opts.pickedVendorId) {
    out.holds.push(hold("payee_pick_vendor_changed", `The vendor named "${draft.payeeName}" is no longer the one an admin picked from check history. Look up past payees and pick again.`));
    out.vendorPlan = { kind: "unavailable", reason: "Picked vendor changed" };
  } else if (vendors.length === 1) {
    const v = vendors[0];
    const nameDiffers = !sameText(v.printOnCheckName ?? v.displayName, draft.printOnCheckName);
    const addrDiffers = !sameMailingAddress(draft.mailingAddress, v);
    // Admin accepted the draft's address for this check only (payee name and printed name agree).
    const accepted = !!addressAcceptance && addressAcceptance.vendorId === v.id && decisionFits(addressAcceptance, draft)
      && sameText(v.displayName, draft.payeeName) && !nameDiffers && addrDiffers
      && addressAcceptance.vendorAddressText === vendorAddressSnapshot(v);
    if (addressAcceptance && !accepted && addrDiffers && !nameDiffers) {
      out.holds.push(hold("vendor_choice_stale", "The payee, the draft address, or the vendor's address in QuickBooks changed after an admin accepted the draft address. Accept it again or choose another option."));
    }
    if (accepted) {
      out.vendorPlan = { kind: "reuse", vendorId: v.id, displayName: v.displayName };
      await reuseChecks(v.id);
    } else if (!vendorMatches(v, draft)) {
      const what = nameDiffers && addrDiffers ? "printed name and mailing address" : nameDiffers ? "printed name" : "mailing address";
      out.holds.push(hold("vendor_mismatch", `${provider.mode === "production" ? "QuickBooks" : "Sandbox"} vendor "${v.displayName}" has a different ${what} than the draft. Use the vendor's details on this check, or fix the vendor in ${provider.mode === "production" ? "QuickBooks" : "the sandbox"} and re-stage.`,
        { id: v.id, displayName: v.displayName, printOnCheckName: v.printOnCheckName ?? v.displayName, billAddr: v.billAddr, addressText: v.addressText ?? null, nameDiffers, addrDiffers }));
      out.vendorPlan = { kind: "unavailable", reason: "Vendor details differ" };
    } else {
      out.vendorPlan = { kind: "reuse", vendorId: v.id, displayName: v.displayName };
      await reuseChecks(v.id);
    }
  } else if (draft.payeeSource === "chipply_notes" || draft.payeeSource === "staff_override") {
    out.vendorPlan = { kind: "create" };
  } else if (draft.payeeSource === "qb_check_history") {
    out.holds.push(hold("payee_pick_vendor_changed", `The vendor picked from check history ("${draft.payeeName}") is no longer an active vendor under that name. Look up past payees and pick again.`));
    out.vendorPlan = { kind: "unavailable", reason: "Picked vendor missing" };
  } else {
    out.holds.push(hold("prior_check_vendor_missing", `The payee came from a prior check, but no matching ${provider.mode === "production" ? "QuickBooks" : "sandbox"} vendor exists. Complete the Chipply notes first.`));
    out.vendorPlan = { kind: "unavailable", reason: "Vendor missing and notes incomplete" };
  }
  return out;
}

// ---------- staff edits (this draft only) ----------
type Overrides = Partial<Record<EditableField, DraftOverride>>;
const PAYEE_FIELDS: EditableField[] = ["payeeName", "printOnCheckName", "mailingAddress"];

export function sameFieldValue(field: EditableField, a: unknown, b: unknown): boolean {
  if (field === "mailingAddress") return sameAddress(a as Address, b as Address);
  if (field === "amount") return toCents(String(a)) === toCents(String(b));
  return squash(a as string) === squash(b as string);
}

export function activeOverrides(o: Overrides | null | undefined): DraftOverride[] {
  return EDITABLE_FIELDS.map(f => o?.[f]).filter((x): x is DraftOverride => !!x);
}

/**
 * Applies staff edits to the source draft. With no edits the source draft is
 * returned unchanged (same hash). With edits, the hash also pins the source
 * draft, so a source change after approval still invalidates it.
 */
export function applyOverrides(source: PayoutDraft, overrides: Overrides | null | undefined): PayoutDraft {
  const list = activeOverrides(overrides);
  if (!list.length) return source;
  const d: PayoutDraft = structuredClone(source);
  for (const o of list) (d as unknown as Record<string, unknown>)[o.field] = structuredClone(o.value);
  if (list.some(o => PAYEE_FIELDS.includes(o.field))) d.payeeSource = "staff_override";
  if (overrides?.amount) d.amountAdjustment = fromCents(toCents(d.amount)! - toCents(source.amount)!);
  d.editedFields = list.map(o => o.field);
  d.sourceDraftHash = draftHash(source);
  return d;
}

/** Holds that come from the edits themselves, re-checked on every evaluation. */
export function overrideHolds(source: PayoutDraft, overrides: Overrides | null | undefined): Hold[] {
  const holds: Hold[] = [];
  for (const o of activeOverrides(overrides)) {
    if (source.addressConfirmationToken && PAYEE_FIELDS.includes(o.field)) {
      holds.push(hold("confirmed_payee_edited", "Revert payee and address edits to use the confirmed QuickBooks details, or correct the store instructions and re-stage."));
      break;
    }
    const now = (source as unknown as Record<string, unknown>)[o.field];
    // A source that now says exactly what staff typed confirms the edit; only a disagreeing change needs review.
    if (!sameFieldValue(o.field, o.sourceValue, now) && !sameFieldValue(o.field, o.value, now)) {
      holds.push(hold("override_source_changed", `The source ${FIELD_LABEL[o.field].toLowerCase()} changed after it was edited. Review the edit and save it again, or revert it.`));
    }
  }
  const amt = overrides?.amount;
  if (amt) {
    const cents = toCents(String(amt.value));
    if (cents === null || cents <= 0) holds.push(hold("override_amount_invalid", "The edited amount is not a positive amount."));
    else if (cents > toCents(source.fundraisingTotal)!) holds.push(hold("override_amount_above_report", "The edited amount is more than the report's fundraising total."));
  }
  return holds;
}

export const FIELD_LABEL: Record<EditableField, string> = {
  payeeName: "Payee", printOnCheckName: "Printed on check", mailingAddress: "Mailing address", amount: "Check amount", memo: "Memo",
};
