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
}

export interface SourceDescription {
  kind: "synthetic_fixture";
  label: string;
  /** Always false for the fixture: no real Chipply source is connected. */
  connected: false;
  accounts: { bankAccountName: string; expenseAccountName: string };
}

export interface CandidateSource {
  describe(): SourceDescription;
  listCandidates(): Promise<ChipplyCheckCandidate[]>;
}

export interface Hold { code: string; message: string }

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
  payeeSource: "chipply_notes" | "verified_prior_check";
  bankAccountName: string;
  expenseAccountName: string;
  memo: string;
  sourceLinks: SourceLink[];
}

export type VendorPlan =
  | { kind: "reuse"; vendorId: string; displayName: string }
  | { kind: "create" }
  | { kind: "unavailable"; reason: string };

export interface ProviderVendor {
  id: string;
  displayName: string;
  printOnCheckName: string | null;
  billAddr: Address | null;
  active: boolean;
}
export interface ProviderAccount { id: string; name: string; accountType: string; active: boolean }
export interface ProviderPayment { id: string; kind: "check" | "bill_payment" | "other_purchase"; amount: string; txnDate: string; privateNote: string | null }
export interface ProviderCheck {
  id: string;
  paymentType: string;
  printStatus: string | null;
  totalAmt: string;
  vendorId: string | null;
  bankAccountId: string | null;
  remitTo: Address | null;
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

export class ProviderUncertainError extends Error { readonly uncertain = true }
export class ProviderRejectedError extends Error { readonly rejected = true }

/** Accounting provider. Only a QuickBooks SANDBOX implementation exists; live mode does not. */
export interface ChecksProvider {
  readonly mode: "sandbox";
  /** Throws unless a sandbox company is connected; returns its name for display. */
  companyName(): Promise<string>;
  findVendorsByDisplayName(name: string): Promise<ProviderVendor[]>;
  getVendor(id: string): Promise<ProviderVendor | null>;
  createVendor(input: { displayName: string; printOnCheckName: string; billAddr: Address }, requestId: string): Promise<{ id: string }>;
  findAccountsByName(name: string): Promise<ProviderAccount[]>;
  findOpenBills(vendorId: string): Promise<Array<{ id: string; balance: string }>>;
  findPaymentsToVendorSince(vendorId: string, since: string): Promise<ProviderPayment[]>;
  createCheck(input: CheckInput, requestId: string): Promise<{ id: string }>;
  getCheck(id: string): Promise<ProviderCheck | null>;
}

export type ReviewState =
  | "draft" | "held" | "approved" | "vendor_created" | "check_created" | "stopped_changed" | "uncertain";

export interface ReviewEvent { at: string; by: string; action: string; detail?: string }

export interface Review {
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
  vendor: { id: string; displayName: string; createdByHub: boolean; verifiedAt: string } | null;
  check: { id: string; amount: string; printStatus: string; verifiedAt: string } | null;
  sandboxCompany: string | null;
  attempts: { vendor: number; check: number };
  uncertain: { stage: "vendor" | "check"; intentId: string; at: string } | null;
  events: ReviewEvent[];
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
  /** Serializes all workflow actions for one store across requests/processes. */
  withStoreLock<T>(storeId: string, fn: () => Promise<T>): Promise<T>;
}
