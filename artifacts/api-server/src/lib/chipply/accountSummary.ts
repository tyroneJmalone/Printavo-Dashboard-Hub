import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pool } from "@workspace/db";
import { cents } from "./dataImport";

/**
 * Chipply "Full Store Account Summary" (PDF) → bounded record.
 *
 * This is the source for the two things the Data Export does not carry:
 * the Organization Fees total and the "PROFIT CHECK:" payee/address note.
 * Fails closed: a missing label, an unreadable amount, or Fundraising − Org Fees
 * not equal to Net Total rejects the file. Nothing is guessed or defaulted.
 * Card fees are read for display only and are never deducted.
 */
export const MAX_SUMMARY_BYTES = 2 * 1024 * 1024;

export interface AccountSummary {
  salesOrder: string;
  storeName: string;
  customer: string | null;
  orderDate: string | null;
  dueDate: string | null;
  totalOrders: number | null;
  totalProducts: number | null;
  totalsCents: Record<string, number>;
  collectedCents: Record<string, number>;
  fundraisingCents: number;
  orgFeesCents: number;
  netTotalCents: number;
  /**
   * Individual organization fee lines (e.g. "Digitization of design"), in order, for display only.
   * Names vary per store and may repeat; the check always uses the Organization Fees total.
   */
  orgFeeItems?: Array<{ label: string; cents: number }>;
  chipplyFeesCents: number | null;
  cardFeesCents: number | null;
  profitCheck: {
    payeeName: string | null;
    addressLines: string[];
    /** "<street>, [<suite>,] <city>, <ST> <ZIP>" — same format as the Hub Notes line. */
    mailTo: string | null;
    problem: string | null;
  };
  printedAt: string | null;
}

const SECTIONS = ["Totals", "Amount Collected", "Fees", "Operational Fees"] as const;
type Section = (typeof SECTIONS)[number];
const MONEY = /^\(?-?\$[\d,]+(?:\.\d{1,4})?\)?$/;

function usDate(v: string | undefined): string | null {
  const m = v?.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
}

// A standalone US mailing address in Account Summary Notes is a payee
// instruction. Require an explicit boundary between street and city; never
// split free text by guessing where a street or organization name ends.
function singleLinePayee(line: string): AccountSummary["profitCheck"] | null {
  const address = /\bP\.?\s*O\.?\s*Box\b|\b\d{1,7}\s+[^,]+,\s*[^,]+,\s*[A-Z]{2}\s+\d{5}/i;
  if (!address.test(line)) return null;
  const invalid = (problem: string) => ({ payeeName: null, addressLines: [], mailTo: null, problem });
  const match = /^(.+?)\s+(P\.?\s*O\.?\s*Box\s+\d+|\d{1,7}\s+[\w .'-]+)\s*[.,]\s+([A-Za-z][A-Za-z .'’-]*),\s*([a-z]{2})\s+(\d{5}(?:-\d{4})?)\.?$/i.exec(line);
  if (!match) return invalid("Check the one-line payee and mailing address in the Account Summary Notes.");
  const name = match[1].replace(/,$/, "").trim();
  const city = match[3].trim();
  if (!/^[A-Z0-9][\p{L}\d &.,'’()/-]*$/u.test(name) || !/[A-Za-z]/.test(name) ||
      /\b(ship|shipping|deliver|delivery|pickup|send|mail|payable|pay|check|instead|ignore|do not|address|or)\b/i.test(name) ||
      address.test(name) || /\bP\.?\s*O\.?\s*Box\b/i.test(city)) {
    return invalid("The Account Summary mailing instructions need review before choosing a payee.");
  }
  const street = match[2].replace(/^P\.?\s*O\.?\s*Box\s+/i, "PO Box ");
  const addressLines = [street, `${city}, ${match[4].toUpperCase()} ${match[5]}`];
  return { payeeName: name, addressLines, mailTo: addressLines.join(", "), problem: null };
}

export function parseAccountSummaryText(text: string): AccountSummary {
  const lines = text.replace(/\f/g, "\n").split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim());
  const titleAt = lines.findIndex(l => /^Full Store Account Summary$/i.test(l));
  if (titleAt < 0) throw new Error("This is not a Chipply Full Store Account Summary.");
  const storeName = [...lines.slice(0, titleAt)].reverse().find(l => l && !/^Printed on /i.test(l)) ?? "";
  if (!storeName) throw new Error("Store name not found in the Account Summary.");

  const field = (label: string) => {
    const hits = lines.filter(l => l.toLowerCase().startsWith(label.toLowerCase() + ":")).map(l => l.slice(label.length + 1).trim());
    if (new Set(hits).size > 1) throw new Error(`The Account Summary shows more than one "${label}".`);
    return hits[0] || undefined;
  };
  const salesOrder = field("Sales Order") ?? "";
  if (!/^\d{5,7}$/.test(salesOrder)) throw new Error("Sales Order number not found in the Account Summary.");
  const int = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null);

  // Label / amount pairs, grouped by section. Amounts sit on the line after their label.
  const sections: Record<Section, Record<string, number>> = { Totals: {}, "Amount Collected": {}, Fees: {}, "Operational Fees": {} };
  // Fees lines the check uses. Every other Fees line is an individual organization fee
  // (e.g. "Digitization of design"): its name varies per store and may repeat, so it is kept
  // for display only; the total and Net Total decide the check (Tyler, 2026-12-15).
  const FEE_KEYS = new Map(["Fundraising", "Organization Fees", "Total Organization Fees", "Net Total"].map(k => [k.toLowerCase(), k]));
  const orgFeeItems: Array<{ label: string; cents: number }> = [];
  let section: Section | null = null;
  let notesStart = -1, notesEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^Notes:$/i.test(l)) { notesStart = i + 1; section = null; continue; }
    const s = SECTIONS.find(x => x.toLowerCase() === l.toLowerCase());
    if (s) { if (notesStart >= 0 && notesEnd < 0) notesEnd = i; section = s; continue; }
    if (!section || !l || MONEY.test(l)) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j]) j++;
    if (j < lines.length && MONEY.test(lines[j])) {
      if (section === "Fees" && !FEE_KEYS.has(l.toLowerCase())) { orgFeeItems.push({ label: l, cents: cents(lines[j]) }); i = j; continue; }
      const key = section === "Fees" ? FEE_KEYS.get(l.toLowerCase())! : l;
      if (key in sections[section]) throw new Error(`The Account Summary repeats "${key}" under ${section}.`);
      sections[section][key] = cents(lines[j]);
      i = j;
    }
  }
  const need = (s: Section, label: string) => {
    const v = sections[s][label];
    if (v === undefined) throw new Error(`"${label}" (${s}) was not found in the Account Summary.`);
    return v;
  };
  const fundraisingCents = need("Fees", "Fundraising");
  // The total may be labeled "Organization Fees" or "Total Organization Fees"; if both appear they must agree.
  const feeTotals = ["Organization Fees", "Total Organization Fees"].map(k => sections.Fees[k]).filter((v): v is number => v !== undefined);
  if (!feeTotals.length) throw new Error(`"Organization Fees" (Fees) was not found in the Account Summary.`);
  if (new Set(feeTotals).size > 1) throw new Error("The Account Summary shows two different Organization Fees totals.");
  const orgFeesCents = feeTotals[0];
  const netTotalCents = need("Fees", "Net Total");
  if (orgFeesCents < 0) throw new Error("The Account Summary shows a negative Organization Fees amount.");
  if (fundraisingCents - orgFeesCents !== netTotalCents) {
    throw new Error("Fundraising minus Organization Fees does not equal Net Total on the Account Summary; the file was not saved.");
  }
  if (sections.Totals.Fundraising !== undefined && sections.Totals.Fundraising !== fundraisingCents) {
    throw new Error("The two Fundraising amounts on the Account Summary disagree.");
  }

  // PROFIT CHECK: the payee on the next line (or the same line), then address lines.
  const notes = notesStart >= 0 ? lines.slice(notesStart, notesEnd >= 0 ? notesEnd : lines.length) : [];
  // The whole label is consumed, including wordings like "Profit checks made to:" or
  // "Profit check payable to:". (Hollis Brookline Fall '26: the old pattern stopped at
  // "check", so "s made to:" became the payee and every line shifted by one.)
  const MARKER = /^PROFIT CHECKS?\b(?:\s+(?:(?:made|written|mailed|sent)(?:\s+out)?|payable|addressed)\s+to\b)?\s*:?\s*/i;
  const markers = notes.map((l, i) => (MARKER.test(l) ? i : -1)).filter(i => i >= 0);
  const profitCheck: AccountSummary["profitCheck"] = { payeeName: null, addressLines: [], mailTo: null, problem: null };
  if (markers.length === 0) {
    const candidates = notes.map(singleLinePayee).filter(x => x !== null);
    if (!candidates.length) profitCheck.problem = "No PROFIT CHECK note on the Account Summary.";
    else if (candidates.length > 1) profitCheck.problem = "Multiple mailing instructions in Account Summary Notes. Confirm the payee before proceeding.";
    else Object.assign(profitCheck, candidates[0]);
  }
  else if (markers.length > 1) profitCheck.problem = "More than one PROFIT CHECK note on the Account Summary.";
  else {
    const rest = notes[markers[0]].replace(MARKER, "");
    const after: string[] = [];
    for (const l of notes.slice(markers[0] + 1)) {
      if (!l) { if (after.length) break; continue; }
      if (/^[A-Z][A-Z /&-]{1,30}:/.test(l)) break; // next labeled note line
      after.push(l);
    }
    const block = rest ? [rest, ...after] : after;
    profitCheck.payeeName = block[0] ?? null;
    profitCheck.addressLines = block.slice(1, 4);
    const joined = profitCheck.addressLines.join(", ").replace(/\s*,\s*/g, ", ");
    if (!profitCheck.payeeName) profitCheck.problem = "The PROFIT CHECK note has no payee.";
    // Fail closed on a payee that still looks like part of a label rather than a name.
    else if (/:\s*$/.test(profitCheck.payeeName) || /^[a-z]/.test(profitCheck.payeeName) || /\b(made|payable)\s+to\b/i.test(profitCheck.payeeName))
      profitCheck.problem = `The PROFIT CHECK payee "${profitCheck.payeeName}" looks like part of a label, not a name. Check the note wording.`;
    else if (!/,\s*[A-Za-z]{2}\s+\d{5}(?:-\d{4})?$/.test(joined)) profitCheck.problem = "The PROFIT CHECK address is missing or not in a street, city, ST ZIP form.";
    else profitCheck.mailTo = joined;
  }

  const printed = lines.find(l => /^Printed on /i.test(l));
  return {
    salesOrder, storeName,
    customer: field("Customer") ?? null,
    orderDate: usDate(field("Order Date")), dueDate: usDate(field("Due Date")),
    totalOrders: int(field("Total Orders")), totalProducts: int(field("Total Products")),
    totalsCents: sections.Totals, collectedCents: sections["Amount Collected"],
    fundraisingCents, orgFeesCents, netTotalCents, orgFeeItems,
    chipplyFeesCents: sections["Operational Fees"]["Chipply Fees"] ?? null,
    cardFeesCents: sections["Operational Fees"]["Credit Card Fees"] ?? null,
    profitCheck,
    printedAt: printed ? printed.replace(/^Printed on /i, "") : null,
  };
}

/** PDF → text with MuPDF (a declared system package, so it exists in the published Hub too). */
export async function pdfText(buffer: Buffer): Promise<string> {
  if (!buffer.length || buffer.length > MAX_SUMMARY_BYTES) throw new Error("File must be a PDF up to 2 MB.");
  if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error("Upload the Account Summary as a PDF.");
  const dir = await mkdtemp(join(tmpdir(), "chipply-as-"));
  try {
    const file = join(dir, "summary.pdf");
    await writeFile(file, buffer);
    return await new Promise<string>((resolve, reject) => {
      execFile("mutool", ["draw", "-q", "-F", "txt", "-o", "-", file], { timeout: 15000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        if (err) reject(new Error("The PDF could not be read.")); else resolve(stdout);
      });
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function saveAccountSummary(storeId: string, buffer: Buffer, sourceName: string, actor: string) {
  const parsed = parseAccountSummaryText(await pdfText(buffer));
  const sourceHash = createHash("sha256").update(buffer).digest("hex");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await client.query<{ event_id: string | null }>("SELECT event_id FROM chipply_stores WHERE id=$1 FOR UPDATE", [storeId]);
    if (!store.rowCount) throw new Error("Store not found.");
    if (store.rows[0].event_id !== parsed.salesOrder) {
      throw new Error(`This Account Summary is for Sales Order ${parsed.salesOrder}, not this store (${store.rows[0].event_id ?? "no Sales ID"}).`);
    }
    const latest = await client.query<{ source_hash: string; same_parse: boolean }>(
      "SELECT source_hash, parsed = $2::jsonb AS same_parse FROM chipply_account_summaries WHERE store_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1",
      [storeId, JSON.stringify(parsed)]);
    // The same file uploaded again is saved as a new version when an improved parser reads it
    // differently (e.g. a corrected PROFIT CHECK payee); the earlier version stays in history.
    if (latest.rows[0]?.source_hash !== sourceHash || !latest.rows[0].same_parse) {
      await client.query(`INSERT INTO chipply_account_summaries(store_id,source_hash,source_name,parsed,actor) VALUES($1,$2,$3,$4,$5)`,
        [storeId, sourceHash, sourceName, JSON.stringify(parsed), actor]);
    }
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  return getAccountSummary(storeId);
}

export async function getAccountSummary(storeId: string) {
  const r = await pool.query(`SELECT id, source_name AS "sourceName", parsed, actor, created_at AS "createdAt",
      (SELECT count(*)::int FROM chipply_account_summaries h WHERE h.store_id=$1) AS versions
    FROM chipply_account_summaries WHERE store_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, [storeId]);
  if (!r.rowCount) return null;
  const row = r.rows[0];
  return { id: row.id as string, sourceName: row.sourceName as string, actor: row.actor as string, createdAt: row.createdAt,
    versions: row.versions as number, summary: row.parsed as AccountSummary };
}
