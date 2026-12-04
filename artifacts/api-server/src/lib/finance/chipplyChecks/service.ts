import { createHash } from "node:crypto";
import { buildDraft, draftHash, duplicateHolds, providerFindings, sameAddress, sameText, vendorMatches } from "./engine";
import {
  ProviderRejectedError, ProviderUncertainError,
  type CandidateSource, type ChecksProvider, type ChecksStore, type ChipplyCheckCandidate, type Hold, type Intent, type PayoutDraft, type Review,
} from "./types";

/**
 * Finance → Chipply Checks workflow (DEVELOPMENT ONLY): draft → review → sandbox.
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
  /** Writes require the explicit development flag. */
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
}

export const paymentMarker = (storeId: string) => `[hub-chipply-check:${storeId}]`;
const requestIdFor = (intentId: string) => createHash("sha256").update(intentId).digest("hex").slice(0, 36);
const WRITE_LOCKED = new Set(["vendor_created", "check_created", "uncertain"]);

export function createChecksService(deps: ChecksDeps) {
  const now = deps.now ?? (() => new Date());
  const ts = () => now().toISOString();

  async function loadCandidate(storeId: string) {
    const all = await deps.source.listCandidates();
    const c = all.find(x => x.storeId === storeId);
    if (!c) throw new ChecksError(404, "not_found", "That store is not in the candidate source");
    return { c, all };
  }

  /** Source + Hub-side evaluation (no provider calls). */
  async function evaluateSource(c: ChipplyCheckCandidate, all: ChipplyCheckCandidate[]) {
    const { draft, holds } = buildDraft(c, deps.source.describe().accounts);
    holds.push(...duplicateHolds(c, all, await deps.store.listReviews()));
    return { draft, holds, hash: draft ? draftHash(draft) : null };
  }

  async function evaluateFull(c: ChipplyCheckCandidate, all: ChipplyCheckCandidate[], provider: ChecksProvider | null) {
    const base = await evaluateSource(c, all);
    if (!base.draft) return { ...base, findings: null };
    const findings = await providerFindings(base.draft, provider, { ownPaymentMarker: paymentMarker(c.storeId) });
    return { ...base, holds: [...base.holds, ...findings.holds], findings };
  }

  const event = (r: Review, by: string, action: string, detail?: string) => r.events.push({ at: ts(), by, action, ...(detail ? { detail } : {}) });

  async function requireProvider(): Promise<ChecksProvider> {
    if (!deps.access.writesEnabled) throw new ChecksError(409, "writes_disabled", deps.access.writesDisabledReason ?? "Sandbox writes are disabled");
    const p = await deps.access.provider();
    if (!p) throw new ChecksError(409, "sandbox_not_connected", "Connect a QuickBooks sandbox company first (Settings → QuickBooks sandbox)");
    if (p.mode !== "sandbox") throw new ChecksError(409, "live_unavailable", "Live mode is unavailable");
    return p;
  }

  /** Re-evaluates and halts the workflow if the approved draft changed. */
  async function assertStillApproved(review: Review, expectedHash: string, provider: ChecksProvider, by: string) {
    if (!review.approvedHash || review.approvedHash !== expectedHash) {
      throw new ChecksError(409, "approval_mismatch", "This action does not match the approved draft");
    }
    const { c, all } = await loadCandidate(review.storeId);
    const ev = await evaluateFull(c, all, provider);
    if (!ev.draft || ev.hash !== review.approvedHash) {
      review.state = "stopped_changed";
      review.holds = ev.holds;
      review.draft = ev.draft; review.draftHash = ev.hash;
      event(review, by, "stopped", "The source or sandbox details changed after approval");
      await deps.store.saveReview(review);
      throw new ChecksError(409, "draft_changed", "The approved draft changed. The workflow stopped; stage and approve it again.", ev.holds);
    }
    return ev;
  }

  return {
    async overview() {
      const [candidates, reviews] = await Promise.all([deps.source.listCandidates(), deps.store.listReviews()]);
      const byStore = new Map(reviews.map(r => [r.storeId, r]));
      const requested = [...new Set(candidates.map(c => c.chipplyStoreId).filter((id): id is string => !!id))];
      const found = requested.length && deps.hubStores ? await deps.hubStores(requested) : [];
      const hubById = new Map(found.map(h => [h.id, h]));
      const rows = await Promise.all(candidates.map(async c => {
        const ev = await evaluateSource(c, candidates);
        return {
          storeId: c.storeId, eventId: c.eventId, storeName: c.storeName, organizationName: c.organizationName,
          closedAt: c.closedAt, label: c.label, labeledBy: c.labeledBy,
          amount: ev.draft?.amount ?? null, payeeName: ev.draft?.payeeName ?? null,
          eligible: c.label === "check_ready", sourceHolds: ev.holds, review: byStore.get(c.storeId) ?? null,
          hubStore: c.chipplyStoreId ? (hubById.get(c.chipplyStoreId) ?? null) : null,
          hubStoreStatus: !c.chipplyStoreId ? "no_stable_key" as const : hubById.has(c.chipplyStoreId) ? "linked" as const : "key_not_found" as const,
        };
      }));
      return {
        source: deps.source.describe(),
        sandbox: { ...deps.access.sandbox, environment: "sandbox" as const, liveMode: "unavailable" as const },
        writesEnabled: deps.access.writesEnabled, writesDisabledReason: deps.access.writesDisabledReason,
        candidates: rows,
      };
    },

    async getReview(storeId: string) {
      const review = await deps.store.getReview(storeId);
      if (!review) throw new ChecksError(404, "not_staged", "No review has been staged for this store");
      return review;
    },

    /** Draft → review. Reads only; sandbox lookups run when a sandbox company is connected. */
    async stage(storeId: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const existing = await deps.store.getReview(storeId);
        if (existing && WRITE_LOCKED.has(existing.state)) {
          throw new ChecksError(409, "already_in_sandbox", "This store already has sandbox activity; it cannot be re-staged");
        }
        const { c, all } = await loadCandidate(storeId);
        if (c.label !== "check_ready") throw new ChecksError(409, "not_eligible", "Only stores manually labeled ready for a check can be staged");
        const provider = deps.access.sandbox.connected ? await deps.access.provider().catch(() => null) : null;
        let ev;
        try { ev = await evaluateFull(c, all, provider); }
        catch { ev = { ...(await evaluateSource(c, all)), findings: null }; ev.holds.push({ code: "sandbox_unreadable", message: "The sandbox company could not be read; vendor, bill and payout checks did not run." }); }
        const review: Review = {
          storeId, state: ev.holds.length ? "held" : "draft", draft: ev.draft, draftHash: ev.hash, holds: ev.holds,
          vendorPlan: ev.findings?.vendorPlan ?? { kind: "unavailable", reason: "QuickBooks sandbox is not connected" },
          stagedAt: ts(), stagedBy: by, approvedAt: null, approvedBy: null, approvedHash: null,
          vendor: null, check: null, sandboxCompany: ev.findings?.companyName ?? null,
          attempts: existing?.attempts ?? { vendor: 0, check: 0 }, uncertain: null,
          events: [...(existing?.events ?? [])],
        };
        event(review, by, "staged", review.holds.length ? `${review.holds.length} hold(s)` : undefined);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /** Review approval of the exact draft the approver saw. */
    async approve(storeId: string, expectedHash: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        if (review.state !== "draft") throw new ChecksError(409, "not_approvable", review.state === "held" ? "Resolve the holds and re-stage first" : `Cannot approve from state "${review.state}"`, review.holds);
        if (!review.draftHash || review.draftHash !== expectedHash) throw new ChecksError(409, "approval_mismatch", "The draft on screen is out of date; reload it");
        const provider = await requireProvider();
        const { c, all } = await loadCandidate(storeId);
        const ev = await evaluateFull(c, all, provider);
        if (ev.hash !== expectedHash || ev.holds.length) {
          review.state = ev.holds.length ? "held" : "stopped_changed";
          review.draft = ev.draft; review.draftHash = ev.hash; review.holds = ev.holds;
          event(review, by, "approval_blocked");
          await deps.store.saveReview(review);
          throw new ChecksError(409, "draft_changed", "The draft changed or a hold appeared during approval", ev.holds);
        }
        review.vendorPlan = ev.findings!.vendorPlan;
        review.sandboxCompany = ev.findings!.companyName;
        review.state = "approved"; review.approvedAt = ts(); review.approvedBy = by; review.approvedHash = expectedHash;
        event(review, by, "approved", `Amount ${review.draft!.amount}`);
        await deps.store.saveReview(review);
        return review;
      });
    },

    /** Separate approval stage: create the missing vendor (notes-complete drafts only), then read it back. */
    async createVendor(storeId: string, expectedHash: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        if (review.vendor) return review;
        if (review.state !== "approved") throw new ChecksError(409, "not_approved", `Cannot create a vendor from state "${review.state}"`);
        const provider = await requireProvider();
        const ev = await assertStillApproved(review, expectedHash, provider, by);
        const d = ev.draft as PayoutDraft;
        if (d.payeeSource !== "chipply_notes") throw new ChecksError(409, "notes_incomplete", "A vendor can only be created from complete Chipply notes");
        const plan = ev.findings!.vendorPlan;
        if (plan.kind === "reuse") throw new ChecksError(409, "vendor_exists", "An exact vendor already exists; it will be reused");
        if (plan.kind !== "create" || ev.holds.length) throw new ChecksError(409, "held", "The vendor cannot be created", ev.holds);

        const intent = await claim(review, "vendor");
        review.attempts.vendor += 1;
        try {
          const { id } = await provider.createVendor({ displayName: d.payeeName, printOnCheckName: d.printOnCheckName, billAddr: d.mailingAddress }, intent.requestId);
          // Read back before anything depends on it.
          const v = await provider.getVendor(id);
          if (!v || !vendorMatches(v, d)) {
            await markUncertain(review, intent, by, "The created vendor did not read back with the approved name and address");
            throw new ChecksError(409, "readback_mismatch", "The vendor did not read back exactly; the workflow is held for manual review");
          }
          intent.state = "succeeded"; intent.resultId = id; intent.updatedAt = ts();
          await deps.store.saveIntent(intent);
          review.vendor = { id, displayName: v.displayName, createdByHub: true, verifiedAt: ts() };
          review.vendorPlan = { kind: "reuse", vendorId: id, displayName: v.displayName };
          review.state = "vendor_created";
          event(review, by, "vendor_created", `Sandbox vendor ${id}, read back and matched`);
          await deps.store.saveReview(review);
          return review;
        } catch (e) { return handleWriteError(e, review, intent, by); }
      });
    },

    /** Separate approval stage: create one Print Later check, then read it back. */
    async createCheck(storeId: string, expectedHash: string, by: string) {
      return deps.store.withStoreLock(storeId, async () => {
        const review = await this.getReview(storeId);
        if (review.check) return review;
        if (review.state !== "approved" && review.state !== "vendor_created") throw new ChecksError(409, "not_approved", `Cannot create a check from state "${review.state}"`);
        const provider = await requireProvider();
        const ev = await assertStillApproved(review, expectedHash, provider, by);
        if (ev.holds.length) throw new ChecksError(409, "held", "A hold appeared; the check was not created", ev.holds);
        const plan = ev.findings!.vendorPlan;
        if (plan.kind !== "reuse") throw new ChecksError(409, "vendor_required", "Create or confirm the vendor first");
        if (review.vendor && review.vendor.id !== plan.vendorId) throw new ChecksError(409, "vendor_changed", "The matched vendor differs from the one created for this draft");
        const d = ev.draft as PayoutDraft;
        const { bankAccountId, expenseAccountId } = ev.findings!;
        if (!bankAccountId || !expenseAccountId) throw new ChecksError(409, "accounts_missing", "Sandbox accounts were not resolved");

        const intent = await claim(review, "check");
        review.attempts.check += 1;
        try {
          const { id } = await provider.createCheck({ vendorId: plan.vendorId, bankAccountId, expenseAccountId, amount: d.amount, memo: d.memo,
            remitTo: d.mailingAddress, privateNote: `${d.memo} ${paymentMarker(storeId)}` }, intent.requestId);
          const chk = await provider.getCheck(id);
          const ok = !!chk && chk.paymentType === "Check" && chk.printStatus === "NeedToPrint" && chk.totalAmt === d.amount &&
            chk.vendorId === plan.vendorId && chk.bankAccountId === bankAccountId && (!chk.remitTo || sameAddress(chk.remitTo, d.mailingAddress));
          if (!ok) {
            await markUncertain(review, intent, by, "The created check did not read back as a Print Later check for the approved amount, payee and address");
            throw new ChecksError(409, "readback_mismatch", "The check did not read back exactly; the workflow is held for manual review");
          }
          intent.state = "succeeded"; intent.resultId = id; intent.updatedAt = ts();
          await deps.store.saveIntent(intent);
          review.check = { id, amount: chk!.totalAmt, printStatus: chk!.printStatus!, verifiedAt: ts() };
          review.vendor ??= { id: plan.vendorId, displayName: plan.displayName, createdByHub: false, verifiedAt: ts() };
          review.state = "check_created";
          event(review, by, "check_created", `Sandbox check ${id} — Print Later, ${chk!.totalAmt}`);
          await deps.store.saveReview(review);
          return review;
        } catch (e) { return handleWriteError(e, review, intent, by); }
      });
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
          const vendorId = review.vendor?.id ?? (review.vendorPlan.kind === "reuse" ? review.vendorPlan.vendorId : null);
          const since = review.approvedAt?.slice(0, 10) ?? "2000-01-01";
          const found = vendorId ? (await provider.findPaymentsToVendorSince(vendorId, since))
            .filter(p => p.kind === "check" && (p.privateNote ?? "").includes(paymentMarker(storeId))) : [];
          const chk = found.length === 1 ? await provider.getCheck(found[0].id) : null;
          if (!chk || chk.totalAmt !== d.amount || chk.printStatus !== "NeedToPrint") {
            event(review, by, "reconcile_unresolved", `${found.length} marked check(s) found`);
            await deps.store.saveReview(review);
            return review;
          }
          review.check = { id: chk.id, amount: chk.totalAmt, printStatus: chk.printStatus!, verifiedAt: ts() };
          review.state = "check_created";
        }
        if (intent) { intent.state = "succeeded"; intent.resultId = review.uncertain.stage === "vendor" ? review.vendor!.id : review.check!.id; intent.updatedAt = ts(); await deps.store.saveIntent(intent); }
        event(review, by, "reconciled", `Found the ${review.uncertain.stage} by reading the sandbox`);
        review.uncertain = null;
        await deps.store.saveReview(review);
        return review;
      });
    },
  };

  async function claim(review: Review, stage: "vendor" | "check"): Promise<Intent> {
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
    return intent;
  }

  async function markUncertain(review: Review, intent: Intent, by: string, detail: string) {
    intent.state = "uncertain"; intent.updatedAt = ts();
    await deps.store.saveIntent(intent);
    review.state = "uncertain"; review.uncertain = { stage: intent.stage, intentId: intent.id, at: ts() };
    event(review, by, `${intent.stage}_uncertain`, detail);
    await deps.store.saveReview(review);
  }

  async function handleWriteError(e: unknown, review: Review, intent: Intent, by: string): Promise<never> {
    if (e instanceof ChecksError) throw e;
    if (e instanceof ProviderRejectedError) {
      intent.state = "rejected"; intent.updatedAt = ts();
      await deps.store.saveIntent(intent);
      review.state = "held";
      review.holds = [...review.holds, { code: "provider_rejected", message: e.message }];
      event(review, by, `${intent.stage}_rejected`, e.message);
      await deps.store.saveReview(review);
      throw new ChecksError(409, "provider_rejected", e.message);
    }
    // Uncertain or unexpected after the claim: never assume nothing happened.
    await markUncertain(review, intent, by, e instanceof ProviderUncertainError ? e.message : "The sandbox request did not complete");
    throw new ChecksError(502, "write_uncertain", "The sandbox did not confirm the result. Reconcile before doing anything else.");
  }
}
export type ChecksService = ReturnType<typeof createChecksService>;
// Re-exported for tests.
export { sameText };
