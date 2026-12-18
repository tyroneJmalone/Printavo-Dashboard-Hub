import { companyKey, linkConflict, parseCheckAddress, sourceEvidence, suggestionEvidence } from "./checkOnly";
import { partialAddressFits, checkOnlyDestinationMatches } from "./engine";
import { result } from "../../chipply/bulkFetch";
import { createHash, randomBytes } from "node:crypto";
import {
  compatiblePayeeName, activeOverrides, applyOverrides, buildDraft, completeAddress, draftHash, duplicateHolds, FIELD_LABEL, fromCents, overrideHolds,
  decisionFits, payeeLookupSince, providerFindings, rankPayeeSuggestions, sameAddress, sameFieldValue, sameText, toCents, vendorMatches,
  markerLookbackSince, canonicalJson, checkReadbackProblems,
} from "./engine";
import {
  ProviderRejectedError, ProviderUncertainError,
  EDITABLE_FIELDS, NOTE_REQUIRED,
  type Address, type AuditEntry, type AuditFieldChange, type CandidateSource, type ChecksProvider, type ChecksStore, type ChipplyCheckCandidate,
  type ChecksEnvironment, type ConfirmationSummary, type DraftOverride, type EditableField, type Hold, type Intent, type InternalNote,
  type PayeePick, type PayoutDraft, type Review, type VendorPlan, type WriteConfirmation, type WriteLogEntry,
} from "./types";
import {
  batchIdFor, batchLink, createPreviewMailer, renderBatchEmail, CHECK_BATCH_SUMMARY_RECIPIENT,
  type BatchConfirmation, type BatchConfirmationExcluded, type BatchConfirmationItem, type BatchItem, type BatchMailer, type CheckBatch,
  type BatchReconcileOutcome, type BatchReconcileResult,
} from "./batch";

/**
 * Finance → Chipply Checks workflow: draft → review → QuickBooks.
 * Development uses the sandbox provider + synthetic fixture; the published Hub
 * uses the live-company provider + real Hub stores (environment "production"),
 * which adds a per-check ceiling, pinned accounts, disabled batches by default
 * and a short-lived second confirmation before every vendor or check write.
 *
 *  - staging and review never call a write endpoint;
 *  - vendor creation and check creation are separate, explicitly approved stages;
 *  - each write re-evaluates the source and the sandbox first and stops if the
 *    approved draft hash no longer matches;
 *  - each write claims a durable intent before calling the provider, so a repeat
 *    click/request never sends a second create; an unconfirmed result is held as
 *    "uncertain" and only a read-only reconcile can clear it;
 *  - checks are Print Later only; nothing is sent or paid.
 */
export class ChecksError extends Error {
  constructor(public status: number, public code: string, message: string, public holds: Hold[] = []) { super(message); }
}

export interface ProviderAccess {
  /** Writes require the environment's own switch (sandbox: development flag; production: published-only flag). */
  writesEnabled: boolean;
  writesDisabledReason: string | null;
  sandbox: { enabled: boolean; connected: boolean; reauthorizationRequired: boolean; disabledReasons: string[] };
  /** Returns a provider only for a connected sandbox company; otherwise null. */
  provider(): Promise<ChecksProvider | null>;
}

export interface ChecksDeps {
  source: CandidateSource;
  store: ChecksStore;
  access: ProviderAccess;
  now?: () => Date;
  /**
   * Exact-ID lookup into Sales → Chipply Stores. Only ids the source supplied
   * are looked up; nothing is matched by name. Omitted → no store links.
   */
  hubStores?: (ids: string[]) => Promise<Array<{ id: string; storeName: string }>>;
  /** Batch summary mail. Defaults to the development preview (sends nothing). */
  mailer?: BatchMailer;
  /** Explicit https Hub base URL for the private batch link; omitted → path-only directions. */
  hubBaseUrl?: string | null;
  /** Which provider mode this service accepts. Defaults to "sandbox"; any other provider is refused. */
  environment?: ChecksEnvironment;
  policy?: ChecksPolicy;
}

export interface ChecksPolicy {
  /** Per-check ceiling (dollars, e.g. "2500.00"). Above it the draft is held. Null = no ceiling. */
  amountCeiling?: string | null;
  /** Batch submission. Defaults to on (sandbox); production passes false unless explicitly enabled. */
  batchesEnabled?: boolean;
  /** Every vendor/check write needs its own short-lived confirmation bound to the approved draft. */
  requireWriteConfirmation?: boolean;
  confirmationTtlMs?: number;
  /** How long a one-click batch approval confirmation stays valid. */
  batchConfirmationTtlMs?: number;
  /** Accounts chosen in settings, pinned by QuickBooks id. */
  pinnedAccounts?: () => { bankAccountId: string; expenseAccountId: string } | null;
}

export const DEFAULT_CONFIRMATION_TTL_MS = 2 * 60_000;
export const DEFAULT_BATCH_CONFIRMATION_TTL_MS = 10 * 60_000;
export const MAX_BATCH_ITEMS = 50;

/** How a vendor/check write was authorized: the per-write confirmation, or a confirmed one-click batch item. */
type WriteAuth = { confirmationId?: string | null; batch?: { item: BatchConfirmationItem; conf: BatchConfirmation } };

export const paymentMarker = (storeId: string) => `[hub-chipply-check:${storeId}]`;
const requestIdFor = (intentId: string) => createHash("sha256").update(intentId).digest("hex").slice(0, 36);
const WRITE_LOCKED = new Set(["vendor_created", "check_created", "uncertain"]);

export function createChecksService(deps: ChecksDeps) {
  const now = deps.now ?? (() => new Date());
  const ts = () => now().toISOString();
  const environment: ChecksEnvironment = deps.environment ?? "sandbox";
  const policy = deps.policy ?? {};
  const where = environment === "production" ? "QuickBooks" : "sandbox";
  const ceilingCents = policy.amountCeiling ? toCents(policy.amountCeiling) : null;

  async function loadCandidate(storeId: string) {
    const all = await deps.source.listCandidates();
    const c = all.find(x => x.storeId === storeId);
    if (!c) throw new ChecksError(404, "not_found", "That store is not in the candidate source");
    return { c, all };
  }

  /**
   * Source + Hub-side evaluation (no provider calls). Staff edits are applied
   * on top of the source draft; the source itself is never changed.
   */
  async function evaluateSource(c: ChipplyCheckCandidate, all: ChipplyCheckCandidate[], overrides?: Review["overrides"]) {
    const reviews = await deps.store.listReviews();
    // The admin's payee pick lives on the review; an explicit one on the candidate wins (unsaved choice).
    const payeePick = c.payeePick !== undefined ? c.payeePick : reviews.find(r => r.storeId === c.storeId)?.payeePick ?? null;
    const { draft: sourceDraft, holds } = buildDraft({ ...c, payeePick }, deps.source.describe().accounts);
    if (payeePick?.checkOnly) {
      if (sourceEvidence(c) !== payeePick.checkOnly.evidence) holds.push({code:"instructions_changed",message:"Store instructions or payout details changed. Undo the check-only address and review the source again."});
      if (sourceDraft) sourceDraft.addressConfirmationToken = payeePick.checkOnly.revision;
    }
    holds.push(...duplicateHolds(c, all, reviews));
    if (!sourceDraft) {
      if (activeOverrides(overrides).length) holds.push({ code: "override_without_source", message: "The source no longer produces a draft, so the saved edits cannot be applied." });
      return { sourceDraft: null, draft: null, holds, hash: null, payeePick };
    }
    holds.push(...overrideHolds(sourceDraft, overrides));
    const draft = applyOverrides(sourceDraft, overrides);
    if (ceilingCents !== null && (toCents(draft.amount) ?? Infinity) > ceilingCents) {
      holds.push({ code: "over_ceiling", message: `The check amount is above the $${fromCents(ceilingCents)} per-check limit. It is held for a manual decision outside the Hub.` });
    }
    return { sourceDraft, draft, holds, hash: draftHash(draft), payeePick };
  }

  async function evaluateFull(c: ChipplyCheckCandidate, all: ChipplyCheckCandidate[], provider: ChecksProvider | null, overrides?: Review["overrides"],
    vendorDecision?: Review["vendorDecision"]) {
    const base = await evaluateSource(c, all, overrides);
    if (!base.draft) return { ...base, findings: null };
    const pick = base.payeePick;
    if (pick && linkConflict(vendorDecision,pick)) base.holds.push({code:"vendor_link_conflict",message:"The existing vendor choice conflicts with this payee, printed name or address. Undo the conflicting choice first."});
    if (pick?.checkOnly && (!provider || await companyKey(provider) !== pick.checkOnly.companyKey))
      base.holds.push({code:"company_changed",message:"Reconnect the original QuickBooks company before using this check-only address."});
    const findings = await providerFindings(base.draft, provider, { ownPaymentMarker: paymentMarker(c.storeId), pinnedAccounts: policy.pinnedAccounts?.() ?? null,
      checkOnlyPick: pick?.checkOnly ? pick : undefined, vendorDecision: vendorDecision ?? null, relatedNames: c.relatedNames ?? [], now: now(), pickedVendorId: base.payeePick?.vendorId ?? null });
    return { ...base, holds: [...base.holds, ...findings.holds], findings };
  }

  /** Full evaluation when a sandbox is connected (reads only), else source-only with a note. */
  async function readOnlyEvaluate(c: ChipplyCheckCandidate, all: ChipplyCheckCandidate[], overrides: Review["overrides"], vendorDecision?: Review["vendorDecision"]) {
    const provider = deps.access.sandbox.connected ? await deps.access.provider().catch(() => null) : null;
    try { return await evaluateFull(c, all, provider, overrides, vendorDecision); }
    catch {
      const ev = { ...(await evaluateSource(c, all, overrides)), findings: null };
      ev.holds.push({ code: "sandbox_unreadable", message: `The ${where} company could not be read; vendor, bill and payout checks did not run.` });
      return ev;
    }
  }

  const event = (r: Review, by: string, action: string, detail?: string) => r.events.push({ at: ts(), by, action, ...(detail ? { detail } : {}) });

  async function requireProvider(): Promise<ChecksProvider> {
    if (!deps.access.writesEnabled) throw new ChecksError(409, "writes_disabled", deps.access.writesDisabledReason ?? "QuickBooks writes are disabled");
    const p = await deps.access.provider();
    if (!p) throw new ChecksError(409, "sandbox_not_connected", environment === "production"
      ? "Connect the QuickBooks company first (Settings → QuickBooks)" : "Connect a QuickBooks sandbox company first (Settings → QuickBooks sandbox)");
    // A provider for any other environment is refused outright (development can never write live).
    if (p.mode !== environment) throw new ChecksError(409, "live_unavailable", "That QuickBooks environment is not available here");
    return p;
  }

  /** Read-only provider for lookups: needs the connected company, not the writes switch. */
  async function readProvider(): Promise<ChecksProvider> {
    const p = deps.access.sandbox.connected ? await deps.access.provider().catch(() => null) : null;
    if (!p) throw new ChecksError(409, "sandbox_not_connected", `Connect ${where} first; the payee lookup reads its check history.`);
    if (p.mode !== environment) throw new ChecksError(409, "live_unavailable", "That QuickBooks environment is not available here");
    if (!p.findCheckPayeesSince || !p.listActiveVendors) throw new ChecksError(409, "lookup_unavailable", "This QuickBooks connection cannot search check history.");
    return p;
  }
  async function readHistory() {
    const p = await readProvider();
    const key = await companyKey(p);
    const since = payeeLookupSince(now());
    const [payees, vendors] = await Promise.all([p.findCheckPayeesSince!(since), p.listActiveVendors!()]);
    return {since,payees,vendors,key};
  }
  async function readPayeeSuggestions(c: ChipplyCheckCandidate, history = readHistory()) {
    const {since,payees,vendors,key}=await history;
    const suggestions = rankPayeeSuggestions(c, payees, vendors);
    for (const s of suggestions) if (!s.addressComplete) s.evidence = suggestionEvidence(c,s,key);
    return { since, vendorsScanned: payees.length, suggestions, key };
  }
  function assertPayeeOpen(review: Review) {
    if (review.check || review.state === "check_created") throw new ChecksError(409, "posted", "A check already exists for this draft.");
    if (review.vendor) throw new ChecksError(409, "vendor_exists", "This draft already has a vendor; the payee can no longer change.");
  }
  /** The lookup is only for stores where neither Chipply nor a verified prior check names the payee. */
  function assertNoSourcePayee(c: ChipplyCheckCandidate) {
    const { draft, holds } = buildDraft({ ...c, payeePick: null }, deps.source.describe().accounts);
    const named = !!draft || !holds.some(h => h.code === "missing_notes_no_verified_prior_check");
    if (named) throw new ChecksError(409, "payee_known", "Chipply or a verified prior check already names this payee, so there is nothing to look up.");
  }

  /** The name QuickBooks prints: a linked existing vendor prints its own name, otherwise the draft's. */
  const printedName = (d: PayoutDraft, plan?: VendorPlan | null) => plan?.kind === "reuse" && plan.printsAs ? plan.printsAs : d.printOnCheckName;
  const summaryOf = (d: PayoutDraft, companyName: string | null, plan?: VendorPlan | null): ConfirmationSummary => ({
    companyName: companyName ?? "", payeeName: d.payeeName, printOnCheckName: printedName(d, plan), amount: d.amount,
    bankAccountName: d.bankAccountName, expenseAccountName: d.expenseAccountName,
    ...(plan?.kind === "reuse" && plan.printsAs ? { linkedVendor: { id: plan.vendorId, displayName: plan.displayName, printsAs: plan.printsAs } } : {}),
  });

  /**
   * Production second confirmation: single use, bound to the stage, the approved
   * hash and the exact live values shown, and short-lived. Consumed before the write.
   */
  async function consumeConfirmation(review: Review, stage: "vendor" | "check", expectedHash: string, auth: WriteAuth,
    d: PayoutDraft, companyName: string | null, plan?: VendorPlan | null): Promise<WriteConfirmation | null> {
    if (auth.batch) {
      // One-click batch: the admin confirmed exactly these values for this draft. Anything different stops the write.
      const { item, conf } = auth.batch;
      const same = item.draftHash === expectedHash && companyName === conf.companyName && d.bankAccountName === conf.bankAccountName
        && d.expenseAccountName === conf.expenseAccountName && d.payeeName === item.payeeName && printedName(d, plan) === item.printOnCheckName
        && d.amount === item.amount && sameAddress(d.mailingAddress, item.mailingAddress);
      if (!same) {
        event(review, "system", "confirmation_stale", "Live values changed after the batch was confirmed");
        await deps.store.saveReview(review);
        throw new ChecksError(409, "confirmation_stale", "The company, payee, amount, address or accounts changed after the batch was confirmed. Nothing was written for this store.");
      }
      return null;
    }
    const confirmationId = auth.confirmationId;
    if (!policy.requireWriteConfirmation) return null;
    const pc = review.pendingConfirmation;
    if (!pc || !confirmationId || pc.id !== confirmationId || pc.stage !== stage || pc.approvedHash !== expectedHash) {
      throw new ChecksError(409, "confirmation_required", "Confirm the live company, payee, amount and accounts first.");
    }
    review.pendingConfirmation = null;
    if (new Date(pc.expiresAt).getTime() <= now().getTime()) {
      await deps.store.saveReview(review);
      throw new ChecksError(409, "confirmation_expired", "The confirmation expired. Nothing was written; confirm again.");
    }
    if (canonicalJson(summaryOf(d, companyName, plan)) !== canonicalJson(pc.summary)) {
      event(review, "system", "confirmation_stale", "Live values changed after confirmation");
      await deps.store.saveReview(review);
      throw new ChecksError(409, "confirmation_stale", "The live company, payee, amount or accounts changed after you confirmed. Nothing was written.");
    }
    return pc;
  }

  /** Duplicate guard: re-read QuickBooks for a check already carrying this store's Hub marker. */
  async function assertNoMarkedCheck(review: Review, provider: ChecksProvider, d: PayoutDraft, by: string) {
    const since = markerLookbackSince(now(), review.approvedAt);
    // Searched across every payee, so a check made to an earlier (edited) payee still blocks a new one.
    const marked = await provider.findMarkedChecksSince(paymentMarker(review.storeId), since);
    if (marked.length) {
      event(review, by, "duplicate_blocked", `QuickBooks already has Hub-marked check(s) ${marked.map(m => m.id).join(", ")}`);
      await deps.store.saveReview(review);
      throw new ChecksError(409, "marked_check_exists", `QuickBooks already has a Hub check for this store (${marked.map(m => m.id).join(", ")}). Nothing was written.`);
    }
  }

  function logWrite(review: Review, stage: "vendor" | "check", outcome: WriteLogEntry["outcome"], resultId: string | null, intuitTid: string | null, by: string) {
    review.writeLog = [...(review.writeLog ?? []), { at: ts(), stage, approvedBy: review.approvedBy, confirmedBy: by,
      companyName: review.sandboxCompany ?? "", outcome, resultId, intuitTid }];
  }

  /** Re-evaluates and halts the workflow if the approved draft changed. */
  async function assertStillApproved(review: Review, expectedHash: string, provider: ChecksProvider, by: string) {
    if (!review.approvedHash || review.approvedHash !== expectedHash) {
      throw new ChecksError(409, "approval_mismatch", "This action does not match the approved draft");
    }
    const { c, all } = await loadCandidate(review.storeId);
    const ev = await evaluateFull(c, all, provider, review.overrides, review.vendorDecision);
    if (!ev.draft || ev.hash !== review.approvedHash) {
      review.state = "stopped_changed";
      review.holds = ev.holds;
      review.draft = ev.draft; review.draftHash = ev.hash; review.sourceDraft = ev.sourceDraft;
      review.approvedAt = null; review.approvedBy = null; review.approvedHash = null;
      event(review, by, "stopped", "The source or sandbox details changed after approval");
      await deps.store.saveReview(review);
      throw new ChecksError(409, "draft_changed", "The approved draft changed. The workflow stopped; stage and approve it again.", ev.holds);
    }
    return ev;
  }

  /**
   * Store-level stop for unresolved writes. Any claimed or uncertain write intent for this store
   * (from any draft hash, any earlier payee) blocks staging, editing, approval and new writes
   * until a read-only reconcile resolves it. A review that does not show it yet is marked now.
   */
  async function assertNoPendingWrite(review: Review | null, storeId: string, by: string) {
    if (review?.external) throw new ChecksError(409,"posted","Already paid outside Hub. See the Check Register.");
    if (review?.state === "uncertain") {
      throw new ChecksError(409, "uncertain", `An earlier ${environment === "production" ? "QuickBooks" : "sandbox"} write has no confirmed result. Reconcile it before doing anything else; nothing was changed.`);
    }
    const open = (await deps.store.listIntentsForStore(storeId)).filter(i => i.state === "claimed" || i.state === "uncertain");
    if (!open.length) return;
    if (review) {
      const i = open[0];
      review.uncertain = { stage: i.stage, intentId: i.id, at: ts(), inFlight: false, priorState: review.state };
      review.state = "uncertain";
      event(review, by, `${i.stage}_uncertain`, "An earlier write for this store has no recorded outcome");
      await deps.store.saveReview(review);
    }
    throw new ChecksError(409, "uncertain", "An earlier write for this store has no confirmed result. Reconcile it before doing anything else; nothing was changed.");
  }

  function stagedReview(storeId: string, by: string, existing: Review | null, ev: Awaited<ReturnType<typeof readOnlyEvaluate>>) {
    const overrides=existing?.overrides ?? {};
    const review: Review = {
      storeId, state: ev.holds.length ? "held" : "draft", draft: ev.draft, draftHash: ev.hash, holds: ev.holds,
      sourceDraft: ev.sourceDraft, overrides, editRevision: existing?.editRevision ?? 0,
      notes: existing?.notes ?? [], audit: existing?.audit ?? [],
      vendorPlan: ev.findings?.vendorPlan ?? { kind: "unavailable", reason: !ev.draft ? "Complete the draft before vendor verification" : `QuickBooks ${environment === "production" ? "" : "sandbox "}is not connected` },
      stagedAt: ts(), stagedBy: by, approvedAt: null, approvedBy: null, approvedHash: null,
      vendor: null, check: null, sandboxCompany: ev.findings?.companyName ?? null,
      attempts: existing?.attempts ?? { vendor: 0, check: 0 }, uncertain: null,
      events: [...(existing?.events ?? [])],
      environment, pendingConfirmation: null, writeLog: existing?.writeLog ?? [],
      vendorDecision: existing?.vendorDecision ?? null, vendorCandidates: ev.findings?.vendorCandidates ?? [], vendorNearMisses: ev.findings?.vendorNearMisses ?? [],
      payeePick: existing?.payeePick ?? null, payeeLookup: existing?.payeeLookup ?? null,
    };
    event(review, by, "staged", review.holds.length ? `${review.holds.length} hold(s)` : undefined);
    return review;
  }

  // Return a batch-scoped lookup, never a company-wide persistent cache. A failed
  // read is shared too: don't hammer QuickBooks or substitute an empty result.
  function historyBatch(by: string, refresh: boolean) {
    let history: ReturnType<typeof readHistory> | undefined;
    return (storeId: string, salesId: string) => deps.store.withStoreLock(storeId, async () => {
      const saved = await deps.store.getReview(storeId);
      if (saved?.check || saved?.vendor || saved?.approvedHash || saved?.payeePick || saved?.pendingConfirmation ||
          (saved && (saved.state !== "held" || !!saved.draft || activeOverrides(saved.overrides).length)))
        return result("skipped", "Existing draft, pick or locked check");
      await assertNoPendingWrite(saved, storeId, by);
      const {c,all} = await loadCandidate(storeId);
      if (c.eventId !== salesId || c.chipplyStoreId !== storeId || c.pendingEmail || !c.hasAccountSummary || c.report?.status !== "finalized" || c.label !== "check_ready")
        return result("blocked", "Check reports and store readiness");
      const ev = await evaluateSource(c,all,saved?.overrides);
      const issue = ev.holds.find(h=> !h.fragment && !["missing_notes_no_verified_prior_check","accounts_missing"].includes(h.code));
      if (issue || c.partialInstructions || (c.notes?.payeeName && !completeAddress(c.notes.mailingAddress))) return result("blocked", issue?.message ?? "Incomplete payment instructions");
      if (c.notes?.payeeName || c.priorChecks.some(p=>p.verified) || ev.draft)
        return result("skipped",c.notes?.payeeName ? "Payee in store instructions" : "Verified prior check");
      assertNoSourcePayee(c);
      if (!refresh && saved?.payeeLookup && (!saved.payeeLookup.bulkSalesId || saved.payeeLookup.bulkSalesId === salesId) && saved.holds.some(h=>h.code === "missing_notes_no_verified_prior_check"))
        return result(saved.payeeLookup.suggestions.length ? "review" : "none", "Already searched");
      const found=await readPayeeSuggestions(c,history ??= readHistory());
      const review=stagedReview(storeId,by,saved,{...ev,findings:null});
      review.payeeLookup={bulkSalesId:salesId,at:ts(),by,...found};
      event(review,by,"payee_lookup",`Bulk lookup: ${found.suggestions.length} suggestions`);
      await deps.store.saveReview(review);
      return found.suggestions.length ? result("review",`${found.suggestions.length} to review`) : result("none","No match — review Notes");
    });
  }

  const svcRef = {
    historyBatch,
    async overview() {
      const [candidates, reviews] = await Promise.all([deps.source.listCandidates(), deps.store.listReviews()]);
      const byStore = new Map(reviews.map(r => [r.storeId, r]));
      const requested = [...new Set(candidates.map(c => c.chipplyStoreId).filter((id): id is string => !!id))];
      const found = requested.length && deps.hubStores ? await deps.hubStores(requested) : [];
      const hubById = new Map(found.map(h => [h.id, h]));
      const rows = await Promise.all(candidates.map(async c => {
        const ev = await evaluateSource(c, candidates);
        const lookup = byStore.get(c.storeId)?.payeeLookup;
        for (const hold of ev.holds) {
          if (hold.nameOnly && hold.fragment) {
            const fragment = hold.fragment;
            hold.compatibleVendorIds = (lookup?.suggestions ?? []).filter(s => compatiblePayeeName(fragment, s)).map(s => s.vendorId);
          }
        }
        return {
          storeId: c.storeId, eventId: c.eventId, storeName: c.storeName, organizationName: c.organizationName,
          closedAt: c.closedAt, label: c.label, labeledBy: c.labeledBy,
          amount: ev.draft?.amount ?? null, payeeName: ev.draft?.payeeName ?? null,
          /** Hash of the source draft shown here (no staff edits), used by one-click batch approval. */
          draftHash: ev.hash,
          fetchedAt: c.fetchedAt ?? null,
          summarySavedAt: c.summarySavedAt ?? null,
          eligible: c.label === "check_ready", sourceHolds: ev.holds, review: byStore.get(c.storeId) ?? null,
          hubStore: c.chipplyStoreId ? (hubById.get(c.chipplyStoreId) ?? null) : null,
          hubStoreStatus: !c.chipplyStoreId ? "no_stable_key" as const : hubById.has(c.chipplyStoreId) ? "linked" as const : "key_not_found" as const,
        };
      }));
      return {
        source: deps.source.describe(),
        environment,
        sandbox: { ...deps.access.sandbox, environment, liveMode: environment === "production" ? "available" as const : "unavailable" as const },
        policy: {
          amountCeiling: ceilingCents === null ? null : fromCents(ceilingCents),
          batchesEnabled: policy.batchesEnabled !== false,
          requireWriteConfirmation: !!policy.requireWriteConfirmation,
          accountsPinned: !!policy.pinnedAccounts?.(),
        },
        writesEnabled: deps.access.writesEnabled, writesDisabledReason: deps.access.writesDisabledReason,
        candidates: rows,
      };
    },

    /**
     * Weekly cycle input (reads only, no provider calls): each candidate's draft with any
     * staff edits applied, its holds, and whether a check or an unresolved write exists.
     */
    async cycleCandidates(): Promise<CycleCandidate[]> {
      const [candidates, reviews] = await Promise.all([deps.source.listCandidates(), deps.store.listReviews()]);
      const byStore = new Map(reviews.map(r => [r.storeId, r]));
      return Promise.all(candidates.map(async c => {
        const review = byStore.get(c.storeId) ?? null;
        const ev = await evaluateSource(c, candidates, review?.overrides);
        const open = (await deps.store.listIntentsForStore(c.storeId)).some(i => i.state === "claimed" || i.state === "uncertain");
        return {
          storeId: c.storeId, eventId: c.eventId, storeName: c.storeName, organizationName: c.organizationName, closedAt: c.closedAt,
          amount: ev.draft?.amount ?? null, payeeName: ev.draft?.payeeName ?? c.notes?.payeeName ?? null,
          // A linked existing vendor prints its own name, so that is the name the cycle tracks.
          printOnCheckName: ev.draft && review?.vendorDecision?.kind === "link" && decisionFits(review.vendorDecision, ev.draft)
            ? review.vendorDecision.printOnCheckName : ev.draft?.printOnCheckName ?? null,
          mailingAddress: ev.draft?.mailingAddress ?? null,
          holds: ev.holds, checkId: review?.check?.id ?? null,
          writeInProgress: open || review?.state === "uncertain" || review?.state === "vendor_created",
          reviewState: review?.state ?? null,
        };
      }));
    },

    async getReview(storeId: string) {
      const review = await deps.store.getReview(storeId);
      if (!review) throw new ChecksError(404, "not_staged", "No review has been staged for this store");
      return review;
    },

    /**
     * Store page (read-only): why this Hub store's check is held right now. Matches the
     * candidate by its exact Hub store link, never by name. Source holds are re-evaluated
     * from the current store data with any staff edits layered on; review holds are the
     * ones recorded when the draft was last staged. Nothing is saved or sent.
     */
    async storeHolds(hubStoreId: string) {
      const [candidates, reviews] = await Promise.all([deps.source.listCandidates(), deps.store.listReviews()]);
      const c = candidates.find(x => x.chipplyStoreId === hubStoreId) ?? null;
      if (!c) return { inSource: false as const, storeId: null, eligible: false, reviewState: null, reviewHolds: [], sourceHolds: [], hasCheck: false };
      const review = reviews.find(r => r.storeId === c.storeId) ?? null;
      const ev = await evaluateSource(c, candidates, review?.overrides);
      return {
        inSource: true as const, storeId: c.storeId, eligible: c.label === "check_ready",
        reviewState: review?.state ?? null, reviewHolds: review?.holds ?? [], sourceHolds: ev.holds,
        hasCheck: !!review?.check,
      };
    },

    /** Draft → review. Reads only; sandbox lookups run when a sandbox company is connected. */
    async stage(storeId: string, by: string, refreshedSalesId?: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const existing = await deps.store.getReview(storeId);
        await assertNoPendingWrite(existing, storeId, by);
        if (existing && WRITE_LOCKED.has(existing.state)) {
          throw new ChecksError(409, "already_in_sandbox", `This store already has ${where} activity; it cannot be re-staged`);
        }
        const { c, all } = await loadCandidate(storeId);
        if (refreshedSalesId && (existing?.approvedHash || existing?.pendingConfirmation || existing?.vendor || existing?.check || c.eventId !== refreshedSalesId || !c.hasAccountSummary || c.pendingEmail))
          throw new ChecksError(409, "refresh_changed", "Review changed or needs attention. Inspect the reports before re-staging.");
        if (c.label !== "check_ready") throw new ChecksError(409, "not_eligible", "Only stores marked ready for a check can be staged (Account Summary uploaded, or “Check status: ready” for older SalesReport stores)");
        // Staff edits are kept across re-staging; they are re-checked against the fresh source.
        const overrides = existing?.overrides ?? {};
        const ev = await readOnlyEvaluate(c, all, overrides, existing?.vendorDecision);
        const review = stagedReview(storeId, by, existing, ev);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /**
     * Reviewer edits to THIS review draft only: payee, printed name, mailing
     * address, amount and memo, optionally with an internal note (required for
     * payee/address/amount). The source report, vendor records, store data and
     * any recorded check are never changed. Every saved field change is one
     * immutable audit entry, clears any approval and re-runs all checks (reads
     * only). Edits are refused once a check exists or a write is unconfirmed.
     */
    async editDraft(storeId: string, input: EditInput, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        if (review.state === "check_created" || review.check) throw new ChecksError(409, "posted", "A check already exists for this draft. Posted checks are never corrected in place.");
        await assertNoPendingWrite(review, storeId, by);
        const revision = review.editRevision ?? 0;
        if (input.expectedRevision !== revision) {
          throw new ChecksError(409, "edit_conflict", "Someone else saved changes to this draft. Reload it and make your edit again.");
        }
        const { c, all } = await loadCandidate(storeId);
        const { draft: source } = buildDraft({ ...c, payeePick: review.payeePick ?? null }, deps.source.describe().accounts);
        if (!source) throw new ChecksError(409, "no_source_draft", "The source does not produce a draft, so there is nothing to edit.");

        const parsed = parseChanges(input, source);
        if (review.payeePick?.checkOnly && parsed.changes.some(([field])=>["payeeName","printOnCheckName","mailingAddress"].includes(field)))
          throw new ChecksError(409,"check_only_locked","Use Edit check-only address or undo the pick before changing the payee.");
        const overrides: NonNullable<Review["overrides"]> = { ...(review.overrides ?? {}) };
        const effectiveBefore = applyOverrides(source, overrides) as unknown as Record<string, unknown>;
        const at = ts();
        const auditId = `audit-${(review.audit?.length ?? 0) + 1}-${at}`;
        const noteId = parsed.note ? `note-${(review.notes?.length ?? 0) + 1}-${at}` : null;
        const changes: AuditFieldChange[] = [];
        for (const [field, value] of parsed.changes) {
          const current = overrides[field];
          const before = (current?.value ?? effectiveBefore[field]) as string | Address;
          const srcVal = (source as unknown as Record<string, unknown>)[field] as string | Address;
          if (sameFieldValue(field, value, srcVal)) {
            if (!current) continue;
            delete overrides[field];
            changes.push({ field, action: "reverted", before, after: srcVal });
          } else {
            if (current && sameFieldValue(field, value, current.value) && sameFieldValue(field, current.sourceValue, srcVal)) continue;
            if (NOTE_REQUIRED.has(field) && !noteId) {
              throw new ChecksError(400, "note_required", `Add a brief internal reason note for the ${FIELD_LABEL[field].toLowerCase()} change.`);
            }
            overrides[field] = { field, value, sourceValue: srcVal, noteId, auditId, by, at } satisfies DraftOverride;
            changes.push({ field, action: "edited", before, after: value });
          }
        }
        for (const field of parsed.revert) {
          const current = overrides[field];
          if (!current) continue;
          delete overrides[field];
          changes.push({ field, action: "reverted", before: current.value, after: (source as unknown as Record<string, unknown>)[field] as string | Address });
        }
        if (!changes.length) {
          if (parsed.note) throw new ChecksError(400, "no_changes", "No check details changed. To record only a note, add an internal note instead.");
          return review;
        }
        // Any manual change (edit or restore) needs the internal reason note.
        if (!noteId && changes.some(x => NOTE_REQUIRED.has(x.field))) {
          throw new ChecksError(400, "note_required", `Add a brief internal reason note for the ${FIELD_LABEL[changes[0].field].toLowerCase()} change.`);
        }
        if ((review.audit?.length ?? 0) >= MAX_AUDIT) throw new ChecksError(409, "audit_full", "This draft has reached its edit limit; stage a fresh review.");

        const wasApproved = !!review.approvedHash;
        const ev = await readOnlyEvaluate(c, all, overrides, review.vendorDecision);
        const entry: AuditEntry = { id: auditId, at, by, changes, noteId, clearedApproval: wasApproved };
        review.audit = [...(review.audit ?? []), entry];
        if (noteId) review.notes = [...(review.notes ?? []), { id: noteId, at, by, text: parsed.note!, auditId, correctsNoteId: null }];
        review.overrides = overrides;
        review.editRevision = revision + 1;
        review.sourceDraft = ev.sourceDraft; review.draft = ev.draft; review.draftHash = ev.hash; review.holds = ev.holds;
        if (ev.findings) { review.vendorPlan = ev.findings.vendorPlan; review.sandboxCompany = ev.findings.companyName; review.vendorCandidates = ev.findings.vendorCandidates; review.vendorNearMisses = ev.findings.vendorNearMisses; }
        review.approvedAt = null; review.approvedBy = null; review.approvedHash = null; review.pendingConfirmation = null;
        if (review.vendor) {
          // The vendor stays in the sandbox; it is matched again (or a new one proposed) for the edited draft.
          event(review, by, "vendor_rematch", `Earlier sandbox vendor ${review.vendor.id} must match the edited draft again`);
          review.vendor = null;
        }
        review.state = ev.holds.length ? "held" : "draft";
        // Event detail names fields only — never note text.
        event(review, by, "edited", `${changes.map(x => FIELD_LABEL[x.field]).join(", ")}${wasApproved ? "; approval cleared" : ""}`);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /**
     * Notes-only entry (internal, reviewers only). Does not change check
     * details, the draft hash, approval or the edit revision. A correction is
     * a new note that names the note it corrects; nothing is overwritten.
     */
    async addNote(storeId: string, input: NoteInput, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        const text = cleanNote(input.text);
        if (!text) throw new ChecksError(400, "note_required", "Write the internal note first.");
        const notes = review.notes ?? [];
        let correctsNoteId: string | null = null;
        if (input.correctsNoteId !== undefined && input.correctsNoteId !== null) {
          if (typeof input.correctsNoteId !== "string" || !notes.some(n => n.id === input.correctsNoteId)) {
            throw new ChecksError(400, "note_not_found", "The note being corrected was not found on this draft.");
          }
          correctsNoteId = input.correctsNoteId;
        }
        if (notes.length >= MAX_NOTES) throw new ChecksError(409, "notes_full", "This draft has reached its note limit.");
        const at = ts();
        const note: InternalNote = { id: `note-${notes.length + 1}-${at}`, at, by, text, auditId: null, correctsNoteId };
        review.notes = [...notes, note];
        event(review, by, correctsNoteId ? "note_correction_added" : "note_added");
        await deps.store.saveReview(review);
        return review;
      });
    },

    /**
     * Admin choice when no vendor matches the payee exactly: use one of the suggested
     * existing vendors (same mailing address), or confirm a new vendor is needed. Reads
     * only; nothing changes in QuickBooks. Needs a reason, is bound to the current payee
     * name and address, and clears any approval. Refused once a vendor or check exists.
     */
    async chooseVendor(storeId: string, input: VendorChoiceInput, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        if (review.check || review.state === "check_created") throw new ChecksError(409, "posted", "A check already exists for this draft.");
        if (review.vendor) throw new ChecksError(409, "vendor_exists", "This draft already has a vendor; the choice can no longer change.");
        await assertNoPendingWrite(review, storeId, by);
        if (!review.draftHash || input.expectedHash !== review.draftHash) throw new ChecksError(409, "approval_mismatch", "The draft on screen is out of date; reload it");
        const choice = input.choice;
        if (review.payeePick?.checkOnly && choice !== "clear") throw new ChecksError(409,"check_only_locked","Undo the check-only address before selecting another vendor.");
        if (choice !== "link" && choice !== "create_new" && choice !== "clear" && choice !== "accept_draft_address") throw new ChecksError(400, "bad_choice", "Choose an existing vendor, a new vendor, accept the draft address, or clear the choice");
        const reason = choice === "clear" ? null : cleanNote(input.reason);
        if (choice !== "clear" && !reason) throw new ChecksError(400, "note_required", "Add a brief reason for this vendor choice.");
        const provider = deps.access.sandbox.connected ? await deps.access.provider().catch(() => null) : null;
        if (!provider) throw new ChecksError(409, "sandbox_not_connected", `Connect ${where} first; vendor suggestions need a live read.`);
        const { c, all } = await loadCandidate(storeId);
        // Fresh suggestions without any earlier choice, so the pick is checked against the live list.
        const fresh = await evaluateFull(c, all, provider, review.overrides, null);
        if (!fresh.draft || fresh.hash !== review.draftHash) throw new ChecksError(409, "draft_changed", "The draft changed; re-stage it first.");
        const at = ts();
        let decision: Review["vendorDecision"] = null;
        if (choice === "link") {
          const cand = fresh.findings?.vendorCandidates.find(x => x.id === input.vendorId);
          if (!cand) throw new ChecksError(409, "vendor_not_suggested", "That vendor is not an active vendor at the payee's mailing address. Reload and choose again.");
          decision = { kind: "link", vendorId: cand.id, displayName: cand.displayName, printOnCheckName: cand.printOnCheckName,
            payeeName: fresh.draft.payeeName, mailingAddress: fresh.draft.mailingAddress, reason: reason!, by, at };
        } else if (choice === "create_new") {
          const ids = fresh.findings?.vendorCandidates.map(x => x.id) ?? [];
          if (!ids.length) throw new ChecksError(409, "no_suggestions", "There are no suggested vendors to set aside.");
          decision = { kind: "create_new", candidateIds: ids, payeeName: fresh.draft.payeeName, mailingAddress: fresh.draft.mailingAddress, reason: reason!, by, at };
        } else if (choice === "accept_draft_address") {
          // Only for the exact-name vendor whose printed name agrees and whose address alone differs.
          const v = fresh.holds.find(h => h.code === "vendor_mismatch")?.vendor;
          if (!v || v.id !== input.vendorId) throw new ChecksError(409, "no_address_difference", "There is no vendor address difference to accept for this draft. Reload and try again.");
          if (v.nameDiffers || !v.addrDiffers) throw new ChecksError(409, "name_differs", "The vendor's printed name differs from the draft, so the draft address cannot simply be accepted. Use the vendor's details or fix the vendor first.");
          decision = { kind: "accept_draft_address", vendorId: v.id, displayName: v.displayName,
            vendorAddressText: canonicalJson({ billAddr: v.billAddr ?? null, addressText: v.addressText ?? null }),
            payeeName: fresh.draft.payeeName, mailingAddress: fresh.draft.mailingAddress, reason: reason!, by, at };
        }
        const ev = await evaluateFull(c, all, provider, review.overrides, decision);
        const wasApproved = !!review.approvedHash;
        review.vendorDecision = decision;
        review.draft = ev.draft; review.draftHash = ev.hash; review.holds = ev.holds; review.sourceDraft = ev.sourceDraft;
        if (ev.findings) { review.vendorPlan = ev.findings.vendorPlan; review.vendorCandidates = fresh.findings?.vendorCandidates ?? []; review.vendorNearMisses = fresh.findings?.vendorNearMisses ?? []; review.sandboxCompany = ev.findings.companyName; }
        review.approvedAt = null; review.approvedBy = null; review.approvedHash = null; review.pendingConfirmation = null;
        review.state = ev.holds.length ? "held" : "draft";
        if (reason) {
          const notes = review.notes ?? [];
          if (notes.length < MAX_NOTES) review.notes = [...notes, { id: `note-${notes.length + 1}-${at}`, at, by, text: `Vendor choice: ${reason}`, auditId: null, correctsNoteId: null }];
        }
        event(review, by, choice === "link" ? "vendor_linked" : choice === "create_new" ? "vendor_new_confirmed" : choice === "accept_draft_address" ? "vendor_draft_address_accepted" : "vendor_choice_cleared",
          `${choice === "accept_draft_address" ? `Existing vendor "${decision!.kind === "accept_draft_address" ? decision!.displayName : ""}" (${input.vendorId}); this check carries the draft address; the vendor profile is unchanged` : choice === "link" ? `Existing vendor "${decision!.kind === "link" ? decision!.displayName : ""}" (${input.vendorId}); prints "${decision!.kind === "link" ? decision!.printOnCheckName : ""}"` : choice === "create_new" ? "No suggested vendor is this payee" : "Choice removed"}${wasApproved ? "; approval cleared" : ""}`);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /**
     * On-demand, read-only search of QuickBooks check history for a store whose Chipply
     * sources name no payee. Ranks vendors paid by check in the last few years against the
     * store's names and saves the list on the review. Nothing in QuickBooks changes.
     */
    async lookupPayees(storeId: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        assertPayeeOpen(review);
        await assertNoPendingWrite(review, storeId, by);
        const { c } = await loadCandidate(storeId);
        assertNoSourcePayee(c);
        const found = await readPayeeSuggestions(c);
        review.payeeLookup = { at: ts(), by, ...found };
        event(review, by, "payee_lookup", `${found.suggestions.length} possible payee(s) from ${found.vendorsScanned} vendor(s) paid by check since ${found.since}`);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /**
     * Admin picks (or clears) a payee from the lookup. The pick is checked against a fresh
     * read, needs a reason note, uses the vendor exactly as QuickBooks has it (name, printed
     * name, address), clears any approval and re-runs every check. Never creates a vendor.
     */
    async choosePayee(storeId: string, input: PayeeChoiceInput, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        assertPayeeOpen(review);
        await assertNoPendingWrite(review, storeId, by);
        const choice = input.choice;
        if (choice !== "check_only" && choice !== "pick" && choice !== "clear" && choice !== "confirm_address") throw new ChecksError(400, "bad_choice", "Pick a suggested payee or clear the pick");
        const { c, all } = await loadCandidate(storeId);
        const at = ts();
        let pick: PayeePick | null = null;
        let reason: string | null = null;
        const old = review.payeePick;
        if (old?.checkOnly && (choice === "check_only" || choice === "clear") && input.revision !== old.checkOnly.revision)
          throw new ChecksError(409,"review_changed","This address has changed. Reload and review it again.");
        if (choice === "clear" && old?.checkOnly) {
          reason = cleanNote(input.reason);
          if (!reason) throw new ChecksError(400,"note_required","Explain why the check-only address is being removed.");
        }
        if (choice === "confirm_address") {
          const saved = review.payeePick;
          if (!saved || saved.checkOnly || review.approvedHash || review.pendingConfirmation || activeOverrides(review.overrides).length)
            throw new ChecksError(409, "review_changed", "Check the selected payee and revert any draft edits before confirming.");
          const current = await evaluateSource({ ...c, payeePick: saved }, all);
          const hold = current.holds.find(h => h.confirmationToken);
          if (!hold?.fragment || !hold.confirmationToken || hold.confirmationToken !== input.token)
            throw new ChecksError(409, "source_changed", "The instructions or selected payee changed. Reload the store and compare them again.");
          pick = { ...saved, addressConfirmation: { token: hold.confirmationToken, fragment: hold.fragment, by, at } };
        } else if (choice === "pick" || choice === "check_only") {
          const manual = choice === "check_only";
          if (manual && (input.revision && !old || activeOverrides(review.overrides).some(o=>["payeeName","printOnCheckName","mailingAddress"].includes(o.field))))
            throw new ChecksError(409,"review_changed","Reload the payee and revert any payee or address edits first.");
          if (old && !(manual && old.checkOnly && old.vendorId === input.vendorId)) throw new ChecksError(409, "payee_already_picked", "A payee is already picked. Clear it first.");
          assertNoSourcePayee(c);
          if (review.payeeLookup?.bulkSalesId && (review.payeeLookup.bulkSalesId !== c.eventId || !c.hasAccountSummary ||
              c.pendingEmail || c.report?.status !== "finalized" || c.label !== "check_ready" ||
              !review.payeeLookup.suggestions.some(s => s.vendorId === input.vendorId)))
            throw new ChecksError(409, "source_changed", "Store or suggestions changed; review this store and search again.");
          if (c.hasAccountSummary && (c.notes?.payeeName || c.partialInstructions || c.sourceHolds?.some(h => !h.fragment)))
            throw new ChecksError(409,"source_changed","Check current report and payment instructions before picking a payee.");
          reason = cleanNote(input.reason);
          if (!reason) throw new ChecksError(400, "note_required", "Add a brief reason for picking this payee.");
          const fresh = await readPayeeSuggestions(c);
          const s = fresh.suggestions.find(x => x.vendorId === input.vendorId);
          if (!s) throw new ChecksError(409, "payee_not_suggested", "That vendor is no longer a suggested payee. Look up past payees again.");
          const address = manual ? parseCheckAddress(input.address) : s.mailingAddress;
          if (manual) {
            if (!address) throw new ChecksError(400,"bad_address","Enter a street number and street or PO box, city, US state and ZIP.");
            const seen = review.payeeLookup?.suggestions.find(x=>x.vendorId===s.vendorId);
            if (!s.evidence || s.evidence !== input.token || seen?.evidence !== s.evidence ||
                (old?.checkOnly && (old.checkOnly.evidence !== sourceEvidence(c) || old.checkOnly.companyKey !== fresh.key)) ||
                c.pendingEmail || c.partialInstructions || c.notes || c.label!=="check_ready" || c.report?.status!=="finalized" || c.sourceHolds?.some(h=>!h.fragment))
              throw new ChecksError(409,"source_changed","The instructions, company or vendor changed. Review the reports and search again.");
            if (!s.printOnCheckName.trim() || !s.displayName.trim() || !partialAddressFits(address,s))
              throw new ChecksError(409,"address_conflict","The destination conflicts with the vendor’s partial address or the printed name is missing. Verify the QuickBooks record.");
          }
          if (!address || (!manual && !s.addressComplete)) throw new ChecksError(409,"payee_address_incomplete","This vendor has no complete mailing address. Enter an address for this check and verify it first.");
          const last = s.recentChecks[0] ?? null;
          pick = { vendorId: s.vendorId, displayName: s.displayName, printOnCheckName: s.printOnCheckName, mailingAddress: address,
            lastCheck: last, reason, by, at };
          if (manual) pick.checkOnly = {companyKey:fresh.key, evidence:sourceEvidence(c),revision:randomBytes(16).toString("hex"),
            vendorSnapshot:canonicalJson({billAddr:s.mailingAddress,addressText:s.addressText}),partial:s.addressText};
          if (old?.checkOnly && (old.checkOnly.vendorSnapshot !== pick.checkOnly?.vendorSnapshot || !sameText(old.displayName,pick.displayName) || !sameText(old.printOnCheckName,pick.printOnCheckName)))
            throw new ChecksError(409,"vendor_changed","The vendor details changed. Undo this selection and search again.");
          const named = c.sourceHolds?.find(h => h.nameOnly);
          if (named?.fragment) pick.pendingName = named.fragment;
          if (named?.fragment && !compatiblePayeeName(named.fragment, pick))
            throw new ChecksError(409, "name_conflict", "The QuickBooks vendor or printed name does not match the Account Summary. Verify the store Notes first.");
          if (c.sourceHolds?.some(h => h.fragment) && !buildDraft({ ...c, payeePick: pick }, deps.source.describe().accounts).holds.some(h => h.confirmationToken))
            throw new ChecksError(409, "address_conflict", "The QuickBooks address does not match the incomplete Account Summary. Verify the store Notes first.");
          if (manual) {
            const h = buildDraft({...c,payeePick:pick},deps.source.describe().accounts).holds.find(h=>h.confirmationToken);
            if (h?.fragment && h.confirmationToken) pick.addressConfirmation={fragment:h.fragment,token:h.confirmationToken,at,by};
          }
          review.payeeLookup = { at, by, ...fresh };
        } else if (!review.payeePick) {
          throw new ChecksError(409, "no_payee_pick", "No payee is picked for this store.");
        }
        const provider = deps.access.sandbox.connected ? await deps.access.provider().catch(() => null) : null;
        const previous = review.payeePick ?? null;
        const ev = await readOnlyEvaluate({ ...c, payeePick: pick }, all, review.overrides, review.vendorDecision);
        if (pick && linkConflict(review.vendorDecision,pick)) throw new ChecksError(409,"vendor_link_conflict","The existing vendor choice conflicts with this vendor, printed name or address. Undo that choice before confirming.");
        if (choice === "check_only" && (ev.findings?.vendorPlan.kind!=="reuse" || ev.findings.vendorPlan.vendorId!==pick?.vendorId || ev.holds.some(h=>["company_changed","instructions_changed","profit_check_note_problem"].includes(h.code))))
          throw new ChecksError(409,"vendor_changed",ev.holds.find(h=>h.code.includes("vendor")||h.code==="company_changed")?.message ?? "Could not verify the exact vendor. Review the store and search again.");
        if (choice === "confirm_address" && (ev.findings?.vendorPlan.kind !== "reuse" || ev.findings.vendorPlan.vendorId !== pick?.vendorId ||
            ev.holds.some(h => h.code === "profit_check_note_problem" || h.code.includes("vendor"))))
          throw new ChecksError(409, "vendor_changed", "Could not verify this exact QuickBooks vendor and address. Re-stage and review before confirming.");
        review.payeePick = pick;
        const wasApproved = !!review.approvedHash;
        review.draft = ev.draft; review.draftHash = ev.hash; review.holds = ev.holds; review.sourceDraft = ev.sourceDraft;
        review.vendorPlan = ev.findings?.vendorPlan ?? { kind: "unavailable", reason: provider ? "QuickBooks could not be read" : `QuickBooks ${environment === "production" ? "" : "sandbox "}is not connected` };
        if (ev.findings) { review.vendorCandidates = ev.findings.vendorCandidates; review.vendorNearMisses = ev.findings.vendorNearMisses; review.sandboxCompany = ev.findings.companyName; }
        review.approvedAt = null; review.approvedBy = null; review.approvedHash = null; review.pendingConfirmation = null;
        review.state = ev.holds.length ? "held" : "draft";
        if (pick?.checkOnly || previous?.checkOnly) {
          if ((review.audit?.length??0)>=MAX_AUDIT || (review.notes?.length??0)>=MAX_NOTES) throw new ChecksError(409,"audit_full","Cannot save another audit entry.");
          const id = `address-${randomBytes(12).toString("hex")}`, noteId=`note-${id}`;
          const operation = !pick ? "removed" : previous ? "edited" : "confirmed";
          review.editRevision=(review.editRevision??0)+1;
          review.audit=[...(review.audit??[]),{id,by,at,noteId,clearedApproval:wasApproved,changes:[{field:"mailingAddress",action:pick?"edited":"reverted",before:previous?.mailingAddress??"Not confirmed",after:pick?.mailingAddress??"Removed"}]}];
          review.notes=[...(review.notes??[]),{id:noteId,at,by,auditId:id,correctsNoteId:null,text:`Check-only address ${operation} for ${(pick??previous)!.printOnCheckName} (vendor ${(pick??previous)!.vendorId}): ${reason}`}];
          event(review,by,`check_only_address_${operation}`);
        } else if (reason) {
          const notes = review.notes ?? [];
          if (notes.length < MAX_NOTES) review.notes = [...notes, { id: `note-${notes.length + 1}-${at}`, at, by, text: `Payee picked from QuickBooks check history: ${reason}`, auditId: null, correctsNoteId: null }];
        }
        if (pick?.addressConfirmation && !pick.checkOnly) event(review, by, "payee_address_confirmed",
          `Compared “${pick.addressConfirmation.fragment}” with QuickBooks vendor ${pick.vendorId} (${pick.printOnCheckName}), ${pick.mailingAddress.line1}, ${pick.mailingAddress.city}, ${pick.mailingAddress.state} ${pick.mailingAddress.postalCode}`);
        else event(review, by, pick ? "payee_picked" : "payee_pick_cleared", pick
          ? `QuickBooks vendor “${pick.displayName}” (${pick.vendorId}); prints “${pick.printOnCheckName}”${pick.lastCheck ? `; last check ${pick.lastCheck.id} on ${pick.lastCheck.date}` : ""}${wasApproved ? "; approval cleared" : ""}`
          : `Removed “${previous?.displayName ?? ""}”${wasApproved ? "; approval cleared" : ""}`);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /** Review approval of the exact draft the approver saw. */
    async approve(storeId: string, expectedHash: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        await assertNoPendingWrite(review, storeId, by);
        if (review.state !== "draft") throw new ChecksError(409, "not_approvable", review.state === "held" ? "Resolve the holds and re-stage first" : `Cannot approve from state "${review.state}"`, review.holds);
        if (!review.draftHash || review.draftHash !== expectedHash) throw new ChecksError(409, "approval_mismatch", "The draft on screen is out of date; reload it");
        const provider = await requireProvider();
        const { c, all } = await loadCandidate(storeId);
        const ev = await evaluateFull(c, all, provider, review.overrides, review.vendorDecision);
        if (ev.hash !== expectedHash || ev.holds.length) {
          review.state = ev.holds.length ? "held" : "stopped_changed";
          review.draft = ev.draft; review.draftHash = ev.hash; review.holds = ev.holds; review.sourceDraft = ev.sourceDraft;
          event(review, by, "approval_blocked");
          await deps.store.saveReview(review);
          throw new ChecksError(409, "draft_changed", "The draft changed or a hold appeared during approval", ev.holds);
        }
        review.vendorPlan = ev.findings!.vendorPlan;
        review.vendorCandidates = ev.findings!.vendorCandidates; review.vendorNearMisses = ev.findings!.vendorNearMisses;
        review.sandboxCompany = ev.findings!.companyName;
        review.state = "approved"; review.approvedAt = ts(); review.approvedBy = by; review.approvedHash = expectedHash;
        event(review, by, "approved", `Amount ${review.draft!.amount}`);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /** Separate approval stage: create the missing vendor (notes-complete drafts only), then read it back. */
    /**
     * Production second confirmation for the next write. Re-reads the source and
     * QuickBooks (reads only) and returns the exact live values that will be used.
     */
    async confirmWrite(storeId: string, stage: unknown, expectedHash: string, by: string) {
      if (stage !== "vendor" && stage !== "check") throw new ChecksError(400, "bad_stage", "Choose the vendor or check step to confirm");
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        await assertNoPendingWrite(review, storeId, by);
        if (!policy.requireWriteConfirmation) throw new ChecksError(409, "confirmation_not_used", "This environment does not use a second confirmation");
        const ok = stage === "vendor" ? review.state === "approved" && !review.vendor
          : !review.check && (review.state === "vendor_created" || (review.state === "approved" && review.vendorPlan.kind === "reuse"));
        if (!ok) throw new ChecksError(409, "not_ready", `Nothing to confirm for the ${stage} step from state "${review.state}"`);
        const provider = await requireProvider();
        const ev = await assertStillApproved(review, expectedHash, provider, by);
        if (ev.holds.length) throw new ChecksError(409, "held", "A hold appeared; nothing can be confirmed", ev.holds);
        if (!ev.findings?.companyName || !ev.findings.bankAccountId || !ev.findings.expenseAccountId) {
          throw new ChecksError(409, "accounts_missing", "The live company or its accounts could not be resolved");
        }
        if (stage === "check" && ev.findings.vendorPlan.kind === "reuse") await assertNoMarkedCheck(review, provider, ev.draft!, by);
        const confirmation: WriteConfirmation = {
          id: randomBytes(16).toString("hex"), stage, approvedHash: expectedHash, summary: summaryOf(ev.draft!, ev.findings.companyName, stage === "check" ? ev.findings.vendorPlan : null),
          issuedBy: by, issuedAt: ts(), expiresAt: new Date(now().getTime() + (policy.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS)).toISOString(),
        };
        review.pendingConfirmation = confirmation;
        review.sandboxCompany = ev.findings.companyName;
        event(review, by, "write_confirmation_shown", `${stage} · ${confirmation.summary.amount}`);
        await deps.store.saveReview(review);
        return { review, confirmation };
      });
    },

    async createVendor(storeId: string, expectedHash: string, by: string, confirmationId?: string | null) {
      return createVendorImpl(storeId, expectedHash, by, { confirmationId });
    },

    /** Separate approval stage: create one Print Later check, then read it back. */
    async createCheck(storeId: string, expectedHash: string, by: string, confirmationId?: string | null) {
      return createCheckImpl(storeId, expectedHash, by, { confirmationId });
    },

    /**
     * One-click weekly approval, step 1 (reads only). For the selected stores and
     * the draft hashes the admin reviewed, re-reads the drafts and QuickBooks and
     * returns a single-use, short-lived confirmation listing the company, the
     * accounts, every check (payee, printed name, amount, address) and every NEW
     * vendor that approving will create. Stores that cannot be written are listed
     * as excluded with the reason; nothing is written for them.
     */
    async prepareBatchApproval(input: BatchApprovalInput, by: string): Promise<BatchConfirmation> {
      const raw = Array.isArray(input.items) ? input.items : [];
      if (!raw.length || raw.length > MAX_BATCH_ITEMS) throw new ChecksError(400, "bad_batch", `Choose 1–${MAX_BATCH_ITEMS} stores`);
      const wanted = raw.map(x => {
        const o = (x && typeof x === "object") ? x as Record<string, unknown> : {};
        const storeId = typeof o.storeId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.storeId) ? o.storeId : null;
        const draftHash = typeof o.draftHash === "string" && /^[a-f0-9]{64}$/.test(o.draftHash) ? o.draftHash : null;
        if (!storeId || !draftHash) throw new ChecksError(400, "bad_batch", "Each store needs its id and the reviewed draft hash");
        return { storeId, draftHash };
      });
      if (new Set(wanted.map(w => w.storeId)).size !== wanted.length) throw new ChecksError(400, "bad_batch", "A store can appear only once per batch");
      if (policy.batchesEnabled === false) throw new ChecksError(409, "batches_disabled", "Batch approval is turned off here. Approve checks one at a time from the store details.");
      const provider = await requireProvider();
      const items: BatchConfirmationItem[] = [];
      const excluded: BatchConfirmationExcluded[] = [];
      let company: string | null = null, bank: string | null = null, expense: string | null = null;
      for (const w of wanted) {
        let name = w.storeId;
        const skip = (reason: string) => { excluded.push({ storeId: w.storeId, storeName: name, reason }); };
        try {
          const { c, all } = await loadCandidate(w.storeId);
          const review = await deps.store.getReview(w.storeId);
          name = review?.draft?.storeName ?? c.storeName;
          if (c.label !== "check_ready") { skip("Not ready for a check (no Account Summary, or a “Check status” Notes line other than ready)."); continue; }
          if (review?.check || review?.state === "check_created") { skip(`Already has check ${review?.check?.id ?? ""}`.trim() + "."); continue; }
          const open = (await deps.store.listIntentsForStore(w.storeId)).some(i => i.state === "claimed" || i.state === "uncertain");
          if (open || review?.state === "uncertain") { skip("An earlier QuickBooks write has no confirmed result. Reconcile it first."); continue; }
          const approved = review?.state === "approved" || review?.state === "vendor_created";
          if (approved && review!.approvedHash !== w.draftHash) { skip("It was approved for a different version of the draft. Reload the page."); continue; }
          const ev = await evaluateFull(c, all, provider, review?.overrides, review?.vendorDecision);
          if (!ev.draft || ev.hash !== w.draftHash) { skip("The draft changed after you reviewed it. Reload the page and review it again."); continue; }
          if (ev.holds.length) { skip(ev.holds.map(h => h.message).join(" ")); continue; }
          const f = ev.findings!;
          if (!f.companyName || !f.bankAccountId || !f.expenseAccountId) { skip("The QuickBooks company or its accounts could not be resolved."); continue; }
          if (company === null) { company = f.companyName; bank = ev.draft.bankAccountName; expense = ev.draft.expenseAccountName; }
          else if (company !== f.companyName || bank !== ev.draft.bankAccountName || expense !== ev.draft.expenseAccountName) {
            skip("Its company or accounts differ from the rest of the batch."); continue;
          }
          let vendor: BatchConfirmationItem["vendor"];
          if (f.vendorPlan.kind === "reuse") {
            if (review?.vendor && review.vendor.id !== f.vendorPlan.vendorId) { skip("The matched vendor differs from the one created for this draft."); continue; }
            const marked = await provider.findMarkedChecksSince(paymentMarker(w.storeId), markerLookbackSince(now(), review?.approvedAt));
            if (marked.length) { skip(`QuickBooks already has a Hub check for this store (${marked.map(m => m.id).join(", ")}).`); continue; }
            vendor = { kind: "reuse", vendorId: f.vendorPlan.vendorId, displayName: f.vendorPlan.displayName };
          } else if (f.vendorPlan.kind === "create" && ev.draft.payeeSource !== "verified_prior_check" && ev.draft.payeeSource !== "qb_check_history" && !review?.vendor) {
            vendor = { kind: "create", displayName: ev.draft.payeeName };
          } else { skip("No vendor can be matched or created for this payee."); continue; }
          items.push({ storeId: w.storeId, storeName: ev.draft.storeName, eventId: ev.draft.eventId, draftHash: w.draftHash,
            payeeName: ev.draft.payeeName, printOnCheckName: printedName(ev.draft, f.vendorPlan), amount: ev.draft.amount,
            mailingAddress: ev.draft.mailingAddress, vendor });
        } catch (e) {
          if (e instanceof ChecksError) { skip(e.message); continue; }
          throw e;
        }
      }
      const total = items.reduce((n, i) => n + (toCents(i.amount) ?? 0), 0);
      const conf: BatchConfirmation = {
        id: randomBytes(16).toString("hex"), environment, issuedBy: by, issuedAt: ts(),
        expiresAt: new Date(now().getTime() + (policy.batchConfirmationTtlMs ?? DEFAULT_BATCH_CONFIRMATION_TTL_MS)).toISOString(),
        companyName: company ?? "", bankAccountName: bank ?? "", expenseAccountName: expense ?? "",
        items, excluded, totalAmount: fromCents(total), newVendorCount: items.filter(i => i.vendor.kind === "create").length,
      };
      if (items.length) await deps.store.saveBatchConfirmation(conf);
      return conf;
    },

    /**
     * One-click weekly approval, step 2. Uses the confirmation once. For each
     * confirmed store, in order: stage + approve the exact reviewed draft, create
     * the vendor if the confirmation showed a new one, create the Print Later
     * check, and read each back. Every write goes through the same guarded stages
     * as single-store approval. A repeated request id returns the same batch.
     */
    async executeBatchApproval(input: BatchApprovalInput, by: string): Promise<CheckBatch> {
      const requestId = typeof input.requestId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(input.requestId) ? input.requestId : null;
      if (!requestId) throw new ChecksError(400, "request_id_required", "A batch request id is required");
      const confirmationId = typeof input.confirmationId === "string" && /^[a-f0-9]{32}$/.test(input.confirmationId) ? input.confirmationId : null;
      if (!confirmationId) throw new ChecksError(400, "confirmation_required", "Confirm the batch first");
      const id = batchIdFor(requestId);
      const existing = await deps.store.getBatch(id);
      if (existing) return existing;
      const conf = await deps.store.takeBatchConfirmation(confirmationId);
      if (!conf) {
        const again = await deps.store.getBatch(id);
        if (again) return again;
        throw new ChecksError(409, "confirmation_used", "This confirmation was already used or does not exist. Nothing was written; review the batch again.");
      }
      if (conf.issuedBy !== by) throw new ChecksError(409, "confirmation_other_user", "This confirmation was shown to another admin. Nothing was written.");
      if (conf.environment !== environment) throw new ChecksError(409, "live_unavailable", "That QuickBooks environment is not available here");
      if (new Date(conf.expiresAt).getTime() <= now().getTime()) throw new ChecksError(409, "confirmation_expired", "The confirmation expired. Nothing was written; review the batch again.");
      if (policy.batchesEnabled === false) throw new ChecksError(409, "batches_disabled", "Batch approval is turned off here.");
      if (!conf.items.length) throw new ChecksError(409, "nothing_to_write", "No selected store can be written.");
      await requireProvider();
      const batch: CheckBatch = {
        id, requestId, environment, submittedAt: ts(), submittedBy: by, completedAt: null, state: "running",
        kind: "approve_and_queue", confirmationId: conf.id,
        items: [
          ...conf.items.map((i): BatchItem => ({ storeId: i.storeId, storeName: i.storeName, eventId: i.eventId, approvedHash: i.draftHash,
            amount: i.amount, status: "held", checkId: null, verifiedAmount: null, detail: "Not processed yet",
            vendorId: i.vendor.kind === "reuse" ? i.vendor.vendorId : null, vendorCreated: false })),
          // Shown as skipped in the confirmation; recorded so the batch accounts for every selected store.
          ...conf.excluded.map((x): BatchItem => ({ storeId: x.storeId, storeName: x.storeName, eventId: null, approvedHash: "",
            amount: null, status: "held", checkId: null, verifiedAmount: null, detail: `Skipped before confirmation: ${x.reason} Nothing was written.` })),
        ],
        notification: null,
      };
      const claimed = await deps.store.claimBatch(batch);
      if (!claimed.claimed) return claimed.batch;
      for (const item of conf.items) {
        const target = batch.items.find(b => b.storeId === item.storeId)!;
        Object.assign(target, await approveAndQueueOne(item, conf, by));
        await deps.store.saveBatch(batch);
      }
      batch.state = "complete"; batch.completedAt = ts();
      await deps.store.saveBatch(batch);
      await notifyOnce(batch);
      return batch;
    },

    async listBatches() { return deps.store.listBatches(); },
    async getBatch(id: string) {
      if (!/^batch-[a-f0-9]{12}$/.test(id)) throw new ChecksError(400, "bad_batch", "Invalid batch id");
      const b = await deps.store.getBatch(id);
      if (!b) throw new ChecksError(404, "batch_not_found", "Batch not found");
      return b;
    },

    /**
     * Submits already-approved drafts to the QuickBooks sandbox as one batch,
     * one check per store through the same guarded createCheck stage. Vendors
     * are never created here (that stays its own approval). A repeated request
     * id returns the existing batch: no second submission, no second email.
     * After all results are recorded, exactly one summary email is produced.
     */
    async submitBatch(input: BatchInput, by: string): Promise<CheckBatch> {
      const requestId = typeof input.requestId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(input.requestId) ? input.requestId : null;
      if (!requestId) throw new ChecksError(400, "request_id_required", "A batch request id is required");
      const raw = Array.isArray(input.items) ? input.items : [];
      if (!raw.length || raw.length > 50) throw new ChecksError(400, "bad_batch", "Choose 1–50 approved drafts");
      const wanted = raw.map(x => {
        const o = (x && typeof x === "object") ? x as Record<string, unknown> : {};
        const storeId = typeof o.storeId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.storeId) ? o.storeId : null;
        const approvedHash = typeof o.approvedHash === "string" && /^[a-f0-9]{64}$/.test(o.approvedHash) ? o.approvedHash : null;
        if (!storeId || !approvedHash) throw new ChecksError(400, "bad_batch", "Each item needs a store id and its approved draft hash");
        return { storeId, approvedHash };
      });
      if (new Set(wanted.map(w => w.storeId)).size !== wanted.length) throw new ChecksError(400, "bad_batch", "A store can appear only once per batch");

      const id = batchIdFor(requestId);
      const existing = await deps.store.getBatch(id);
      if (existing) return existing;
      if (policy.batchesEnabled === false) throw new ChecksError(409, "batches_disabled", "Batch submission is turned off here. Create checks one at a time.");
      await requireProvider();
      const reviews = new Map((await deps.store.listReviews()).map(r => [r.storeId, r]));
      const batch: CheckBatch = {
        id, requestId, environment, submittedAt: ts(), submittedBy: by, completedAt: null, state: "running",
        items: wanted.map(w => {
          const r = reviews.get(w.storeId);
          return { storeId: w.storeId, storeName: r?.draft?.storeName ?? w.storeId, eventId: r?.draft?.eventId ?? null, approvedHash: w.approvedHash,
            amount: r?.draft?.amount ?? null, status: "held", checkId: null, verifiedAmount: null, detail: "Not processed yet" };
        }),
        notification: null,
      };
      const claim = await deps.store.claimBatch(batch);
      if (!claim.claimed) return claim.batch;

      for (const item of batch.items) {
        Object.assign(item, await submitOne(item, by));
        await deps.store.saveBatch(batch);
      }
      batch.state = "complete"; batch.completedAt = ts();
      await deps.store.saveBatch(batch);
      await notifyOnce(batch);
      return batch;
    },

    /** Read-only reconciliation of an uncertain write. Never re-sends. */
    async reconcile(storeId: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        if (review.state !== "uncertain" || !review.uncertain || !review.draft) throw new ChecksError(409, "not_uncertain", "Nothing to reconcile");
        const provider = await requireProvider();
        const intent = await deps.store.getIntent(review.uncertain.intentId);
        const d = review.draft;
        if (review.uncertain.stage === "vendor") {
          const matches = (await provider.findVendorsByDisplayName(d.payeeName)).filter(v => vendorMatches(v, d));
          if (matches.length !== 1) {
            event(review, by, "reconcile_unresolved", `${matches.length} matching vendor(s) found`);
            await deps.store.saveReview(review);
            return review;
          }
          const v = matches[0];
          review.vendor = { id: v.id, displayName: v.displayName, createdByHub: true, verifiedAt: ts() };
          review.vendorPlan = { kind: "reuse", vendorId: v.id, displayName: v.displayName };
          review.state = "vendor_created";
        } else {
          // QuickBooks dates checks in the company's local day, which can be the day BEFORE the
          // UTC approval date (an evening approval in Eastern time), so search the full lookback.
          const marker = paymentMarker(storeId);
          const found = (await provider.findMarkedChecksSince(marker, markerLookbackSince(now(), review.approvedAt))).filter(p => p.kind === "check");
          const logged = [...(review.writeLog ?? [])].reverse().find(w => w.stage === "check" && w.resultId)?.resultId ?? null;
          const ids = [...new Set([...found.map(f => f.id), ...(logged ? [logged] : [])])];
          let chk: Awaited<ReturnType<typeof provider.getCheck>> = null;
          let why = "";
          if (ids.length !== 1) why = ids.length ? `${ids.length} Hub-marked checks found (${ids.join(", ")}); expected exactly one` : "No Hub-marked check was found in QuickBooks";
          else {
            chk = await provider.getCheck(ids[0]);
            const off: string[] = [];
            if (!chk) off.push(`check ${ids[0]} could not be read`);
            else {
              if (!(chk.privateNote ?? "").includes(marker)) off.push("the check does not carry this store's Hub marker");
              if (chk.paymentType !== "Check") off.push(`payment type is "${chk.paymentType}"`);
              if (chk.printStatus !== "NeedToPrint") off.push(`print status is "${chk.printStatus ?? "none"}", not Print Later`);
              if (chk.totalAmt !== d.amount) off.push(`amount is ${chk.totalAmt}, approved ${d.amount}`);
              if (review.payeePick?.checkOnly) {
                if (await companyKey(provider)!==review.payeePick.checkOnly.companyKey) off.push("QuickBooks company changed");
                if (!checkOnlyDestinationMatches(d,chk)) off.push("check-only address missing or different");
              }
              const wantVendor = review.vendor?.id ?? (review.vendorPlan.kind === "reuse" ? review.vendorPlan.vendorId : null);
              if (wantVendor && chk.vendorId !== wantVendor) off.push(`payee vendor is ${chk.vendorId ?? "none"}, approved ${wantVendor}`);
            }
            if (off.length) { why = `Check ${ids[0]}: ${off.join("; ")}`; chk = null; }
          }
          if (!chk) {
            event(review, by, "reconcile_unresolved", why);
            await deps.store.saveReview(review);
            return review;
          }
          review.check = { date:chk.date,number:chk.number,company:await provider.companyKey?.(), id: chk.id, amount: chk.totalAmt, printStatus: chk.printStatus!, verifiedAt: ts() };
          review.state = "check_created";
        }
        if (intent) { intent.state = "succeeded"; intent.resultId = review.uncertain.stage === "vendor" ? review.vendor!.id : review.check!.id; intent.updatedAt = ts(); await deps.store.saveIntent(intent); }
        event(review, by, "reconciled", `Found the ${review.uncertain.stage} by reading ${environment === "production" ? "QuickBooks" : "the sandbox"}`);
        review.uncertain = null;
        await deps.store.saveReview(review);
        return review;
      });
    },

    /**
     * Runs the same read-only per-store reconcile for every "unconfirmed" item
     * of a finished batch and records the outcome on the batch. Never sends a
     * vendor or check request, never re-sends the summary email.
     */
    async reconcileBatch(id: string, by: string): Promise<{ batch: CheckBatch; results: BatchReconcileResult[] }> {
      const batch = await this.getBatch(id);
      if (batch.state !== "complete") throw new ChecksError(409, "batch_running", "This batch is still running. Reconcile after it finishes.");
      const targets = batch.items.filter(i => i.status === "unconfirmed");
      if (!targets.length) throw new ChecksError(409, "nothing_unconfirmed", "This batch has no unconfirmed checks to reconcile.");
      const results: BatchReconcileResult[] = [];
      for (const item of targets) {
        const update = await reconcileBatchItem(item, by);
        // Re-read so a concurrent run's updates to other items are kept.
        const fresh = (await deps.store.getBatch(id)) ?? batch;
        const target = fresh.items.find(i => i.storeId === item.storeId);
        if (target && target.status === "unconfirmed") Object.assign(target, update.item);
        await deps.store.saveBatch(fresh);
        results.push({ storeId: item.storeId, storeName: item.storeName, outcome: update.outcome, status: (target ?? item).status, detail: (target ?? item).detail });
      }
      return { batch: (await deps.store.getBatch(id)) ?? batch, results };
    },
  };
  return svcRef;

  /** Read-only reconcile of one batch item, mapped back to a batch status. */
  async function reconcileBatchItem(item: BatchItem, by: string): Promise<{ outcome: BatchReconcileOutcome; item: Partial<BatchItem> }> {
    const sys = environment === "production" ? "QuickBooks" : "the sandbox";
    const stamp = (outcome: BatchReconcileOutcome, detail: string) => ({ at: ts(), by, outcome, detail });
    const before = await deps.store.getReview(item.storeId);
    if (!before) {
      const detail = "No review record was found for this store, so nothing could be read. Nothing was re-sent.";
      return { outcome: "error", item: { reconciliation: stamp("error", detail) } };
    }
    // The store's open request belongs to a different approval: never attribute it to this batch.
    if (before.approvedHash !== item.approvedHash) {
      const detail = "This store now has a different approval than this batch; open the store to reconcile it. Nothing was re-sent.";
      return { outcome: "different_approval", item: { reconciliation: stamp("different_approval", detail) } };
    }
    let r: Review = before;
    let error: string | null = null;
    if (before.state === "uncertain") {
      try { r = await svcRef.reconcile(item.storeId, by); }
      catch (e) {
        const after = await deps.store.getReview(item.storeId);
        if (e instanceof ChecksError && e.code === "not_uncertain" && after) r = after;
        else error = e instanceof ChecksError ? e.message : `Could not read ${sys}`;
      }
    }
    if (error) {
      const detail = `Reconcile could not finish: ${error}. Still unconfirmed; nothing was re-sent.`;
      return { outcome: "error", item: { detail: `${item.detail} — ${detail}`, reconciliation: stamp("error", detail) } };
    }
    if (r.check) {
      const detail = `Reconciled by reading ${sys}: check ${r.check.id} found, Print Later. Nothing was re-sent.`;
      return { outcome: "check_found", item: { status: "queued", checkId: r.check.id, verifiedAmount: r.check.amount, vendorId: r.vendor?.id ?? item.vendorId ?? null,
        detail, reconciliation: stamp("check_found", detail) } };
    }
    if (r.state === "uncertain") {
      const last = [...(r.events ?? [])].reverse().find(ev => ev.action === "reconcile_unresolved");
      const detail = `Reconcile read ${sys} but found no single exact match${last?.detail ? ` (${last.detail})` : ""}. Still unconfirmed; nothing was re-sent. Check ${sys} by hand before doing anything else.`;
      return { outcome: "not_found", item: { detail, reconciliation: stamp("not_found", detail) } };
    }
    if (r.state === "vendor_created" && r.vendor) {
      const detail = `Reconciled by reading ${sys}: the new vendor ${r.vendor.id} was found. The check was not created and was not sent; queue it from the store.`;
      return { outcome: "vendor_found", item: { status: "held", vendorId: r.vendor.id, vendorCreated: r.vendor.createdByHub || item.vendorCreated, detail,
        reconciliation: stamp("vendor_found", detail) } };
    }
    const detail = `No longer unconfirmed (store is now ${r.state}) and no check was found for this batch. Nothing was re-sent.`;
    return { outcome: "resolved", item: { status: "held", detail, reconciliation: stamp("resolved", detail) } };
  }

  async function createVendorImpl(storeId: string, expectedHash: string, by: string, auth: WriteAuth): Promise<Review> {
    return deps.store.withStoreLock(storeId, async () => {
      const review = await svcRef.getReview(storeId);
      if (review.vendor) return review;
      await assertNoPendingWrite(review, storeId, by);
      if (review.state !== "approved") throw new ChecksError(409, "not_approved", `Cannot create a vendor from state "${review.state}"`);
      const provider = await requireProvider();
      const ev = await assertStillApproved(review, expectedHash, provider, by);
      const d = ev.draft as PayoutDraft;
      if (d.payeeSource === "verified_prior_check" || d.payeeSource === "qb_check_history") throw new ChecksError(409, "notes_incomplete", "A vendor can only be created from complete Chipply notes or a reviewed staff edit");
      const plan = ev.findings!.vendorPlan;
      if (plan.kind === "reuse") throw new ChecksError(409, "vendor_exists", "An exact vendor already exists; it will be reused");
      if (plan.kind !== "create" || ev.holds.length) throw new ChecksError(409, "held", "The vendor cannot be created", ev.holds);
      review.sandboxCompany = ev.findings!.companyName;
      await consumeConfirmation(review, "vendor", expectedHash, auth, d, ev.findings!.companyName);

      const intent = await claim(review, "vendor", by);
      let tid: string | null = null;
      try {
        const { id, intuitTid } = await provider.createVendor({ displayName: d.payeeName, printOnCheckName: d.printOnCheckName, billAddr: d.mailingAddress }, intent.requestId);
        tid = intuitTid ?? null;
        // Read back before anything depends on it.
        const v = await provider.getVendor(id);
        if (!v || !vendorMatches(v, d)) {
          logWrite(review, "vendor", "unconfirmed", id, tid, by);
          await markUncertain(review, intent, by, "The created vendor did not read back with the approved name and address");
          throw new ChecksError(409, "readback_mismatch", "The vendor did not read back exactly; the workflow is held for manual review");
        }
        intent.state = "succeeded"; intent.resultId = id; intent.updatedAt = ts();
        await deps.store.saveIntent(intent);
        review.vendor = { id, displayName: v.displayName, createdByHub: true, verifiedAt: ts(), intuitTid: tid, confirmedBy: by };
        review.vendorPlan = { kind: "reuse", vendorId: id, displayName: v.displayName };
        review.state = "vendor_created"; review.uncertain = null;
        logWrite(review, "vendor", "created", id, tid, by);
        event(review, by, "vendor_created", `${environment === "production" ? "QuickBooks" : "Sandbox"} vendor ${id}, read back and matched${tid ? ` (intuit_tid ${tid})` : ""}`);
        await deps.store.saveReview(review);
        return review;
      } catch (e) { return handleWriteError(e, review, intent, by, tid); }
    });
  }

  async function createCheckImpl(storeId: string, expectedHash: string, by: string, auth: WriteAuth): Promise<Review> {
    return deps.store.withStoreLock(storeId, async () => {
      const review = await svcRef.getReview(storeId);
      if (review.check) return review;
      await assertNoPendingWrite(review, storeId, by);
      if (review.state !== "approved" && review.state !== "vendor_created") throw new ChecksError(409, "not_approved", `Cannot create a check from state "${review.state}"`);
      const provider = await requireProvider();
      const ev = await assertStillApproved(review, expectedHash, provider, by);
      if (ev.holds.length) throw new ChecksError(409, "held", "A hold appeared; the check was not created", ev.holds);
      const plan = ev.findings!.vendorPlan;
      if (plan.kind !== "reuse") throw new ChecksError(409, "vendor_required", "Create or confirm the vendor first");
      if (review.vendor && review.vendor.id !== plan.vendorId) throw new ChecksError(409, "vendor_changed", "The matched vendor differs from the one created for this draft");
    if (auth.batch) {
      const want = auth.batch.item.vendor.kind === "reuse" ? auth.batch.item.vendor.vendorId : review.vendor?.id;
      if (!want || plan.vendorId !== want) throw new ChecksError(409, "vendor_changed", "The vendor differs from the one shown when the batch was confirmed. Nothing was written for this store.");
    }
      const d = ev.draft as PayoutDraft;
      const { bankAccountId, expenseAccountId } = ev.findings!;
      if (!bankAccountId || !expenseAccountId) throw new ChecksError(409, "accounts_missing", `${environment === "production" ? "QuickBooks" : "Sandbox"} accounts were not resolved`);
      const checkCompany = await provider.companyKey?.();
      await assertNoMarkedCheck(review, provider, d, by);
      review.sandboxCompany = ev.findings!.companyName;
      await consumeConfirmation(review, "check", expectedHash, auth, d, ev.findings!.companyName, ev.findings!.vendorPlan);

      const intent = await claim(review, "check", by);
      let tid: string | null = null;
      try {
        const { id, intuitTid } = await provider.createCheck({ vendorId: plan.vendorId, bankAccountId, expenseAccountId, amount: d.amount, memo: d.memo,
          remitTo: d.mailingAddress, privateNote: paymentMarker(storeId) }, intent.requestId);
        tid = intuitTid ?? null;
        const chk = await provider.getCheck(id);
        const off = checkReadbackProblems(chk, { amount: d.amount, vendorId: plan.vendorId, bankAccountId, address: d.mailingAddress });
        if (review.payeePick?.checkOnly && chk && !checkOnlyDestinationMatches(d,chk)) off.push("check-only address missing or different");
        if (chk && !chk.privateNote?.includes(paymentMarker(storeId))) off.push("missing store tracking reference");
        if (off.length) {
          logWrite(review, "check", "unconfirmed", id, tid, by);
          await markUncertain(review, intent, by, `The created check (${id}) did not read back as approved: ${off.join("; ")}`);
          throw new ChecksError(409, "readback_mismatch", "The check did not read back exactly; the workflow is held for manual review");
        }
        intent.state = "succeeded"; intent.resultId = id; intent.updatedAt = ts();
        await deps.store.saveIntent(intent);
        review.check = { date:chk!.date,number:chk!.number,company:checkCompany,account:expenseAccountId,id, amount: chk!.totalAmt, printStatus: chk!.printStatus!, verifiedAt: ts(), intuitTid: tid, confirmedBy: by };
        review.vendor ??= { id: plan.vendorId, displayName: plan.displayName, createdByHub: false, verifiedAt: ts() };
        review.state = "check_created"; review.uncertain = null;
        logWrite(review, "check", "created", id, tid, by);
        event(review, by, "check_created", `${environment === "production" ? "QuickBooks" : "Sandbox"} check ${id} — Print Later, ${chk!.totalAmt}${tid ? ` (intuit_tid ${tid})` : ""}`);
        await deps.store.saveReview(review);
        return review;
      } catch (e) { return handleWriteError(e, review, intent, by, tid); }
    });
  }

  /** One confirmed store: approve → (new vendor) → Print Later check, mapped to a batch status. Never retried. */
  async function approveAndQueueOne(item: BatchConfirmationItem, conf: BatchConfirmation, by: string): Promise<Partial<BatchItem>> {
    const auth: WriteAuth = { batch: { item, conf } };
    let vendorCreated = false;
    const queued = (r: Review): Partial<BatchItem> => ({ status: "queued", checkId: r.check!.id, verifiedAmount: r.check!.amount,
      vendorId: r.vendor?.id ?? null, vendorCreated,
      detail: `${vendorCreated ? "New vendor created and read back. " : ""}Check confirmed by read-back: Print Later` });
    try {
      let r = await deps.store.getReview(item.storeId);
      if (r?.check) return { status: "held", detail: `Already has check ${r.check.id}; nothing was written` };
      if (r?.state === "uncertain") return { status: "unconfirmed", detail: "An earlier request is unconfirmed; reconcile first. Nothing new was sent." };
      if (r && (r.state === "approved" || r.state === "vendor_created")) {
        if (r.approvedHash !== item.draftHash) return { status: "held", detail: "The draft was approved for a different version after you confirmed. Nothing was written." };
      } else {
        const s = await svcRef.stage(item.storeId, by);
        if (s.state !== "draft" || s.draftHash !== item.draftHash) {
          return { status: "held", detail: `${s.holds[0]?.message ?? "The draft changed after you reviewed it."} Nothing was written.` };
        }
        r = await svcRef.approve(item.storeId, item.draftHash, by);
      }
      if (item.vendor.kind === "create") {
        if (r.vendor) return { status: "held", detail: "A vendor already exists for this draft, which the confirmation did not show. Nothing was written; review again." };
        r = await createVendorImpl(item.storeId, item.draftHash, by, auth);
        vendorCreated = r.state === "vendor_created";
      }
      r = await createCheckImpl(item.storeId, item.draftHash, by, auth);
      if (r.check && r.state === "check_created") return queued(r);
      return { status: "unconfirmed", vendorCreated, detail: "No confirmed check was recorded; reconcile" };
    } catch (e) {
      const after = await deps.store.getReview(item.storeId);
      if (after?.check) return queued(after);
      const vendorNote = vendorCreated ? ` The new vendor ${after?.vendor?.id ?? ""} was created and read back; the check was not created.` : "";
      if (after?.state === "uncertain") {
        return { status: "unconfirmed", vendorCreated, vendorId: after.vendor?.id ?? null,
          detail: `QuickBooks did not confirm the ${after.uncertain?.stage === "vendor" ? "new vendor" : "check"}. Reconcile in the Hub; it was not retried.${vendorNote}` };
      }
      if (e instanceof ChecksError && e.code === "provider_rejected") return { status: "failed", vendorCreated, vendorId: after?.vendor?.id ?? null, detail: `${e.message}${vendorNote}` };
      return { status: "held", vendorCreated, vendorId: after?.vendor?.id ?? null, detail: `${e instanceof ChecksError ? e.message : "Not submitted"}${vendorNote}` };
    }
  }

  /** One batch item through the guarded check stage, mapped to a batch status. */
  async function submitOne(item: BatchItem, by: string): Promise<Partial<BatchItem>> {
    const before = await deps.store.getReview(item.storeId);
    if (!before) return { status: "held", detail: "No staged review" };
    if (before.check) return { status: "held", detail: `Already has sandbox check ${before.check.id}; not part of this batch` };
    if (before.state === "uncertain") return { status: "unconfirmed", detail: "An earlier request is unconfirmed; reconcile first" };
    if (before.state !== "approved" && before.state !== "vendor_created") return { status: "held", detail: `Not approved (state: ${before.state})` };
    if (before.approvedHash !== item.approvedHash) return { status: "held", detail: "The draft was re-approved or changed after it was selected" };
    if (!before.vendor && before.vendorPlan.kind !== "reuse") return { status: "held", detail: "The vendor needs its own approval before a check" };
    try {
      const r = await svcRef.createCheck(item.storeId, item.approvedHash, by);
      if (r.check && r.state === "check_created") return { status: "queued", checkId: r.check.id, verifiedAmount: r.check.amount, detail: "Confirmed by read-back: Print Later" };
      return { status: "unconfirmed", detail: "No confirmed check was recorded; reconcile" };
    } catch (e) {
      const after = await deps.store.getReview(item.storeId);
      if (after?.check) return { status: "queued", checkId: after.check.id, verifiedAmount: after.check.amount, detail: "Confirmed by read-back: Print Later" };
      if (after?.state === "uncertain") return { status: "unconfirmed", detail: "QuickBooks did not confirm the result. Reconcile in the Hub; the purchase was not retried." };
      if (e instanceof ChecksError && e.code === "provider_rejected") return { status: "failed", detail: e.message };
      return { status: "held", detail: e instanceof ChecksError ? e.message : "Not submitted" };
    }
  }

  /** Exactly one summary per batch: claimed before sending, never re-sent automatically. */
  async function notifyOnce(batch: CheckBatch) {
    if (batch.notification) return;
    const mailer = deps.mailer ?? createPreviewMailer();
    const message = renderBatchEmail(batch, batchLink(deps.hubBaseUrl, batch.id));
    batch.notification = { key: `chipply-check-batch:${batch.id}`, to: CHECK_BATCH_SUMMARY_RECIPIENT, state: "claimed", mode: mailer.mode,
      claimedAt: ts(), finishedAt: null, providerId: null, message };
    await deps.store.saveBatch(batch);
    try {
      const { id } = await mailer.send(message, batch.notification.key);
      batch.notification.state = mailer.mode === "preview" ? "previewed" : "sent";
      batch.notification.providerId = id;
    } catch {
      // Acceptance unknown: record it and never resend automatically.
      batch.notification.state = "unconfirmed";
    }
    batch.notification.finishedAt = ts();
    await deps.store.saveBatch(batch);
  }

  async function claim(review: Review, stage: "vendor" | "check", by: string): Promise<Intent> {
    // Attempt number changes only after a definite rejection, so a repeat of the same attempt reuses the key.
    const id = `${stage}:${review.storeId}:${review.approvedHash!.slice(0, 24)}:${review.attempts[stage]}`;
    const fresh: Intent = { id, stage, storeId: review.storeId, approvedHash: review.approvedHash!, requestId: requestIdFor(id),
      state: "claimed", resultId: null, createdAt: ts(), updatedAt: ts() };
    const { claimed, intent } = await deps.store.claimIntent(fresh);
    if (!claimed) {
      if (intent.state === "claimed" || intent.state === "uncertain") {
        // A previous request claimed this write but never recorded an outcome (e.g. a restart mid-call).
        await markUncertain(review, intent, "system", "An earlier request has no recorded outcome");
      }
      throw new ChecksError(409, "already_attempted",
        intent.state === "succeeded" ? `This ${stage} was already created (${intent.resultId}).`
          : intent.state === "rejected" ? `QuickBooks rejected the earlier ${stage} request; stage and approve a new draft.`
            : `An earlier ${stage} request has no confirmed result; reconcile instead of retrying.`);
    }
    // Durable stop BEFORE the request leaves: if the process dies mid-call, the review is already
    // "uncertain", so a restart, re-stage or draft edit can never turn it into a fresh write.
    review.attempts[stage] += 1;
    review.uncertain = { stage, intentId: intent.id, at: ts(), inFlight: true, priorState: review.state };
    review.state = "uncertain";
    event(review, by, `${stage}_request_started`);
    await deps.store.saveReview(review);
    return intent;
  }

  async function markUncertain(review: Review, intent: Intent, by: string, detail: string) {
    intent.state = "uncertain"; intent.updatedAt = ts();
    await deps.store.saveIntent(intent);
    review.state = "uncertain"; review.uncertain = { stage: intent.stage, intentId: intent.id, at: ts() };
    event(review, by, `${intent.stage}_uncertain`, detail);
    await deps.store.saveReview(review);
  }

  async function handleWriteError(e: unknown, review: Review, intent: Intent, by: string, tid: string | null = null): Promise<never> {
    if (e instanceof ChecksError) throw e;
    const errTid = (e instanceof ProviderRejectedError || e instanceof ProviderUncertainError) ? (e.intuitTid ?? tid) : tid;
    if (e instanceof ProviderRejectedError) {
      logWrite(review, intent.stage, "rejected", null, errTid, by);
      intent.state = "rejected"; intent.updatedAt = ts();
      await deps.store.saveIntent(intent);
      review.state = "held"; review.uncertain = null;
      review.holds = [...review.holds, { code: "provider_rejected", message: e.message }];
      event(review, by, `${intent.stage}_rejected`, e.message);
      await deps.store.saveReview(review);
      throw new ChecksError(409, "provider_rejected", e.message);
    }
    // Uncertain or unexpected after the claim: never assume nothing happened.
    logWrite(review, intent.stage, "unconfirmed", null, errTid, by);
    await markUncertain(review, intent, by, e instanceof ProviderUncertainError ? e.message : `The ${where} request did not complete`);
    throw new ChecksError(502, "write_uncertain", `${environment === "production" ? "QuickBooks" : "The sandbox"} did not confirm the result. Reconcile before doing anything else.`);
  }
}
export type ChecksService = ReturnType<typeof createChecksService>;

export interface CycleCandidate {
  storeId: string; eventId: string | null; storeName: string; organizationName: string; closedAt: string | null;
  amount: string | null; payeeName: string | null; printOnCheckName: string | null; mailingAddress: Address | null;
  holds: Hold[]; checkId: string | null; writeInProgress: boolean; reviewState: Review["state"] | null;
}

export interface EditInput {
  expectedRevision?: unknown;
  changes?: unknown;
  revert?: unknown;
  /** Internal note saved with (and linked to) this edit. Never printed or sent. */
  note?: unknown;
}
export interface NoteInput { text?: unknown; correctsNoteId?: unknown }
export interface BatchInput { requestId?: unknown; items?: unknown }
export interface BatchApprovalInput { requestId?: unknown; items?: unknown; confirmationId?: unknown }

const MAX_NOTES = 500;
export interface PayeeChoiceInput { address?: unknown; revision?: unknown; token?: unknown; choice?: unknown; vendorId?: unknown; reason?: unknown }
export interface VendorChoiceInput { choice?: unknown; vendorId?: unknown; reason?: unknown; expectedHash?: unknown }
const MAX_AUDIT = 500;
/** Internal notes keep line breaks; 3–1000 characters. Error messages never echo note text. */
function cleanNote(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new ChecksError(400, "bad_note", "The internal note must be text.");
  const t = v.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!t) return null;
  if (t.length < 3 || t.length > 1000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(t)) throw new ChecksError(400, "bad_note", "The internal note must be 3–1000 plain characters.");
  return t;
}

const CONTROL = /[\u0000-\u001f\u007f]/;
function cleanText(field: EditableField, v: unknown, max: number): string {
  if (typeof v !== "string") throw new ChecksError(400, "bad_edit", `${FIELD_LABEL[field]} must be text.`);
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) throw new ChecksError(400, "bad_edit", `${FIELD_LABEL[field]} cannot be empty.`);
  if (t.length > max || CONTROL.test(v.replace(/[\n\r\t]/g, " "))) throw new ChecksError(400, "bad_edit", `${FIELD_LABEL[field]} must be at most ${max} plain characters.`);
  return t;
}

/** Validates an edit request. Only the five editable fields are accepted. */
function parseChanges(input: EditInput, source: PayoutDraft) {
  const raw = (input.changes && typeof input.changes === "object" && !Array.isArray(input.changes)) ? input.changes as Record<string, unknown> : {};
  const unknown = Object.keys(raw).filter(k => !(EDITABLE_FIELDS as readonly string[]).includes(k));
  if (unknown.length) throw new ChecksError(400, "field_not_editable", `These fields cannot be edited: ${unknown.join(", ")}`);
  const revert = Array.isArray(input.revert) ? input.revert : [];
  if (revert.some(f => !(EDITABLE_FIELDS as readonly string[]).includes(f))) throw new ChecksError(400, "field_not_editable", "Only editable fields can be reverted.");
  const note = cleanNote(input.note);

  const changes: Array<[EditableField, string | Address]> = [];
  for (const field of EDITABLE_FIELDS) {
    if (!(field in raw)) continue;
    const v = raw[field];
    if (field === "payeeName") changes.push([field, cleanText(field, v, 100)]);
    else if (field === "printOnCheckName") changes.push([field, cleanText(field, v, 100)]);
    else if (field === "memo") changes.push([field, cleanText(field, v, 500)]);
    else if (field === "amount") {
      const cents = typeof v === "string" ? toCents(v.replace(/[$,\s]/g, "")) : null;
      if (cents === null || cents <= 0) throw new ChecksError(400, "bad_edit", "Check amount must be a positive dollar amount with at most two decimals.");
      if (cents > toCents(source.fundraisingTotal)!) throw new ChecksError(400, "bad_edit", "Check amount cannot be more than the report's fundraising total.");
      changes.push([field, fromCents(cents)]);
    } else {
      const a = (v && typeof v === "object") ? v as Record<string, unknown> : {};
      const addr: Address = {
        line1: cleanText(field, a.line1, 100),
        line2: typeof a.line2 === "string" && a.line2.trim() ? cleanText(field, a.line2, 100) : null,
        city: cleanText(field, a.city, 60),
        state: cleanText(field, a.state, 2).toUpperCase(),
        postalCode: cleanText(field, a.postalCode, 10),
      };
      if (!completeAddress(addr)) throw new ChecksError(400, "bad_edit", "Mailing address needs a street, city, two-letter state and ZIP code.");
      changes.push([field, addr]);
    }
  }
  if (!changes.length && !revert.length) throw new ChecksError(400, "no_changes", "No check details were sent. To record only a note, add an internal note instead.");
  return { changes, revert: revert as EditableField[], note };
}
// Re-exported for tests.
export { sameText };
