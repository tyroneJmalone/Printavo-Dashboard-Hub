import { createHash } from "node:crypto";
import { PILOT_ALLOWED_DOMAINS, type PageSnapshot } from "./chipplyReportProvider";

/**
 * Fail-closed checks on one fetched Chipply page snapshot. Anything unexpected
 * stops the run; nothing on the page is treated as an instruction, and the
 * close-email amount is never consulted.
 */
export interface Stop { code: StopCode; message: string }
export type StopCode =
  | "login_challenge" | "unapproved_redirect" | "missing_report" | "changed_store" | "not_finalized"
  | "ambiguous" | "provider_policy" | "provider_error" | "session_reuse" | "path_not_verified" | "wrong_account"
  | "search_not_verified" | "selection_review_required";

export interface ReportFacts {
  salesId: string;
  storeName: string;
  reportTitle: string;
  finalizedAt: string | null;
  fundraisingTotal: string;
  /** Organization Fees from the page (0.00 when none). Chipply and card fees are never deducted. */
  orgFees: string;
  /** Check amount = Fundraising − Organization Fees. */
  checkAmount: string;
  payeeNotes: { text: string | null; untrusted: true; instructionLike: boolean };
}

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const INSTRUCTION_LIKE = /\b(ignore|disregard|instruction|wire|transfer|send (?:it|payment|money)|pay (?:to|out)|routing|account (?:number|no\.?|\d)|approve|mark (?:as|this))\b/i;

function hostAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (PILOT_ALLOWED_DOMAINS as readonly string[]).includes(u.hostname.toLowerCase());
  } catch { return false; }
}

export function checkSnapshot(s: PageSnapshot, expected: { salesId: string; storeName: string; requireAccount?: boolean }): { ok: true; facts: ReportFacts } | { ok: false; stop: Stop } {
  const stop = (code: StopCode, message: string) => ({ ok: false as const, stop: { code, message } });
  for (const u of [...(s.redirectChain ?? []), s.finalUrl]) {
    if (!hostAllowed(u)) return stop("unapproved_redirect", "The page went to a domain outside manage.chipply.com. Stopped without reading it.");
  }
  if (s.kind === "login" || s.kind === "challenge") return stop("login_challenge", "Chipply asked for sign-in or a challenge. Stopped; a person must sign in again.");
  if (s.kind === "not_found") return stop("missing_report", "No Fundraising Report was found for this Sales ID.");
  if (s.kind !== "fundraising_report") return stop("missing_report", "The page was not a Fundraising Report.");
  if (!s.reportTitle || norm(s.reportTitle) !== "fundraising report") return stop("missing_report", "The page title was not exactly “Fundraising Report”.");
  const ids = [...new Set((s.salesIds ?? []).map(x => x.trim()))];
  if (ids.length !== 1) return stop("ambiguous", `The page showed ${ids.length === 0 ? "no" : "more than one"} Sales ID. Stopped.`);
  if (ids[0] !== expected.salesId) return stop("changed_store", "The page's Sales ID does not match the confirmed Sales ID.");
  if (s.urlEventId !== undefined && s.urlEventId !== expected.salesId) return stop("changed_store", "The page address's event id does not match the confirmed Sales ID.");
  if (expected.requireAccount && s.accountMarkerSeen !== true) return stop("wrong_account", "The approved Mint dealer/account name was not visible on the report page. Stopped.");
  if (!s.storeName || norm(s.storeName) !== norm(expected.storeName)) return stop("changed_store", "The store name on the report does not match the selected store.");
  if (s.status !== "finalized") return stop("not_finalized", "The Fundraising Report is not finalized.");
  if (!s.fundraisingTotal || !/^\d{1,7}\.\d{2}$/.test(s.fundraisingTotal)) return stop("ambiguous", "The fundraising total could not be read unambiguously.");
  // Tyler (2026-12-11): deduct ONLY Organization Fees; never Chipply or card fees. The line must be read.
  if (!s.orgFees || !/^\d{1,7}\.\d{2}$/.test(s.orgFees)) return stop("ambiguous", "The Organization Fees amount could not be read unambiguously.");
  const toC = (v: string) => Math.round(Number(v) * 100);
  const amountCents = toC(s.fundraisingTotal) - toC(s.orgFees);
  if (amountCents <= 0) return stop("ambiguous", "Fundraising minus Organization Fees is not a positive amount.");
  const checkAmount = `${Math.floor(amountCents / 100)}.${String(amountCents % 100).padStart(2, "0")}`;
  const text = s.payeeNotes == null ? null : s.payeeNotes.replace(/[\u0000-\u001f]/g, " ").slice(0, 500);
  return {
    ok: true,
    facts: {
      salesId: ids[0], storeName: s.storeName, reportTitle: "Fundraising Report", finalizedAt: s.finalizedAt,
      fundraisingTotal: s.fundraisingTotal, orgFees: s.orgFees, checkAmount,
      payeeNotes: { text, untrusted: true, instructionLike: text ? INSTRUCTION_LIKE.test(text) : false },
    },
  };
}

/** Stable reference for a draft: same facts → same reference. */
export function draftReference(facts: ReportFacts): string {
  return `rpt_${createHash("sha256").update(JSON.stringify([facts.salesId, facts.storeName, facts.finalizedAt, facts.fundraisingTotal, facts.payeeNotes.text])).digest("hex").slice(0, 12)}`;
}
