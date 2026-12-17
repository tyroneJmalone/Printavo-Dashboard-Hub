import { pool } from "@workspace/db";
import { fromCents, sameAddress, sameText, toCents } from "./engine";
import { normalizeMailLine, readPayeeNotes } from "../../chipply/payeeNotes";
import type { AccountSummary } from "../../chipply/accountSummary";
import type { Address, CandidateSource, Hold, ChipplyCheckCandidate, Review, SourceDescription } from "./types";

/**
 * Finance → Chipply Checks: the REAL candidate source for the published Hub.
 *
 * Built only from Sales → Chipply Stores (hub table chipply_stores). Each
 * candidate's store id IS the Hub store id, so links are exact — nothing is
 * matched by store or organization name. Missive close emails stay a
 * read-only intake list: they carry no stable store key, and a close-email
 * amount is never a payout.
 *
 * Nothing is filled in. Every value the payout rules need comes from one of:
 *  - the store's Chipply Account Summary PDF (fundraising, organization fees,
 *    net total, card fees, PROFIT CHECK payee/address), cross-checked against
 *    the store's Data Export fundraising total; or, for older stores, the
 *    imported SalesReport CSV. An email-only import has no report, so it holds;
 *  - labeled lines a staff member typed into the store's Notes (see
 *    CHECK_NOTES_FORMAT). A missing, unreadable or repeated-and-different line
 *    counts as missing information and produces a hold;
 *  - checks this Hub already created and read back in the live company for
 *    another store of the SAME Printavo customer (exact customer id) — the
 *    only "verified prior check" fallback.
 */
export const CHECK_NOTES_FORMAT = [
  "Check status: hold   (optional; stops the check. Stores with an Account Summary are ready automatically; older SalesReport stores need “Check status: ready”)",
  "Check payee: <legal payee name>   (optional when the Account Summary has a PROFIT CHECK note)",
  "Print on check: <name printed on the check>   (optional; defaults to the payee)",
  "Mail check to: <street>, [<suite>,] <city>, <ST> <ZIP>   (optional when the Account Summary has a PROFIT CHECK note)",
  "Report finalized: Complete   (older SalesReport stores only; with an Account Summary the Hub checks completion itself)",
  "Org fee verified: <exact fee>   (older SalesReport stores only; not needed with an Account Summary)",
] as const;

export interface HubStoreRow {
  id: string;
  event_id: string | null;
  store_name: string;
  organization_name: string | null;
  org_contact: string | null;
  closed_at: string | Date | null;
  fundraising: string | null;
  org_fee: string | null;
  cc_processing_fee: string | null;
  order_total: string | null;
  pv_customer_id: string | null;
  notes: string | null;
  /** Newest uploaded Chipply Account Summary (parsed), if any. */
  fetched_at?: string | null;
  summary_saved_at?: Date | null;
  account_summary?: AccountSummary | null;
  /** Current Data Export snapshot: its Sales Order and extended Fundraising total in cents. */
  de_sales_order?: string | null;
  pending_email?: boolean;
  de_fundraising_cents?: string | number | null;
  /** Current Data Export: row counts per "Status" / "Production Status" value (absent on older imports). */
  de_status_counts?: Record<string, Record<string, number>> | null;
  /** Printavo customer company name and linked invoice names (vendor-suggestion evidence only). */
  pv_customer_name?: string | null;
  invoice_names?: string[] | null;
}

const LABELS = {
  status: "check status",
  payee: "check payee",
  printOn: "print on check",
  mailTo: "mail check to",
  finalized: "report finalized",
  feeVerified: "org fee verified",
} as const;
type Key = keyof typeof LABELS;

/** Labeled notes lines. A label given twice with different values is treated as missing. */
export function parseCheckNotes(notes: string | null | undefined, issues: string[] = []): Partial<Record<Key, string>> {
  const out: Partial<Record<Key, string>> = {};
  const conflict = new Set<Key>();
  for (const raw of (notes ?? "").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z ]+?)\s*:\s*(.+?)\s*$/.exec(raw);
    if (!m) continue;
    const label = m[1].replace(/\s+/g, " ").toLowerCase().replace(/^payee$/, "check payee").replace(/^mail to$/, "mail check to");
    const key = (Object.keys(LABELS) as Key[]).find(k => LABELS[k] === label);
    if (!key) continue;
    const rawValue = m[2].replace(/\s+/g, " ");
    const value = key === "mailTo" ? normalizeMailLine(rawValue) : rawValue;
    if (out[key] !== undefined && out[key] !== value) conflict.add(key);
    out[key] = value;
  }
  const standalone = readPayeeNotes((notes ?? "").split(/\r?\n/), true);
  if (standalone?.problem) issues.push(standalone.problem);
  if (standalone?.mailTo && standalone.payeeName) {
    if ((out.payee && !sameText(out.payee, standalone.payeeName)) || (out.mailTo && !sameAddress(parseMailTo(out.mailTo), parseMailTo(standalone.mailTo)))) issues.push("Labeled and standalone instructions disagree.");
    else { out.payee = standalone.payeeName; out.mailTo = standalone.mailTo; }
  }
  if (conflict.size) issues.push("Conflicting Notes labels: " + [...conflict].map(k => LABELS[k]).join(", "));
  for (const k of conflict) delete out[k];
  return out;
}

/** "<street>, [<suite>,] <city>, <ST> <ZIP>" — anything else is unreadable (null), never guessed. */
export function parseMailTo(v: string | undefined): Address | null {
  if (!v) return null;
  const parts = v.split(",").map(p => p.trim()).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const tail = /^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/.exec(parts[parts.length - 1]);
  if (!tail) return null;
  const city = parts[parts.length - 2];
  return { line1: parts[0], line2: parts.length === 4 ? parts[1] : null, city, state: tail[1].toUpperCase(), postalCode: tail[2] };
}

/**
 * Automatic "Complete": the Account Summary was printed on or after the store's close date.
 * Order statuses in the Data Export are NOT required to be "Complete" (Tyler, 2026-12-15):
 * the one-week wait after the store closes (weekly cycle) is the safeguard for a store
 * being reopened or extended, so open or unshipped orders never hold a check.
 * A missing printed or close date still holds; nothing is assumed.
 */
function completionFromFiles(row: HubStoreRow, as: AccountSummary, holds: Hold[]): boolean {
  const before = holds.length;
  const printed = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(as.printedAt ?? "");
  const printedIso = printed ? `${printed[3]}-${printed[1].padStart(2, "0")}-${printed[2].padStart(2, "0")}` : null;
  const closed = isoDate(row.closed_at);
  if (!printedIso || !closed) {
    holds.push({ code: "completion_summary_date_unknown", message: "The Account Summary's printed date or the store's close date is missing, so the Hub cannot confirm the summary is final." });
  } else if (printedIso < closed) {
    holds.push({ code: "completion_summary_before_close", message: `The Account Summary was printed ${printedIso}, before the store closed (${closed}). Download a new one and upload it.` });
  }
  return holds.length === before;
}

const isoDate = (v: string | Date | null | undefined) =>
  v == null ? null : typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);
const money = (v: string | null) => (v == null ? null : (toCents(String(v)) === null ? null : String(v)));

export function candidateFromStore(row: HubStoreRow, prior: ChipplyCheckCandidate["priorChecks"]): ChipplyCheckCandidate {
  const issues: string[] = [];
  const n = parseCheckNotes(row.notes, issues);
  if (n.mailTo && !parseMailTo(n.mailTo)) issues.push("Use Mail to: street, city, ST ZIP.");
  const sourceHolds: Hold[] = issues.map(message => ({code:"store_notes_problem", message: `Store Notes: ${message}`}));
  const as = row.account_summary ?? null;
  // Older SalesReport stores: "Report finalized: Complete" (or a dated entry) from Notes.
  const isDate = !as && !!n.finalized && /^\d{4}-\d{2}-\d{2}$/.test(n.finalized);
  let complete = isDate || (!as && !!n.finalized && /^complete$/i.test(n.finalized.trim()));
  const finalized = isDate ? n.finalized! : null;
  let report: ChipplyCheckCandidate["report"] = null;
  if (as) {
    // Data Export + Account Summary: the Account Summary supplies the fundraising, organization-fee
    // and net totals (already cross-checked: Fundraising − Org Fees = Net Total), and the Data Export
    // must agree on the fundraising total. Card fees are shown only, never deducted.
    const deCents = row.de_fundraising_cents == null ? null : Number(row.de_fundraising_cents);
    if (row.de_sales_order == null || deCents == null) {
      sourceHolds.push({ code: "data_export_missing", message: "The Account Summary is uploaded, but the store's Data Export is not. Upload the Data Export too so the totals can be cross-checked." });
    } else if (row.de_sales_order !== as.salesOrder || row.de_sales_order !== row.event_id) {
      sourceHolds.push({ code: "report_sales_id_mismatch", message: "The Data Export and the Account Summary are for different Sales IDs." });
    } else if (deCents !== as.fundraisingCents) {
      sourceHolds.push({ code: "report_sources_disagree", message: `Fundraising differs: Data Export $${fromCents(deCents)} vs Account Summary $${fromCents(as.fundraisingCents)}. Re-download both files.` });
    } else {
      complete = completionFromFiles(row, as, sourceHolds);
    }
    report = {
      status: complete ? "finalized" : "draft",
      finalizedAt: finalized,
      fundraisingTotal: fromCents(as.fundraisingCents),
      orgFees: as.orgFeesCents === 0 ? [] : [{ description: "Organization fees (Chipply Account Summary)", amount: fromCents(as.orgFeesCents), verified: true }],
      cardFees: fromCents(as.cardFeesCents ?? 0),
      url: null,
    };
  } else {
    const fundraising = money(row.fundraising);
    // Older path: the SalesReport CSV import (order total is CSV-only). The close email's
    // fundraising figure alone is never a payout.
    const hasReport = row.order_total != null && fundraising != null;
    // Fail closed: only an explicit, valid 0 means "no fee". A missing, unreadable or negative
    // fee stays in the list so the engine holds it (org_fee_invalid) instead of paying the gross.
    const rawFee = row.org_fee == null ? "" : String(row.org_fee).trim();
    const feeCents = rawFee === "" ? null : toCents(rawFee);
    const orgFees = feeCents === 0 ? []
      : feeCents === null || feeCents < 0
        ? [{ description: rawFee === "" ? "Chipply organization fee (missing from the sales report)" : "Chipply organization fee (sales report)",
            amount: rawFee === "" ? "missing" : rawFee, verified: false }]
        : [{ description: "Chipply organization fee (sales report)", amount: rawFee,
            verified: !!n.feeVerified && toCents(n.feeVerified.replace(/[$,\s]/g, "")) === feeCents }];
    if (hasReport) report = {
      status: complete ? "finalized" : "draft", finalizedAt: finalized, fundraisingTotal: fundraising!,
      orgFees, cardFees: money(row.cc_processing_fee) ?? "0.00", url: null,
    };
  }

  // Payee: Hub Notes lines win field by field; otherwise the Account Summary's PROFIT CHECK note.
  // When both give a value and they differ, the check holds until someone fixes one of them.
  const notesMail = parseMailTo(n.mailTo);
  // A PROFIT CHECK note the parser flagged is never used, even partly.
  const asProblem = as?.profitCheck.problem ?? null;
  const asPayee = asProblem ? null : as?.profitCheck.payeeName ?? null;
  const asMail = asProblem ? null : parseMailTo(as?.profitCheck.mailTo ?? undefined);
  // When no note exists, the engine already holds for a missing payee until an
  // admin chooses a verified vendor. Never waive a partial or ambiguous note.
  const absentNote = asProblem === "No PROFIT CHECK note on the Account Summary." &&
    !as?.profitCheck.payeeName && !as?.profitCheck.mailTo && !as?.profitCheck.addressLines?.length &&
    !n.payee && !n.mailTo && !n.printOn && !prior.some(p => p.verified);
  if (asProblem && !absentNote && !(n.payee && parseMailTo(n.mailTo))) {
    // Never infer a name from a note containing other address lines.
    const fragment = as?.profitCheck.payeeName?.trim();
    const streetOnly = asProblem === "The PROFIT CHECK address is missing or not in a street, city, ST ZIP form." &&
      !as?.profitCheck.addressLines?.length && !as?.profitCheck.mailTo && fragment &&
      /^(?:\d{1,7} [A-Za-z][A-Za-z .'-]{2,80}|PO Box \d+)$/i.test(fragment);
    const nameOnly = !streetOnly && asProblem === "The PROFIT CHECK address is missing or not in a street, city, ST ZIP form." &&
      !as?.profitCheck.addressLines?.length && !as?.profitCheck.mailTo && fragment &&
      /^[A-Z][A-Za-z &.'’-]{2,99}$/.test(fragment) && !/\b(?:check|pay|payable|mail|send|instead|or|not|hold|to|pending|address|ship)\b/i.test(fragment);
    if (nameOnly) {
      sourceHolds.push({ code: "profit_check_note_problem", nameOnly: true, fragment,
        message: `The Account Summary names “${fragment}” without a mailing address. Compare a matching past QuickBooks payee and confirm its printed name and address, or complete the store Notes.` });
    } else sourceHolds.push({ code: "profit_check_note_problem", ...(streetOnly ? { fragment } : {}), message: `Account Summary: ${asProblem} Add "Payee:" and "Mail to:" lines to the store Notes, or fix the note in Chipply and upload the Account Summary again.` });
  }
  if (n.payee && asPayee && !sameText(n.payee, asPayee)) {
    sourceHolds.push({ code: "payee_sources_disagree", message: "The payee in the Hub Notes differs from the Account Summary's PROFIT CHECK note. Fix one, or delete the Notes line to use the Account Summary." });
  }
  if (notesMail && asMail && !sameAddress(notesMail, asMail)) {
    sourceHolds.push({ code: "address_sources_disagree", message: "The mailing address in the Hub Notes differs from the Account Summary's PROFIT CHECK note. Fix one, or delete the Notes line to use the Account Summary." });
  }
  const payee = n.payee ?? asPayee;
  const mailingAddress = notesMail ?? asMail;
  return {
    storeId: row.id,
    eventId: row.event_id,
    storeName: row.store_name,
    organizationName: row.organization_name ?? row.org_contact ?? "",
    closedAt: isoDate(row.closed_at),
    // With an Account Summary the store is ready automatically; a Notes "Check status:" line with
    // any value other than "ready" (e.g. "hold") still stops it. Older stores need "ready" in Notes.
    label: (as ? !n.status || /^ready$/i.test(n.status) : !!n.status && /^ready$/i.test(n.status)) ? "check_ready" : null,
    labeledBy: null,
    chipplyStoreId: row.id,
    hasAccountSummary: !!as,
    fetchedAt: row.fetched_at ?? null,
    summarySavedAt: row.summary_saved_at?.toISOString() ?? null,
    pendingEmail: !!row.pending_email,
    partialInstructions: !payee && (!!(n.mailTo || n.printOn || as?.profitCheck.mailTo) ||
      /^\s*(?:check\s+payee|payee|print\s+on\s+check|mail\s+(?:check\s+)?to)\s*:/im.test(row.notes ?? "")),
    report,
    notes: (payee || mailingAddress || n.printOn) ? {
      payeeName: payee, printOnCheckName: n.printOn ?? null, mailingAddress, sourceUrl: null,
    } : null,
    sourceHolds,
    priorChecks: prior,
    recordedPayout: null,
    sourceLinks: [{ label: "Chipply store in the Hub", url: `/chipply/${row.id}` }],
    relatedNames: [
      ...(row.pv_customer_name ? [{ label: "Printavo customer", value: row.pv_customer_name }] : []),
      ...(row.invoice_names ?? []).slice(0, 20).map(value => ({ label: "Printavo invoice name", value })),
    ],
  };
}

/** Prior checks: Hub-created, read-back checks for other stores of the same Printavo customer (exact id). */
export function priorChecksFor(row: HubStoreRow, rows: HubStoreRow[], reviews: Review[]): ChipplyCheckCandidate["priorChecks"] {
  if (!row.pv_customer_id) return [];
  const sameCustomer = new Set(rows.filter(r => r.id !== row.id && r.pv_customer_id === row.pv_customer_id).map(r => r.id));
  return reviews.filter(r => sameCustomer.has(r.storeId) && r.check && r.draft && !r.payeePick?.checkOnly && r.vendorDecision?.kind !== "accept_draft_address").map(r => ({
    payeeName: r.draft!.payeeName, printOnCheckName: r.draft!.printOnCheckName, mailingAddress: r.draft!.mailingAddress,
    verified: true, date: r.check!.verifiedAt.slice(0, 10), reference: `QuickBooks check ${r.check!.id}`,
  }));
}

export function createHubChipplySource(deps: {
  accounts: () => SourceDescription["accounts"];
  reviews: () => Promise<Review[]>;
  rows?: () => Promise<HubStoreRow[]>;
}): CandidateSource {
  const rows = deps.rows ?? (async () => (await pool.query<HubStoreRow>(
    `SELECT id::text AS id, event_id, store_name, organization_name, org_contact, closed_at::text AS closed_at,
            fundraising::text AS fundraising, org_fee::text AS org_fee, cc_processing_fee::text AS cc_processing_fee,
            order_total::text AS order_total, pv_customer_id, notes,
            EXISTS(SELECT FROM chipply_store_pending_updates u WHERE u.store_id=chipply_stores.id AND u.status='pending') AS pending_email,
            (SELECT value->>'at' FROM app_settings WHERE key='chipply_report_success:'||chipply_stores.id::text||':'||chipply_stores.event_id) AS fetched_at,
            (SELECT max(a.created_at) FROM chipply_account_summaries a WHERE a.store_id=chipply_stores.id) AS summary_saved_at,
            (SELECT a.parsed FROM chipply_account_summaries a WHERE a.store_id = chipply_stores.id
              ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS account_summary,
            (SELECT d.payload->>'salesOrder' FROM chipply_data_current c JOIN chipply_data_snapshots d ON d.id = c.snapshot_id
              WHERE c.store_id = chipply_stores.id) AS de_sales_order,
            (SELECT d.payload->'summary'->'unitComponentsExtendedCents'->>'Fundraising' FROM chipply_data_current c
              JOIN chipply_data_snapshots d ON d.id = c.snapshot_id WHERE c.store_id = chipply_stores.id) AS de_fundraising_cents,
            (SELECT d.payload->'summary'->'lineStatusCounts' FROM chipply_data_current c
              JOIN chipply_data_snapshots d ON d.id = c.snapshot_id WHERE c.store_id = chipply_stores.id) AS de_status_counts,
            (SELECT pc.company_name FROM pv_customers pc WHERE pc.printavo_id = chipply_stores.pv_customer_id LIMIT 1) AS pv_customer_name,
            (SELECT array_agg(DISTINCT o.nickname) FROM pv_orders o
              WHERE chipply_stores.event_id IS NOT NULL AND o.nickname LIKE chipply_stores.event_id || ' %') AS invoice_names
       FROM chipply_stores
      WHERE archived = false AND closed_at IS NOT NULL
      ORDER BY closed_at DESC, id
      LIMIT 300`)).rows);
  return {
    describe: () => ({
      kind: "hub_chipply_stores",
      label: "Closed stores from Sales → Chipply Stores (Data Export + Account Summary, or the older SalesReport import, plus labeled Notes lines). Missing information is held, never filled in.",
      connected: true,
      accounts: deps.accounts(),
    }),
    async listCandidates() {
      const [list, reviews] = await Promise.all([rows(), deps.reviews()]);
      return list.map(r => candidateFromStore(r, priorChecksFor(r, list, reviews)));
    },
  };
}
