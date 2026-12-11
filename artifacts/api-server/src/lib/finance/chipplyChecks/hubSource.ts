import { pool } from "@workspace/db";
import { toCents } from "./engine";
import type { Address, CandidateSource, ChipplyCheckCandidate, Review, SourceDescription } from "./types";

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
 *  - the imported Chipply SalesReport CSV (fundraising, organization fee,
 *    card processing fee). An email-only import has no report, so it holds;
 *  - labeled lines a staff member typed into the store's Notes (see
 *    CHECK_NOTES_FORMAT). A missing, unreadable or repeated-and-different line
 *    counts as missing information and produces a hold;
 *  - checks this Hub already created and read back in the live company for
 *    another store of the SAME Printavo customer (exact customer id) — the
 *    only "verified prior check" fallback.
 */
export const CHECK_NOTES_FORMAT = [
  "Check status: ready",
  "Check payee: <legal payee name>",
  "Print on check: <name printed on the check>   (optional; defaults to the payee)",
  "Mail check to: <street>, [<suite>,] <city>, <ST> <ZIP>",
  "Report finalized: Complete   (a date is also accepted, never required)",
  "Org fee verified: <exact organization fee from the sales report>   (only when the report has a fee)",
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
export function parseCheckNotes(notes: string | null | undefined): Partial<Record<Key, string>> {
  const out: Partial<Record<Key, string>> = {};
  const conflict = new Set<Key>();
  for (const raw of (notes ?? "").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z ]+?)\s*:\s*(.+?)\s*$/.exec(raw);
    if (!m) continue;
    const label = m[1].replace(/\s+/g, " ").toLowerCase();
    const key = (Object.keys(LABELS) as Key[]).find(k => LABELS[k] === label);
    if (!key) continue;
    const value = m[2].replace(/\s+/g, " ");
    if (out[key] !== undefined && out[key] !== value) conflict.add(key);
    out[key] = value;
  }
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

const isoDate = (v: string | Date | null | undefined) =>
  v == null ? null : typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);
const money = (v: string | null) => (v == null ? null : (toCents(String(v)) === null ? null : String(v)));

export function candidateFromStore(row: HubStoreRow, prior: ChipplyCheckCandidate["priorChecks"]): ChipplyCheckCandidate {
  const n = parseCheckNotes(row.notes);
  // "Complete" (or an older dated entry) marks the store ready; no date is required or invented.
  const isDate = !!n.finalized && /^\d{4}-\d{2}-\d{2}$/.test(n.finalized);
  const complete = isDate || (!!n.finalized && /^complete$/i.test(n.finalized.trim()));
  const finalized = isDate ? n.finalized! : null;
  const fundraising = money(row.fundraising);
  // A report exists only when the SalesReport CSV was imported (order total is CSV-only);
  // the close email's fundraising figure alone is never a payout.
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
  const payee = n.payee ?? null;
  return {
    storeId: row.id,
    eventId: row.event_id,
    storeName: row.store_name,
    organizationName: row.organization_name ?? row.org_contact ?? "",
    closedAt: isoDate(row.closed_at),
    label: n.status && /^ready$/i.test(n.status) ? "check_ready" : null,
    labeledBy: null,
    chipplyStoreId: row.id,
    report: hasReport ? {
      status: complete ? "finalized" : "draft",
      finalizedAt: finalized,
      fundraisingTotal: fundraising!,
      orgFees,
      cardFees: money(row.cc_processing_fee) ?? "0.00",
      url: null,
    } : null,
    notes: (payee || n.mailTo || n.printOn) ? {
      payeeName: payee, printOnCheckName: n.printOn ?? null, mailingAddress: parseMailTo(n.mailTo), sourceUrl: null,
    } : null,
    priorChecks: prior,
    recordedPayout: null,
    sourceLinks: [{ label: "Chipply store in the Hub", url: `/chipply/${row.id}` }],
  };
}

/** Prior checks: Hub-created, read-back checks for other stores of the same Printavo customer (exact id). */
export function priorChecksFor(row: HubStoreRow, rows: HubStoreRow[], reviews: Review[]): ChipplyCheckCandidate["priorChecks"] {
  if (!row.pv_customer_id) return [];
  const sameCustomer = new Set(rows.filter(r => r.id !== row.id && r.pv_customer_id === row.pv_customer_id).map(r => r.id));
  return reviews.filter(r => sameCustomer.has(r.storeId) && r.check && r.draft).map(r => ({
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
            order_total::text AS order_total, pv_customer_id, notes
       FROM chipply_stores
      WHERE archived = false AND closed_at IS NOT NULL
      ORDER BY closed_at DESC, id
      LIMIT 300`)).rows);
  return {
    describe: () => ({
      kind: "hub_chipply_stores",
      label: "Closed stores from Sales → Chipply Stores (sales report import + labeled Notes lines). Missing information is held, never filled in.",
      connected: true,
      accounts: deps.accounts(),
    }),
    async listCandidates() {
      const [list, reviews] = await Promise.all([rows(), deps.reviews()]);
      return list.map(r => candidateFromStore(r, priorChecksFor(r, list, reviews)));
    },
  };
}
