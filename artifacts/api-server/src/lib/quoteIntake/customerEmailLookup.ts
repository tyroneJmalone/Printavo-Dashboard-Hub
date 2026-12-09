import { pool } from "@workspace/db";

/**
 * Exact customer lookup by the ORIGINAL customer email address
 * (Tyler, 2026-12-09). Used before the intake asks "which customer?".
 *
 * Rules:
 *  - Exact match only: the address is trimmed and compared case-insensitively
 *    against every Printavo contact email (primary and secondary contacts of a
 *    customer). No fuzzy, partial or domain matching.
 *  - Shop and teammate addresses (for example the person who forwarded the
 *    email) are never looked up.
 *  - One current customer with one current contact → use it (no question).
 *    More than one → choices. Verified zero → ask for a different address or
 *    permission to create a profile (nothing is ever created here).
 *  - "Verified zero" needs a fresh, complete customer/contact refresh. A stale
 *    mirror, a match only on contacts no longer in Printavo, a missing sender,
 *    or a failed read is reported as UNVERIFIED, never as "no match".
 *
 * Read-only: one SELECT against the Hub's Printavo mirror plus its refresh
 * watermark. Never calls Printavo, never writes.
 */

/** Printavo customers/contacts are refreshed once a day; allow a margin. */
export const CUSTOMER_MIRROR_MAX_AGE_MS = 26 * 3_600_000;
export const SHOP_DOMAINS = ["mintprintworks.com"] as const;

export interface EmailLookupRow {
  customerId: string;
  customerName: string | null;
  contactId: string;
  contactName: string | null;
  contactEmail: string;
  isPrimary: boolean;
  /** Seen in the latest completed refresh (both the contact and its customer). */
  current: boolean;
}

export interface EmailLookupChoice {
  customerId: string;
  customerName: string;
  contactId: string;
  contactName: string;
  role: "primary" | "secondary";
}

export type UnverifiedReason = "missing_sender" | "multiple_senders" | "shop_address" | "stale" | "inactive_only" | "unavailable";

export type CustomerEmailLookup =
  | { status: "matched"; email: string; choice: EmailLookupChoice; mirrorAsOf: string; mirrorFresh: boolean; message: string }
  | { status: "choices"; email: string; choices: EmailLookupChoice[]; mirrorAsOf: string; mirrorFresh: boolean; message: string }
  | { status: "none"; email: string; mirrorAsOf: string; mirrorFresh: true; message: string }
  | { status: "unverified"; email: string | null; reason: UnverifiedReason; mirrorAsOf: string | null; message: string };

export interface CustomerEmailPort {
  /** Every contact whose email equals the address (trimmed, case-insensitive), with its customer. */
  rowsFor(normalizedEmail: string): Promise<EmailLookupRow[]>;
  /** Start time of the latest COMPLETED customer/contact refresh, or null when none. */
  refreshedAt(): Promise<Date | null>;
  /** Shop teammate addresses (lowercase) that must never be treated as the customer. */
  teammateAddresses(): Promise<string[]>;
}

export const normalizeEmail = (v: string | null | undefined): string => (v ?? "").trim().toLowerCase();
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const domainOf = (address: string) => address.split("@")[1] ?? "";

export function isShopAddress(email: string, teammates: string[] = []): boolean {
  const e = normalizeEmail(email);
  return SHOP_DOMAINS.includes(domainOf(e) as (typeof SHOP_DOMAINS)[number]) || teammates.includes(e);
}

const label = (c: EmailLookupChoice) => `${c.customerName} (contact ${c.contactName}, ${c.role} contact, Printavo customer ${c.customerId})`;
const asOf = (d: Date) => d.toISOString();

/** Pure decision from the rows and refresh state (tested without a database). */
export function decideEmailLookup(args: {
  email: string; rows: EmailLookupRow[]; refreshedAt: Date | null; now: Date; teammates?: string[];
}): CustomerEmailLookup {
  const email = normalizeEmail(args.email);
  if (!email) return { status: "unverified", email: null, reason: "missing_sender", mirrorAsOf: null, message: "No original customer email address was found, so the customer could not be looked up." };
  if (!EMAIL_RE.test(email)) return { status: "unverified", email, reason: "missing_sender", mirrorAsOf: null, message: `"${email.slice(0, 80)}" is not a usable email address, so the customer could not be looked up.` };
  if (isShopAddress(email, args.teammates)) {
    return { status: "unverified", email, reason: "shop_address", mirrorAsOf: null, message: `${email} is a Mint Printworks address (for example whoever forwarded the email), not the customer's, so it was not looked up.` };
  }
  if (!args.refreshedAt) return { status: "unverified", email, reason: "unavailable", mirrorAsOf: null, message: `The Hub has no completed Printavo customer refresh, so it could not check who ${email} belongs to.` };
  const fresh = args.now.getTime() - args.refreshedAt.getTime() <= CUSTOMER_MIRROR_MAX_AGE_MS;
  const mirrorAsOf = asOf(args.refreshedAt);
  // Exact equality only (the port already filters; re-checked here so a looser port can never widen it).
  const exact = args.rows.filter((r) => normalizeEmail(r.contactEmail) === email);
  const current = exact.filter((r) => r.current);
  const seen = new Set<string>();
  const choices: EmailLookupChoice[] = [];
  for (const r of current.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.customerId.localeCompare(b.customerId) || a.contactId.localeCompare(b.contactId))) {
    const key = `${r.customerId}:${r.contactId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    choices.push({
      customerId: r.customerId, customerName: r.customerName?.trim() || `${r.contactName?.trim() || email} (no company name; Printavo customer ${r.customerId})`,
      contactId: r.contactId, contactName: r.contactName?.trim() || email, role: r.isPrimary ? "primary" : "secondary",
    });
  }
  const staleNote = fresh ? "" : ` (Printavo customer list last refreshed ${mirrorAsOf}; it may have changed since)`;
  if (choices.length === 1) {
    const c = choices[0]!;
    return { status: "matched", email, choice: c, mirrorAsOf, mirrorFresh: fresh, message: `${email} is the ${c.role} contact ${c.contactName} on ${c.customerName}${staleNote}.` };
  }
  if (choices.length > 1) {
    return {
      status: "choices", email, choices, mirrorAsOf, mirrorFresh: fresh,
      message: `${email} belongs to more than one Printavo customer or contact: ${choices.map(label).join("; ")}${staleNote}. Which one is this for?`,
    };
  }
  if (exact.length > 0) {
    return { status: "unverified", email, reason: "inactive_only", mirrorAsOf, message: `${email} only matches Printavo contacts that were not in the latest Printavo refresh (possibly removed or merged), so the Hub could not confirm the customer.` };
  }
  if (!fresh) {
    return { status: "unverified", email, reason: "stale", mirrorAsOf, message: `No Printavo contact uses ${email}, but the customer list was last refreshed ${mirrorAsOf}, so this is not a confirmed no-match.` };
  }
  return {
    status: "none", email, mirrorAsOf, mirrorFresh: true,
    message: `No Printavo customer has a primary or secondary contact with the email ${email} (checked against the refresh of ${mirrorAsOf}).`,
  };
}

export async function lookupCustomerByEmail(port: CustomerEmailPort, email: string | null | undefined, now: Date): Promise<CustomerEmailLookup> {
  const e = normalizeEmail(email);
  if (!e) return decideEmailLookup({ email: "", rows: [], refreshedAt: null, now });
  try {
    const teammates = (await port.teammateAddresses()).map(normalizeEmail);
    if (isShopAddress(e, teammates)) return decideEmailLookup({ email: e, rows: [], refreshedAt: null, now, teammates });
    const [rows, refreshedAt] = await Promise.all([port.rowsFor(e), port.refreshedAt()]);
    return decideEmailLookup({ email: e, rows, refreshedAt, now, teammates });
  } catch (err) {
    return { status: "unverified", email: e, reason: "unavailable", mirrorAsOf: null, message: `The Printavo customer lookup for ${e} was unavailable (${err instanceof Error ? err.message.slice(0, 120) : "error"}), so the customer could not be checked.` };
  }
}

// ---------------------------------------------------------------------------
// Original sender of an email-led request (forwarding aware).
// ---------------------------------------------------------------------------

export interface SenderMessage { fromAddress: string; bodyText: string; deliveredAt: Date }

const FORWARD_MARKER = /^\s*(?:-{2,}\s*forwarded message\s*-{2,}|begin forwarded message:|-{2,}\s*original message\s*-{2,})\s*$/im;
const FROM_LINE = /^\s*\*?from:\*?\s*(.+)$/im;

/** The address on the first "From:" line after a forward marker, if any. */
export function forwardedFrom(body: string): string | null {
  const marker = FORWARD_MARKER.exec(body);
  if (!marker) return null;
  const after = body.slice(marker.index + marker[0].length);
  const from = FROM_LINE.exec(after.split(/\r?\n/).slice(0, 12).join("\n"));
  if (!from) return null;
  const addr = /<\s*([^\s<>@]+@[^\s<>@]+)\s*>/.exec(from[1]!)?.[1] ?? /([^\s<>@"',;:]+@[^\s<>@"',;]+\.[^\s<>@"',;]+)/.exec(from[1]!)?.[1];
  return addr ? normalizeEmail(addr.replace(/[.)\]]+$/, "")) : null;
}

/**
 * The original customer sender in one conversation: a single outside sender,
 * or — when only shop teammates wrote (a forward) — the single "From:" address
 * inside the forwarded message(s). Never the forwarding teammate.
 */
export function originalSender(messages: SenderMessage[], teammates: string[] = []): { email: string; via: "direct" | "forwarded" } | { problem: UnverifiedReason; detail: string } {
  const outside = new Set(messages.map((m) => normalizeEmail(m.fromAddress)).filter((a) => a && !isShopAddress(a, teammates)));
  if (outside.size === 1) return { email: [...outside][0]!, via: "direct" };
  if (outside.size > 1) return { problem: "multiple_senders", detail: `This conversation has emails from ${outside.size} different outside senders (${[...outside].slice(0, 4).join(", ")}).` };
  const forwarded = new Set(messages.map((m) => forwardedFrom(m.bodyText)).filter((a): a is string => Boolean(a) && !isShopAddress(a!, teammates)));
  if (forwarded.size === 1) return { email: [...forwarded][0]!, via: "forwarded" };
  if (forwarded.size > 1) return { problem: "multiple_senders", detail: `The forwarded emails come from ${forwarded.size} different senders (${[...forwarded].slice(0, 4).join(", ")}).` };
  return { problem: "missing_sender", detail: "No original customer sender was found: only Mint Printworks addresses wrote in this conversation and no forwarded \"From:\" address could be read." };
}

// ---------------------------------------------------------------------------
// Postgres port (read-only).
// ---------------------------------------------------------------------------

export function createPgCustomerEmailPort(): CustomerEmailPort {
  return {
    async rowsFor(email) {
      const { rows } = await pool.query<{
        customer_id: string | null; company_name: string | null; contact_id: string; full_name: string | null; email: string; is_primary: boolean; current: boolean;
      }>(
        `SELECT k.customer_id, c.company_name, k.printavo_id AS contact_id, k.full_name, k.email,
                coalesce(c.primary_contact_id = k.printavo_id, false) AS is_primary,
                (c.printavo_id IS NOT NULL AND k.customer_id IS NOT NULL AND w.watermark IS NOT NULL AND k.synced_at >= w.watermark AND c.synced_at >= w.watermark) AS current
           FROM pv_contacts k
           LEFT JOIN pv_customers c ON c.printavo_id = k.customer_id
           LEFT JOIN entity_watermarks w ON w.entity = 'reference_daily'
          WHERE lower(trim(k.email)) = $1
          LIMIT 50`,
        [email],
      );
      return rows.map((r) => ({ customerId: r.customer_id ?? "", customerName: r.company_name, contactId: r.contact_id, contactName: r.full_name, contactEmail: r.email, isPrimary: Boolean(r.is_primary), current: Boolean(r.current) }));
    },
    async refreshedAt() {
      const { rows } = await pool.query<{ last_run_started_at: Date | null }>("SELECT watermark AS last_run_started_at FROM entity_watermarks WHERE entity = 'reference_daily' LIMIT 1");
      return rows[0]?.last_run_started_at ? new Date(rows[0].last_run_started_at) : null;
    },
    async teammateAddresses() {
      const { rows } = await pool.query<{ email: string }>("SELECT DISTINCT lower(trim(email)) AS email FROM correspondence_provider_users WHERE email IS NOT NULL");
      return rows.map((r) => r.email);
    },
  };
}

/** Exact Printavo customer by id from the mirror (for intakes resolved by email). */
export async function mirrorCustomerById(customerId: string): Promise<{ customerId: string; name: string; contacts: Array<{ name: string; email: string }> } | null> {
  const { rows } = await pool.query<{ company_name: string | null; full_name: string | null; email: string | null }>(
    `SELECT c.company_name, k.full_name, k.email FROM pv_customers c LEFT JOIN pv_contacts k ON k.customer_id = c.printavo_id WHERE c.printavo_id = $1 LIMIT 100`,
    [customerId],
  );
  if (!rows.length) return null;
  return {
    customerId, name: rows[0]!.company_name ?? `Printavo customer ${customerId}`,
    contacts: rows.filter((r) => r.full_name || r.email).map((r) => ({ name: r.full_name ?? "", email: r.email ?? "" })),
  };
}
