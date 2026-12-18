import type { AuditEntry, DraftOverride, EditableField, InternalNote } from "./ChipplyDraftEditor";

/** Shared shapes and helpers for Finance → Chipply Checks (page, This week view and store drawer). */
export type Address = { line1: string; line2?: string | null; city: string; state: string; postalCode: string };
export type Hold = {
  nameOnly?: boolean;
  compatibleVendorIds?: string[];
  fragment?: string; confirmationToken?: string;
  code: string; message: string;
  /** vendor_mismatch only: the exact-name vendor's details. */
  vendor?: { id: string; displayName: string; printOnCheckName: string; billAddr: Address | null; addressText: string | null; nameDiffers: boolean; addrDiffers: boolean };
};
export type Draft = {
  storeId: string; eventId: string | null; storeName: string; organizationName: string; reportFinalizedAt: string | null;
  fundraisingTotal: string; orgFeesDeducted: string; cardFeesNotDeducted: string; amount: string;
  payeeName: string; printOnCheckName: string; mailingAddress: Address; payeeSource: "chipply_notes" | "verified_prior_check" | "staff_override" | "qb_check_history";
  bankAccountName: string; expenseAccountName: string; memo: string; sourceLinks: { label: string; url: string }[];
  editedFields?: EditableField[]; amountAdjustment?: string;
};
export type VendorPlan = { kind: "reuse"; vendorId: string; displayName: string; printsAs?: string } | { kind: "create" } | { kind: "unavailable"; reason: string };
export type Review = {
  external?: { at:string; by:string; reason:string };
  storeId: string; state: "draft" | "held" | "approved" | "vendor_created" | "check_created" | "stopped_changed" | "uncertain";
  draft: Draft | null; draftHash: string | null; holds: Hold[]; vendorPlan: VendorPlan;
  stagedAt: string; stagedBy: string; approvedAt: string | null; approvedBy: string | null; approvedHash: string | null;
  vendor: { id: string; displayName: string; createdByHub: boolean; intuitTid?: string | null; confirmedBy?: string | null } | null;
  check: { id: string; amount: string; printStatus: string; intuitTid?: string | null; confirmedBy?: string | null } | null;
  sandboxCompany: string | null; events: { at: string; by: string; action: string; detail?: string }[];
  environment?: "sandbox" | "production";
  sourceDraft?: Draft | null; overrides?: Partial<Record<EditableField, DraftOverride>>; editRevision?: number; notes?: InternalNote[]; audit?: AuditEntry[];
  vendorDecision?: VendorDecision | null; vendorCandidates?: VendorCandidate[]; vendorNearMisses?: VendorNearMiss[];
  payeePick?: PayeePick | null;
  payeeLookup?: { at: string; by: string; since: string; vendorsScanned: number; suggestions: PayeeSuggestion[] } | null;
};
export type PastCheck = { id: string; date: string; amount: string; hubCheck: boolean };
/** A QuickBooks vendor paid by check before that may be this organization (suggestion only). */
export type PayeeSuggestion = {
  evidence?: string;
  vendorId: string; displayName: string; companyName: string | null; printOnCheckName: string; mailingAddress: Address | null;
  addressText: string | null; addressComplete: boolean; checkCount: number; recentChecks: PastCheck[]; score: number; reasons: string[];
};
export type PayeePick = { checkOnly?: { revision: string; partial: string | null };  addressConfirmation?: { token: string; fragment: string; by: string; at: string }; vendorId: string; displayName: string; printOnCheckName: string; mailingAddress: Address; lastCheck: PastCheck | null; reason: string; by: string; at: string };
/** An active vendor at the payee's mailing address whose name differs (suggestion only). */
export type VendorCandidate = { id: string; displayName: string; companyName: string | null; printOnCheckName: string; billAddr: Address; addressText?: string; reasons: string[] };
/** Name points at the payee but the address differs: shown for information, never selectable. */
export type VendorNearMiss = { id: string; displayName: string; addressText: string; reasons: string[] };
export type VendorDecision =
  | { kind: "link"; vendorId: string; displayName: string; printOnCheckName: string; payeeName: string; mailingAddress: Address; reason: string; by: string; at: string }
  | { kind: "create_new"; candidateIds: string[]; payeeName: string; mailingAddress: Address; reason: string; by: string; at: string }
  | { kind: "accept_draft_address"; vendorId: string; displayName: string; vendorAddressText: string; payeeName: string; mailingAddress: Address; reason: string; by: string; at: string };
export type Confirmation = {
  id: string; stage: "vendor" | "check"; expiresAt: string;
  summary: { companyName: string; payeeName: string; printOnCheckName: string; amount: string; bankAccountName: string; expenseAccountName: string;
    linkedVendor?: { id: string; displayName: string; printsAs: string } };
};
export type Candidate = {
  fetchedAt?: string | null;
  summarySavedAt?: string | null;
  storeId: string; eventId: string | null; storeName: string; organizationName: string; closedAt: string | null;
  label: string | null; amount: string | null; payeeName: string | null; eligible: boolean; sourceHolds: Hold[]; review: Review | null;
  /** Source draft hash (no staff edits); used to approve unstaged stores in one click. */
  draftHash?: string | null;
  hubStore: { id: string; storeName: string } | null; hubStoreStatus: "linked" | "key_not_found" | "no_stable_key";
};
export type Overview = {
  source: { kind: string; label: string; connected: boolean; accounts: { bankAccountName: string; expenseAccountName: string } };
  environment?: "sandbox" | "production";
  sandbox: { enabled: boolean; connected: boolean; reauthorizationRequired: boolean; disabledReasons: string[]; liveMode: "unavailable" | "available" };
  policy?: { amountCeiling: string | null; batchesEnabled: boolean; requireWriteConfirmation: boolean; accountsPinned: boolean };
  writesEnabled: boolean; writesDisabledReason: string | null;
  candidates: Candidate[];
};
export type Intake = {
  channel: "missive"; readOnly: true; note: string;
  items: Array<{
    messageId: string; threadId: string; subject: string; deliveredAt: string;
    storeNameInEmail: string | null; closedAtInEmail: string | null; fundraisingReportedInEmail: string | null;
    missiveUrl: string | null; payoutStatus: "not_finalized_email_only"; hubStoreLink: { status: "no_stable_key"; reason: string };
  }>;
};
export type Action = "approve" | "vendor" | "check" | "reconcile";

export const CHECKS_BASE = `${import.meta.env.BASE_URL}api/finance/chipply-checks`;
export const CHECKS_KEY = ["/api/finance/chipply-checks"];

export const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" }) : "—";
export const fmtDate = (d: string | null) => d ? new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC" }) : "—";
/** Calendar day of an instant, in Eastern time. */
export const easternDay = (iso: string | null) => iso ? new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" }) : "—";
/** QuickBooks Online deep links (production company only). */
export const qboCheckUrl = (id: string) => `https://app.qbo.intuit.com/app/check?txnId=${encodeURIComponent(id)}`;
export const qboVendorUrl = (id: string) => `https://app.qbo.intuit.com/app/vendordetail?nameId=${encodeURIComponent(id)}`;
export const addressLines = (a: Address) => [a.line1, a.line2, `${a.city}, ${a.state} ${a.postalCode}`].filter(Boolean) as string[];

/** When the check was written to QuickBooks (Print Later), from the review's own activity. */
export function checkWrittenAt(r: Review | null | undefined): string | null {
  if (!r?.check) return null;
  for (let i = r.events.length - 1; i >= 0; i--) {
    const e = r.events[i];
    if (e.action === "check_created" || e.action === "reconciled") return e.at;
  }
  return null;
}

export const STATE_LABEL: Record<Review["state"], { text: string; cls: string }> = {
  draft: { text: "Ready for review", cls: "bg-sky-500/10 text-sky-300 border-sky-500/30" },
  held: { text: "Held", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
  approved: { text: "Approved", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  vendor_created: { text: "Vendor created", cls: "bg-[#059669]/10 text-[#34d399] border-[#059669]/30" },
  check_created: { text: "Check created — Print Later", cls: "bg-[#059669]/20 text-[#34d399] border-[#059669]/40" },
  stopped_changed: { text: "Stopped — draft changed", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
  uncertain: { text: "Needs reconcile", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
};

export function Pill({ children, cls }: { children: React.ReactNode; cls: string }) {
  return <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded border whitespace-nowrap ${cls}`}>{children}</span>;
}
