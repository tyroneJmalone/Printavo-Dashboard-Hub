import type { ReviewLine, LineResult } from "../../chipply/categoryReview";

/**
 * Read-only reconciliation of a held status/category correction.
 * Pure classification only: callers gather live Printavo reads and local
 * records, this decides what is confirmed, what remains and what cannot be
 * established. Nothing here may write upstream.
 */
export type ReconcileOutcome = "confirmed" | "remaining" | "unknown" | "conflict";
export type ReconcileItem = {
  key: string; kind: "status" | "category"; label: string; outcome: ReconcileOutcome; detail: string;
  lineId?: string; targetId?: string; currentId?: string | null;
};
export type ReconcileStatusJob = { id: string; status: string; line?: { status: string; error?: string | null } | null };
export type ReconcileReview = { id: string; state: string; snapshot: { lines: ReviewLine[] }; results: LineResult[] | null };
export type ReconcileClaim = { line_item_id: string; review_id: string; state: string };
export type ReconcileLine = { id: string; itemNumber?: string | null; color?: string | null; category?: { id: string; name?: string | null } | null };
export type ReconcileInput = {
  orderId: string; expectedStatusId: string; targetStatusId: string; targetStatusName: string;
  liveStatusId: string | null; liveStatusName: string | null;
  statusJobId?: string; statusDispatchState?: string;
  /** Proven by durable records (same rules as recovery inspection) that no status job was requested. */
  statusNotSubmitted: boolean;
  statusJobs: ReconcileStatusJob[]; reviewIds: string[]; reviews: ReconcileReview[];
  claims: ReconcileClaim[]; liveLines: ReconcileLine[];
};
export type ReconcileResult = { items: ReconcileItem[]; blockers: string[]; canRelease: boolean; canStage: boolean };

function statusItem(i: ReconcileInput, blockers: string[]): ReconcileItem {
  const base = { key: "status", kind: "status" as const, label: `Status → ${i.targetStatusName || i.targetStatusId}` };
  if (i.statusJobs.some(j => j.status === "running")) blockers.push("A status job for this invoice is still running. Wait for it to finish, then verify again.");
  if (i.liveStatusId === i.targetStatusId) return { ...base, outcome: "confirmed", detail: "Live invoice is at the intended destination status." };
  if (i.liveStatusId !== i.expectedStatusId) {
    return { ...base, outcome: "conflict", detail: `Live invoice is now at ${i.liveStatusName ?? "an unknown status"}, not the printed source or destination. It will not be moved.` };
  }
  if (!i.statusJobs.length) {
    if (i.statusJobId) return { ...base, outcome: "unknown", detail: "The recorded status job could not be found; whether it ran cannot be established." };
    if (i.statusNotSubmitted) return { ...base, outcome: "remaining", detail: "Status change was never submitted. Invoice is still at the source status." };
    if (i.statusDispatchState === "attempted") {
      return { ...base, outcome: "remaining", detail: "The status request was interrupted, but no status job for this invoice exists after it; no status write was submitted. Invoice is still at the source status." };
    }
    return { ...base, outcome: "unknown", detail: "This older correction did not record whether a status change was requested, and no matching status job was found. Whether a status change was submitted cannot be established." };
  }
  const lines = i.statusJobs.map(j => j.line?.status ?? "missing");
  if (lines.includes("done")) {
    return { ...base, outcome: "conflict", detail: "A status job reported this change as done, yet the invoice is back at the source status. Someone may have moved it; it will not be resent automatically." };
  }
  if (lines.every(s => s === "skipped" || s === "stale")) {
    return { ...base, outcome: "remaining", detail: "The status job skipped this invoice without writing. Invoice is still at the source status." };
  }
  return { ...base, outcome: "unknown", detail: "The status job stopped without confirming this invoice (failed or interrupted). Live status is still the source, but whether Printavo received and later reverted a change cannot be established." };
}

export function classifyReconciliation(i: ReconcileInput): ReconcileResult {
  const blockers: string[] = [];
  const items: ReconcileItem[] = [statusItem(i, blockers)];
  const known = new Set(i.reviews.map(r => r.id));
  for (const id of i.reviewIds) if (!known.has(id)) {
    items.push({ key: `review:${id}`, kind: "category", label: "Category review record", outcome: "unknown", detail: "An earlier category review record is missing; its line targets cannot be established." });
  }
  const requirements = new Map<string, ReviewLine>();
  const conflicting = new Set<string>();
  for (const review of i.reviews) for (const line of review.snapshot.lines) {
    if (line.orderId !== i.orderId || !line.eligible || !line.recommendedCategoryId) continue;
    const earlier = requirements.get(line.lineItemId);
    if (earlier && earlier.recommendedCategoryId !== line.recommendedCategoryId) conflicting.add(line.lineItemId);
    requirements.set(line.lineItemId, line);
  }
  for (const [lineId, expected] of [...requirements].sort(([a], [b]) => a.localeCompare(b))) {
    const live = i.liveLines.find(l => l.id === lineId);
    const label = `Line ${lineId}${live ? ` · ${live.itemNumber ?? ""} ${live.color ?? ""}`.trimEnd() : ""} → ${expected.recommendedCategoryName}`;
    const item = { key: `category:${lineId}`, kind: "category" as const, label, lineId, targetId: expected.recommendedCategoryId! };
    if (conflicting.has(lineId)) { items.push({ ...item, outcome: "unknown", detail: "Earlier reviews targeted different categories for this line." }); continue; }
    if (!live || !Object.hasOwn(live, "category") || live.category === undefined || (live.category !== null && !live.category.id)) {
      items.push({ ...item, outcome: "unknown", detail: "Line is missing from the live invoice or its category could not be read." }); continue;
    }
    const currentId = live.category?.id ?? null;
    const claim = i.claims.find(c => c.line_item_id === lineId);
    if (claim && !i.reviewIds.includes(claim.review_id)) {
      items.push({ ...item, currentId, outcome: "conflict", detail: "Another category review owns this line's claim; it is left untouched." }); continue;
    }
    if (currentId === expected.recommendedCategoryId) { items.push({ ...item, currentId, outcome: "confirmed", detail: "Live category already matches the intended category." }); continue; }
    if (currentId !== null) {
      items.push({ ...item, currentId, outcome: "conflict", detail: `A different category (${live.category?.name ?? currentId}) is assigned. It will never be overwritten.` }); continue;
    }
    const wasConfirmed = i.reviews.some(r => r.results?.some(l => l.lineItemId === lineId && l.outcome === "updated"));
    if (wasConfirmed) { items.push({ ...item, currentId, outcome: "conflict", detail: "Printavo previously confirmed this category, but the line is blank now. Someone may have removed it." }); continue; }
    const uncertain = (claim && ["unknown", "in_flight"].includes(claim.state)) ||
      i.reviews.some(r => r.state === "committing" || r.results?.some(l => l.lineItemId === lineId && l.outcome === "unknown"));
    items.push({ ...item, currentId, outcome: "remaining", detail: uncertain
      ? "The earlier write was unconfirmed or interrupted; the live line is still blank, so the category was not applied."
      : "Live line is still blank; the category was not applied." });
  }
  const canRelease = blockers.length === 0;
  // Staging only continues proven remaining work; anything unknown or conflicting can only be released.
  const canStage = canRelease && items.some(x => x.outcome === "remaining") &&
    !items.some(x => x.outcome === "conflict" || x.outcome === "unknown");
  return { items, blockers, canRelease, canStage };
}

/** Every item that is not live-confirmed needs an explicit human acknowledgement. */
export function missingAcknowledgements(items: ReconcileItem[], acknowledged: string[]) {
  const given = new Set(acknowledged);
  return items.filter(x => x.outcome !== "confirmed" && !given.has(x.key)).map(x => x.key);
}

/** Staging attestation honored by recovery inspection only while unexpired. */
export type ReconcileAttestation = {
  verificationId: string; actor: string; at: string; expiresAt: string;
  interruptedReviews: string[]; statusCleared: boolean;
};
export const activeAttestation = (a: ReconcileAttestation | undefined | null, actor: string) =>
  a && a.actor === actor && Date.parse(a.expiresAt) > Date.now() ? a : null;
