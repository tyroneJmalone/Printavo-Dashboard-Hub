import { format } from "date-fns";

/**
 * Read-only display of the exact customer-email lookup the intake / queue ran
 * before asking "which customer?". Accepts both stored shapes: the intake
 * summary (`choices` always an array) and the raw queue lookup (`choice` for a
 * single match). Matching rules live on the server; nothing here decides.
 */

export interface LookupChoice {
  customerId: string;
  customerName: string;
  contactId: string;
  contactName: string | null;
  role: "primary" | "secondary";
}
export interface CustomerLookupData {
  status: "matched" | "choices" | "none" | "unverified";
  email: string | null;
  reason?: string | null;
  message: string;
  mirrorAsOf: string | null;
  mirrorFresh?: boolean;
  choices?: LookupChoice[];
  choice?: LookupChoice;
  resolvedCustomerId?: string | null;
  checkedAt?: string;
}

const STATUS: Record<CustomerLookupData["status"], { label: string; cls: string }> = {
  matched: { label: "Matched one customer", cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  choices: { label: "On more than one customer", cls: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  none: { label: "No customer has this email", cls: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  unverified: { label: "Could not confirm", cls: "border-red-500/30 bg-red-500/10 text-red-300" },
};

const REASON: Record<string, string> = {
  missing_sender: "No customer email was found on the request",
  multiple_senders: "The request had more than one possible customer email",
  shop_address: "The email belongs to the shop, not a customer",
  stale: "The Hub's customer list is out of date",
  inactive_only: "The email is only on contacts or customers no longer in Printavo",
  unavailable: "The customer list could not be read",
};

const fmt = (iso: string | null | undefined) => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : format(d, "MMM d, yyyy h:mm a");
};

export function isCustomerLookup(v: unknown): v is CustomerLookupData {
  return !!v && typeof v === "object" && typeof (v as { status?: unknown }).status === "string"
    && (v as { status: string }).status in STATUS && typeof (v as { message?: unknown }).message === "string";
}

function choicesOf(l: CustomerLookupData): LookupChoice[] {
  if (l.choices && l.choices.length) return l.choices;
  return l.choice ? [l.choice] : [];
}

export function CustomerLookupBadge({ lookup }: { lookup: CustomerLookupData }) {
  const s = STATUS[lookup.status];
  return <span className={`inline-block rounded border px-1.5 py-px text-[10px] font-medium ${s.cls}`}>{s.label}</span>;
}

/** Full block for the intake detail page. */
export function CustomerLookupResult({ lookup }: { lookup: CustomerLookupData }) {
  const choices = choicesOf(lookup);
  const listDate = fmt(lookup.mirrorAsOf);
  const checked = fmt(lookup.checkedAt);
  const used = lookup.resolvedCustomerId ? choices.find((c) => c.customerId === lookup.resolvedCustomerId) : null;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <CustomerLookupBadge lookup={lookup} />
        {used && <span className="text-emerald-300">Used: {used.customerName}</span>}
      </div>
      <dl className="grid grid-cols-[130px_1fr] gap-y-1.5">
        <dt className="text-slate-500">Email checked</dt>
        <dd className="text-slate-200 break-all">{lookup.email ?? "—"}</dd>
        <dt className="text-slate-500">Customer list as of</dt>
        <dd className="text-slate-200">
          {listDate ?? "Unknown"}
          {lookup.reason === "stale" && <span className="ml-2 text-[11px] text-amber-300">(out of date)</span>}
        </dd>
        {checked && (<><dt className="text-slate-500">Checked</dt><dd className="text-slate-300">{checked}</dd></>)}
        {lookup.status === "unverified" && lookup.reason && (
          <><dt className="text-slate-500">Why</dt><dd className="text-red-300">{REASON[lookup.reason] ?? lookup.reason}</dd></>
        )}
      </dl>
      {choices.length > 0 && (
        <div>
          <div className="text-xs text-slate-500 mb-1">{lookup.status === "matched" ? "Customer and contact" : "Customers with this email"}</div>
          <ul className="flex flex-col gap-1">
            {choices.map((c) => (
              <li key={`${c.customerId}:${c.contactId}`} className={`rounded-md border px-2 py-1 ${c.customerId === lookup.resolvedCustomerId ? "border-emerald-500/40 bg-emerald-500/5" : "border-slate-800"}`}>
                <span className="text-slate-200">{c.customerName}</span>
                <span className="text-slate-400"> · {c.contactName || "Unnamed contact"} ({c.role} contact)</span>
                <span className="ml-2 font-mono text-[10px] text-slate-500">customer {c.customerId}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-xs text-slate-400">{lookup.message}</p>
    </div>
  );
}

/** Compact line for queue rows. */
export function CustomerLookupInline({ lookup }: { lookup: CustomerLookupData }) {
  const choices = choicesOf(lookup);
  const listDate = fmt(lookup.mirrorAsOf);
  return (
    <span className="flex flex-col gap-0.5 rounded-md border border-slate-800 bg-[#020617] px-2 py-1">
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="text-slate-500">Email lookup</span>
        <CustomerLookupBadge lookup={lookup} />
        {lookup.email && <span className="text-slate-300 break-all">{lookup.email}</span>}
      </span>
      {choices.length > 0 && (
        <span className="text-slate-300">
          {choices.map((c) => `${c.customerName} (${c.contactName || "unnamed contact"})`).join("; ")}
        </span>
      )}
      {lookup.status === "unverified" && lookup.reason && <span className="text-red-300">{REASON[lookup.reason] ?? lookup.reason}</span>}
      <span className="text-[10px] text-slate-500">Customer list as of {listDate ?? "unknown"}</span>
    </span>
  );
}
