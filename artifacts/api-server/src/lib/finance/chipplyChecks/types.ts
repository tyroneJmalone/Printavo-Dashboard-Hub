import type { BatchConfirmation, CheckBatch } from "./batch";
/**
 * Finance → Chipply Checks (DEVELOPMENT ONLY, sandbox workflow).
 * Shared shapes for the candidate source, the payout draft, holds, provider
 * access and the durable review record.
 */

export interface Address {
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  postalCode: string;
}

export interface SourceLink { label: string; url: string }

/** One Chipply store-close row from an authorized source (or the synthetic fixture). */
export interface ChipplyCheckCandidate {
  storeId: string;
  eventId: string | null;
  storeName: string;
  organizationName: string;
  closedAt: string | null;
  /** Manual label applied by staff; only "check_ready" rows are eligible. */
  label: "check_ready" | null;
  labeledBy: string | null;
  /**
   * Stable Hub store key (Sales → Chipply Stores, chipply_stores.id) when the
   * SOURCE supplies it explicitly. Never inferred from store or organization
   * names. Synthetic fixture rows always carry null.
   */
  chipplyStoreId: string | null;
  fetchedAt?: string | null;
  summarySavedAt?: string | null;
  hasAccountSummary?: boolean;
  partialInstructions?: boolean;
  pendingEmail?: boolean;
  report: {
    status: "finalized" | "draft";
    finalizedAt: string | null;
    fundraisingTotal: string;
    orgFees: Array<{ description: string; amount: string; verified: boolean }>;
    /** Card processing fees are shown for context and are NEVER deducted. */
    cardFees: string;
    url: string | null;
  } | null;
  /** Chipply store notes — the primary payee source. */
  notes: {
    payeeName: string | null;
    printOnCheckName: string | null;
    mailingAddress: Address | null;
    sourceUrl: string | null;
  } | null;
  /** Prior checks to the same organization, as recorded by an authorized source. */
  priorChecks: Array<{
    payeeName: string;
    printOnCheckName: string;
    mailingAddress: Address;
    verified: boolean;
    date: string;
    reference: string;
  }>;
  /** A payout already recorded against this store by the source. */
  recordedPayout: { reference: string } | null;
  sourceLinks: SourceLink[];
  /** Holds the source itself found (e.g. two Chipply reports disagree). Always blocking. */
  sourceHolds?: Hold[];
  /** Other names for this organization (Printavo customer, invoice names), used only as vendor-suggestion evidence. */
  relatedNames?: Array<{ label: string; value: string }>;
  /**
   * Hub-side overlay, never from the source: the payee an admin picked from earlier
   * QuickBooks checks. undefined = use the one saved on the review; null = none.
   */
  payeePick?: PayeePick | null;
}

/** One earlier QuickBooks check, as shown with a payee suggestion. */
export interface PastCheck { id: string; date: string; amount: string; hubCheck: boolean }
/** Every vendor paid by check since a date, with those checks (reads only). */
export interface CheckPayee { vendorId: string; checks: PastCheck[] }
/** A QuickBooks vendor paid by check before that may be this store's organization. */
export interface PayeeSuggestion {
  evidence?: string;
  vendorId: string; displayName: string; companyName: string | null; printOnCheckName: string;
  mailingAddress: Address | null; addressText: string | null; addressComplete: boolean;
  checkCount: number; recentChecks: PastCheck[]; score: number; reasons: string[];
}
/**
 * Admin's pick from QuickBooks check history when Chipply lists no payee. The draft pays this
 * existing vendor exactly as QuickBooks has it; the Hub never creates a vendor from a pick.
 */
export interface PayeePick {
  checkOnly?: { companyKey: string; evidence: string; vendorSnapshot: string; revision: string; partial: string | null };
  pendingName?: string;
  addressConfirmation?: { token: string; fragment: string; by: string; at: string };
  vendorId: string; displayName: string; printOnCheckName: string; mailingAddress: Address;
  lastCheck: PastCheck | null; reason: string; by: string; at: string;
}

export interface SourceDescription {
  /** synthetic_fixture: development only. hub_chipply_stores: the published Hub's real source. */
  kind: "synthetic_fixture" | "hub_chipply_stores";
  label: string;
  /** False for the fixture; true for the real Hub store source. */
  connected: boolean;
  accounts: { bankAccountName: string; expenseAccountName: string };
}

export interface CandidateSource {
  describe(): SourceDescription;
  listCandidates(): Promise<ChipplyCheckCandidate[]>;
}

export interface Hold {
  nameOnly?: boolean;
  compatibleVendorIds?: string[];
  fragment?: string;
  confirmationToken?: string;
  code: string;
  message: string;
  /** vendor_mismatch only: the exact-name vendor's details, so staff can compare and resolve. */
  vendor?: { id: string; displayName: string; printOnCheckName: string; billAddr: Address | null; addressText: string | null; nameDiffers: boolean; addrDiffers: boolean };
}

/** Everything an approver signs off on. Its hash pins the approval. */
export interface PayoutDraft {
  storeId: string;
  eventId: string | null;
  storeName: string;
  organizationName: string;
  reportFinalizedAt: string | null;
  fundraisingTotal: string;
  orgFeesDeducted: string;
  cardFeesNotDeducted: string;
  amount: string;
  payeeName: string;
  printOnCheckName: string;
  mailingAddress: Address;
  payeeSource: "chipply_notes" | "verified_prior_check" | "staff_override" | "qb_check_history";
  bankAccountName: string;
  expenseAccountName: string;
  memo: string;
  sourceLinks: SourceLink[];
  /** Present only on staff-edited drafts (absent keys keep unedited hashes stable). */
  editedFields?: EditableField[];
  /** Edited amount minus the source amount, when the amount was edited. */
  amountAdjustment?: string;
  /** Hash of the source-built draft the edits were applied to. */
  addressConfirmationToken?: string;
  sourceDraftHash?: string;
}

/** Fields a check reviewer may edit on one review draft. Nothing else is editable. */
export const EDITABLE_FIELDS = ["payeeName", "printOnCheckName", "mailingAddress", "amount", "memo"] as const;
export type EditableField = typeof EDITABLE_FIELDS[number];
/**
 * Every manual change to check details — including the printed memo and
 * restoring a source value — needs a nonblank internal reason note (Tyler,
 * 2026-12-04). Notes-only comments never need one.
 */
export const NOTE_REQUIRED: ReadonlySet<EditableField> = new Set(EDITABLE_FIELDS);

/** One active staff edit. Applies to this review draft only — never the source, vendor or store. */
export interface DraftOverride {
  field: EditableField;
  value: string | Address;
  /** The source value when the edit was saved; a later source change holds the draft. */
  sourceValue: string | Address;
  /** Internal note explaining the edit (null for memo-only edits saved without one). */
  noteId: string | null;
  auditId: string;
  by: string;
  at: string;
}

/**
 * INTERNAL reviewer note. Visible only to authorized check reviewers. Never part
 * of the draft, its hash, the printed memo, any QuickBooks payload, events,
 * logs, mail or exports. Append-only: a correction is a new note that names
 * the note it corrects.
 */
export interface InternalNote {
  id: string;
  at: string;
  by: string;
  text: string;
  /** Audit entry this note explains (edit saves), or null for a notes-only entry. */
  auditId: string | null;
  correctsNoteId: string | null;
}

export interface AuditFieldChange {
  field: EditableField;
  action: "edited" | "reverted";
  before: string | Address;
  after: string | Address;
}

/** Immutable record of one saved edit. Never rewritten or trimmed. */
export interface AuditEntry {
  id: string;
  at: string;
  by: string;
  changes: AuditFieldChange[];
  noteId: string | null;
  /** True when the saved change cleared an existing approval. */
  clearedApproval: boolean;
}

export type VendorPlan =
  /** printsAs is set when an admin linked an existing vendor: the check prints the vendor's own name. */
  | { kind: "reuse"; vendorId: string; displayName: string; printsAs?: string | null }
  | { kind: "create" }
  | { kind: "unavailable"; reason: string };

export interface ProviderVendor {
  id: string;
  displayName: string;
  printOnCheckName: string | null;
  billAddr: Address | null;
  active: boolean;
  /** The vendor's Company field (QuickBooks CompanyName), when present. */
  companyName?: string | null;
  /** Every billing-address line plus city/state/ZIP as QuickBooks stores them (the name often sits on line 1). */
  addressText?: string | null;
}

/** An existing vendor at the payee's exact mailing address, with the evidence shown to the admin. */
export interface VendorCandidate {
  id: string;
  displayName: string;
  companyName: string | null;
  printOnCheckName: string;
  billAddr: Address;
  /** The vendor's address as QuickBooks shows it. */
  addressText?: string;
  reasons: string[];
}
/** A vendor whose name points at the payee but whose address differs — shown for information, never selectable. */
export interface VendorNearMiss { id: string; displayName: string; addressText: string; reasons: string[] }

/**
 * Admin decision when no vendor matches the payee exactly. Bound to the payee name and
 * mailing address it was made for; any change to either makes it stale (a hold).
 */
export type VendorDecision =
  | { kind: "link"; vendorId: string; displayName: string; printOnCheckName: string; payeeName: string; mailingAddress: Address; reason: string; by: string; at: string }
  | { kind: "create_new"; candidateIds: string[]; payeeName: string; mailingAddress: Address; reason: string; by: string; at: string }
  /**
   * The vendor named exactly as the payee prints the same name but has a different (or no)
   * address on file. An admin accepted that THIS check carries the draft's address; the
   * vendor profile in QuickBooks is not changed. Bound to the payee name, the draft address,
   * the vendor id and the vendor's address as it was when accepted; any change makes it stale.
   */
  | { kind: "accept_draft_address"; vendorId: string; displayName: string; vendorAddressText: string; payeeName: string; mailingAddress: Address; reason: string; by: string; at: string };
export interface ProviderAccount { id: string; name: string; accountType: string; active: boolean }
export interface ProviderPayment { id: string; kind: "check" | "bill_payment" | "other_purchase"; amount: string; txnDate: string; privateNote: string | null }
export interface ProviderCheck {
  date?: string; number?: string;
  id: string;
  paymentType: string;
  printStatus: string | null;
  totalAmt: string;
  vendorId: string | null;
  bankAccountId: string | null;
  remitTo: Address | null;
  /** Every remit-to line as QuickBooks stores it (it often puts the payee name on line 1). */
  remitText?: string | null;
  privateNote: string | null;
}
export interface CheckInput {
  vendorId: string;
  bankAccountId: string;
  expenseAccountId: string;
  amount: string;
  memo: string;
  remitTo: Address;
  privateNote: string;
}

/** Intuit troubleshooting id carried by a provider error, when QuickBooks returned one. */
export class ProviderUncertainError extends Error { readonly uncertain = true; constructor(message: string, public intuitTid: string | null = null) { super(message); } }
export class ProviderRejectedError extends Error { readonly rejected = true; constructor(message: string, public intuitTid: string | null = null) { super(message); } }

export type ChecksEnvironment = "sandbox" | "production";
/** Result of a create call: the new id plus Intuit's troubleshooting id for the request. */
export interface CreateResult { id: string; intuitTid?: string | null }

/**
 * Accounting provider. "sandbox" = QuickBooks sandbox (development only);
 * "production" = the connected live company (published Hub only, own switch).
 */
export interface ChecksProvider {
  fundraising?: (account:string,since:string,until:string)=>ReturnType<typeof import("./registerReads").readFundraising>;
  readonly mode: ChecksEnvironment;
  /** Throws unless a sandbox company is connected; returns its name for display. */
  companyKey?(): Promise<string>;
  companyName(): Promise<string>;
  findVendorsByDisplayName(name: string): Promise<ProviderVendor[]>;
  /** Every active vendor (reads only), for possible-match suggestions. Optional: absent = no suggestions. */
  listActiveVendors?(): Promise<ProviderVendor[]>;
  getVendor(id: string): Promise<ProviderVendor | null>;
  createVendor(input: { displayName: string; printOnCheckName: string; billAddr: Address }, requestId: string): Promise<CreateResult>;
  findAccountsByName(name: string): Promise<ProviderAccount[]>;
  findOpenBills(vendorId: string): Promise<Array<{ id: string; balance: string }>>;
  findPaymentsToVendorSince(vendorId: string, since: string): Promise<ProviderPayment[]>;
  /** Every vendor paid by check since a date (reads only). Optional: absent = no payee lookup. */
  findCheckPayeesSince?(since: string): Promise<CheckPayee[]>;
  /** Every check/purchase since a date whose private note carries the marker, whatever its payee. */
  findMarkedChecksSince(marker: string, since: string): Promise<ProviderPayment[]>;
  createCheck(input: CheckInput, requestId: string): Promise<CreateResult>;
  getCheck(id: string): Promise<ProviderCheck | null>;
}

export type ReviewState =
  | "draft" | "held" | "approved" | "vendor_created" | "check_created" | "stopped_changed" | "uncertain";

export interface ReviewEvent { at: string; by: string; action: string; detail?: string }

export interface Review {
  external?: { row: import("./registerReads").RegisterCheck; company:string; account:string; storeName:string; eventId:string; by:string; at:string; reason:string };
  storeId: string;
  state: ReviewState;
  draft: PayoutDraft | null;
  draftHash: string | null;
  holds: Hold[];
  vendorPlan: VendorPlan;
  stagedAt: string;
  stagedBy: string;
  approvedAt: string | null;
  approvedBy: string | null;
  approvedHash: string | null;
  vendor: { id: string; displayName: string; createdByHub: boolean; verifiedAt: string; intuitTid?: string | null; confirmedBy?: string | null } | null;
  check: { date?:string; number?:string; account?:string; company?:string; id: string; amount: string; printStatus: string; verifiedAt: string; intuitTid?: string | null; confirmedBy?: string | null } | null;
  sandboxCompany: string | null;
  attempts: { vendor: number; check: number };
  /**
   * Set durably BEFORE any write request is sent (inFlight) and kept when the outcome is unknown.
   * While set, the review cannot be re-staged, edited, approved or written; only a read-only
   * reconcile clears it. priorState is informational only.
   */
  uncertain: { stage: "vendor" | "check"; intentId: string; at: string; inFlight?: boolean; priorState?: ReviewState } | null;
  events: ReviewEvent[];
  /** The draft built from the source alone, before staff edits (null on older records). */
  sourceDraft?: PayoutDraft | null;
  overrides?: Partial<Record<EditableField, DraftOverride>>;
  /** Increments on every saved edit; edits must name the revision they were made against. */
  editRevision?: number;
  /** Append-only internal notes (reviewers only). */
  notes?: InternalNote[];
  /** Append-only audit of saved edits. */
  audit?: AuditEntry[];
  /** Which QuickBooks environment this review writes to (absent on older sandbox records). */
  environment?: ChecksEnvironment;
  /**
   * Production only: the pending second confirmation for the next write. Bound
   * to the approved hash and the exact values shown; single use; expires quickly.
   */
  pendingConfirmation?: WriteConfirmation | null;
  /** Append-only record of every production write attempt (who confirmed, intuit_tid, result). */
  writeLog?: WriteLogEntry[];
  /** Admin choice of an existing vendor (or "create a new one") when no exact match exists. */
  vendorDecision?: VendorDecision | null;
  /** Possible existing vendors found at the last evaluation (same address, no exact name match). */
  vendorCandidates?: VendorCandidate[];
  /** Vendors whose name points at the payee but at a different address (information only). */
  vendorNearMisses?: VendorNearMiss[];
  /** Admin's pick of an earlier QuickBooks check payee (only when Chipply lists no payee). */
  payeePick?: PayeePick | null;
  /** Last on-demand search of QuickBooks check history for this store (admin-triggered). */
  payeeLookup?: { bulkSalesId?: string; at: string; by: string; since: string; vendorsScanned: number; suggestions: PayeeSuggestion[] } | null;
}

export interface ConfirmationSummary {
  companyName: string;
  payeeName: string;
  printOnCheckName: string;
  amount: string;
  bankAccountName: string;
  expenseAccountName: string;
  /** Existing vendor chosen by an admin, and the name QuickBooks will print on the check. */
  linkedVendor?: { id: string; displayName: string; printsAs: string } | null;
}
export interface WriteConfirmation {
  id: string;
  stage: "vendor" | "check";
  approvedHash: string;
  summary: ConfirmationSummary;
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
}
export interface WriteLogEntry {
  at: string;
  stage: "vendor" | "check";
  approvedBy: string | null;
  confirmedBy: string;
  companyName: string;
  outcome: "created" | "rejected" | "unconfirmed";
  resultId: string | null;
  intuitTid: string | null;
}

export interface Intent {
  id: string;
  stage: "vendor" | "check";
  storeId: string;
  approvedHash: string;
  requestId: string;
  state: "claimed" | "succeeded" | "uncertain" | "rejected";
  resultId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChecksStore {
  getReview(storeId: string): Promise<Review | null>;
  listReviews(): Promise<Review[]>;
  saveReview(review: Review): Promise<void>;
  /** Inserts only when absent; returns the existing intent otherwise. */
  claimIntent(intent: Intent): Promise<{ claimed: boolean; intent: Intent }>;
  saveIntent(intent: Intent): Promise<void>;
  getIntent(id: string): Promise<Intent | null>;
  /** All write intents ever claimed for one store, whatever draft hash they were bound to. */
  listIntentsForStore(storeId: string): Promise<Intent[]>;
  /** Serializes all workflow actions for one store across requests/processes. */
  withStoreLock<T>(storeId: string, fn: () => Promise<T>): Promise<T>;
  /** Inserts the batch only when its id is absent; returns the existing batch otherwise. */
  claimBatch(batch: CheckBatch): Promise<{ claimed: boolean; batch: CheckBatch }>;
  saveBatch(batch: CheckBatch): Promise<void>;
  getBatch(id: string): Promise<CheckBatch | null>;
  listBatches(): Promise<CheckBatch[]>;
  /** One-time batch approval confirmation (single use; see takeBatchConfirmation). */
  saveBatchConfirmation(c: BatchConfirmation): Promise<void>;
  /** Atomically removes and returns the confirmation, so it can be used only once. */
  takeBatchConfirmation(id: string): Promise<BatchConfirmation | null>;
}
