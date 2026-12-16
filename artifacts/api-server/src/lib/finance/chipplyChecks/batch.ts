import { createHash } from "node:crypto";
import type { Address } from "./types";

/**
 * Chipply Checks batch submission results + the one summary email per batch.
 *
 * Status words are deliberate:
 *  - queued: QuickBooks confirmed the check by read-back (Print Later). Never
 *    "paid", "printed" or "mailed".
 *  - held: not submitted (a hold, missing vendor approval, stale approval…).
 *  - failed: QuickBooks definitively rejected the request.
 *  - unconfirmed: the response was ambiguous. Reconciliation is needed; the
 *    purchase is never retried automatically.
 */
export type BatchItemStatus = "queued" | "held" | "failed" | "unconfirmed";

export interface BatchItem {
  storeId: string;
  storeName: string;
  eventId: string | null;
  approvedHash: string;
  /** Approved draft amount (what was asked for). */
  amount: string | null;
  status: BatchItemStatus;
  checkId: string | null;
  /** Amount QuickBooks read back for a queued check. */
  verifiedAmount: string | null;
  /** Hub-only explanation. Never copied into the email. */
  detail: string;
  /** One-click approval batches: the vendor used for the check, and whether this batch created it. */
  vendorId?: string | null;
  vendorCreated?: boolean;
  /** Latest read-only batch reconcile for an item that ended "unconfirmed". */
  reconciliation?: BatchItemReconciliation;
}

/**
 * Batch reconcile outcomes (read-only; nothing is ever re-sent):
 *  - check_found: the marked check was read back → queued.
 *  - vendor_found: the new vendor was read back; the check was never sent → held.
 *  - not_found: no single exact match → still unconfirmed.
 *  - resolved: no longer unconfirmed (reconciled elsewhere) and no check → held.
 *  - different_approval: the store now has another approval → still unconfirmed here.
 *  - error: the read could not finish → still unconfirmed.
 */
export type BatchReconcileOutcome = "check_found" | "vendor_found" | "not_found" | "resolved" | "different_approval" | "error";
export interface BatchItemReconciliation { at: string; by: string; outcome: BatchReconcileOutcome; detail: string }
export interface BatchReconcileResult { storeId: string; storeName: string; outcome: BatchReconcileOutcome; status: BatchItemStatus; detail: string }

/**
 * One-click weekly approval: the exact values the admin confirms for each
 * check, read fresh from the drafts and QuickBooks. Writes compare against
 * these and stop if anything differs.
 */
export interface BatchConfirmationItem {
  storeId: string;
  storeName: string;
  eventId: string | null;
  /** The reviewed draft hash this approval is bound to. */
  draftHash: string;
  payeeName: string;
  printOnCheckName: string;
  amount: string;
  mailingAddress: Address;
  /** "create" = a NEW vendor is created as part of this approval. */
  vendor: { kind: "reuse"; vendorId: string; displayName: string } | { kind: "create"; displayName: string };
}
export interface BatchConfirmationExcluded { storeId: string; storeName: string; reason: string }
export interface BatchConfirmation {
  id: string;
  environment: "sandbox" | "production";
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  companyName: string;
  bankAccountName: string;
  expenseAccountName: string;
  items: BatchConfirmationItem[];
  /** Selected stores that will NOT be written, with the reason (nothing is written for them). */
  excluded: BatchConfirmationExcluded[];
  totalAmount: string;
  newVendorCount: number;
}

export interface BatchNotification {
  key: string;
  to: string;
  state: "claimed" | "previewed" | "sent" | "unconfirmed";
  mode: "preview" | "live";
  claimedAt: string;
  finishedAt: string | null;
  providerId: string | null;
  /** Exactly what was (or would have been) sent. */
  message: BatchEmail | null;
}

export interface CheckBatch {
  id: string;
  requestId: string;
  environment: "sandbox" | "production";
  submittedAt: string;
  submittedBy: string;
  completedAt: string | null;
  state: "running" | "complete";
  items: BatchItem[];
  notification: BatchNotification | null;
  /** Set for one-click approval batches: the single-use confirmation they executed. */
  kind?: "approved_checks" | "approve_and_queue";
  confirmationId?: string | null;
}

export interface BatchEmail { to: string; subject: string; text: string }

/**
 * The shared Mint inbox only (Tyler, 2026-12-04 — supersedes his work inbox).
 * No cc, no bcc. Delivery stays disabled in development (preview mailer).
 */
export const CHECK_BATCH_SUMMARY_RECIPIENT = "info@mintprintworks.com";

export interface BatchMailer {
  readonly mode: "preview" | "live";
  /** Must use idempotencyKey so a repeated call can never send twice. */
  send(email: BatchEmail, idempotencyKey: string): Promise<{ id: string | null }>;
}

/** Development preview: records the message on the batch, sends nothing. */
export function createPreviewMailer(): BatchMailer {
  return { mode: "preview", async send() { return { id: null }; } };
}

export const batchIdFor = (requestId: string) => `batch-${createHash("sha256").update(requestId).digest("hex").slice(0, 12)}`;

const cents = (s: string | null) => s && /^\d+(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : 0;
const money = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function batchTotals(b: CheckBatch) {
  const by = (st: BatchItemStatus) => b.items.filter(i => i.status === st);
  const queued = by("queued");
  return {
    queued: queued.length, queuedTotalCents: queued.reduce((n, i) => n + cents(i.verifiedAmount), 0),
    held: by("held").length, failed: by("failed").length, unconfirmed: by("unconfirmed").length,
  };
}

/**
 * The summary email to a SHARED inbox. Allowlisted aggregate content only:
 * batch reference, when, verified queued count and total, held / failed /
 * uncertain counts, and the sign-in-gated Hub link. No per-item lines, so no
 * store, organization or payee names, addresses, memo, internal notes,
 * bank/account details, credentials, raw provider messages or hold text.
 */
export function renderBatchEmail(b: CheckBatch, link: string | null): BatchEmail {
  const t = batchTotals(b);
  const date = new Date(b.submittedAt).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
  const lines = [
    `Chipply checks batch ${b.id}`,
    `Submitted: ${date} Eastern`,
    b.environment === "production" ? `Environment: QuickBooks (live company)` : `Environment: QuickBooks sandbox (development)`,
    "",
    `Queued in QuickBooks (confirmed): ${t.queued} check${t.queued === 1 ? "" : "s"}, total ${money(t.queuedTotalCents)}`,
    `Held (not submitted): ${t.held}`,
    `Failed (rejected by QuickBooks): ${t.failed}`,
    `Reconciliation needed (unconfirmed, not retried): ${t.unconfirmed}`,
    "",
    "Queued checks are Print Later only. Nothing has been printed, mailed or paid.",
    "Item details are in the Hub only.",
    "",
    `Review this batch in the Hub (sign-in and check-review permission required; the link alone grants no access): ${link ?? `Finance → Chipply Checks (/finance/chipply-checks?batch=${b.id})`}`,
  ];
  const attention = t.failed + t.unconfirmed;
  return {
    to: CHECK_BATCH_SUMMARY_RECIPIENT,
    subject: `[Hub] Chipply checks batch ${b.id}: ${t.queued} queued${t.held ? `, ${t.held} held` : ""}${attention ? `, ${attention} need attention` : ""}`,
    text: lines.join("\n"),
  };
}

/**
 * Private Hub link: path only unless an explicit https Hub base URL is
 * configured. It carries only the batch id — never a token or signature — so
 * it confers no access; the Hub routes enforce sign-in + check-review.
 */
export function batchLink(hubBaseUrl: string | null | undefined, batchId: string): string | null {
  if (!hubBaseUrl || !/^https:\/\/[^\s/]+/.test(hubBaseUrl)) return null;
  return `${hubBaseUrl.replace(/\/+$/, "")}/finance/chipply-checks?batch=${encodeURIComponent(batchId)}`;
}
