import { randomUUID } from "node:crypto";
import { db, pool, pqPrintJobsTable as jobs, pqPrintRunsTable as runs, type PqPrintJob } from "@workspace/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { PvOrderDetailNode } from "@workspace/printavo";
import type { Logger } from "pino";
import type { AutoPrintFollowupInvoice, AutoPrintFollowupPreview } from "@workspace/api-zod";
import { getAutoPrintConfig } from "./config";
import { getPrintavoClient } from "../../printavoGateway";
import { workorderDetailQuery } from "./workorderDetailQuery";
import { fetchLiveOrderStatus } from "./liveDiscovery";
import { classifyAutoPrint, planMerchCategories } from "./decorationEvidence";
import { conditionalAutoPrintDestination } from "./routing";
import { destinationMappingForClassification } from "../../purchasing/decorationClassifier";
import { businessDaysUntilDue } from "../../purchasing/businessDays";
import { liveCategories, previewReview, commitReview } from "../../chipply/categoryReview";
import { startPqStatusJob, getPqStatusJob } from "../statusJobs";
import { followupEligibility, followupHash, followupDisplayState, normalizeFollowupDates } from "./followupPolicy";
import { readRecoveryParent, inspectRecovery, claimRecovery, type Recovery } from "./followupRecovery";
import { classifyReconciliation, missingAcknowledgements, type ReconcileAttestation, type ReconcileItem, type ReconcileResult } from "./followupReconcile";

const PREFIX = "autoprint.followup.preview:";
const lockKey = (id: string) => `autoprint.followup.invoice:${id}`;
const VERIFY = "autoprint.followup.verify:";
/** Confirm workers owned by this process; an "applying" preview absent here died in a restart. */
const activeConfirms = new Set<string>();
const BOOT_ID = randomUUID();
/** Worker ids are written atomically with the "applying" claim, so a live worker is never swept. */
const workerAlive = (p: Preview) => !!p.worker && activeConfirms.has(p.worker);
type Detail = PvOrderDetailNode & { nickname?: string | null; customerDueAt?: string | null };
type Entry = AutoPrintFollowupInvoice & {
  orderId: string; fingerprint?: string; expectedStatusId?: string;
  targetStatusId?: string; reviews?: string[]; recovery?: Recovery;
  statusDispatchState?: "not_started" | "attempted" | "not_submitted"; statusDispatchAt?: string;
  reconciled?: ReconcileAttestation; resolutions?: Resolution[];
};
type Resolution = { verificationId: string; action: "release" | "stage"; actor: string; at: string;
  acknowledged: { key: string; label: string; outcome: string }[]; note: string | null };
type Preview = Omit<AutoPrintFollowupPreview, "invoices"> & {
  runId: string; configHash: string; invoices: Entry[]; worker?: string;
};
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const dto = (p: Preview): AutoPrintFollowupPreview => ({ // internal fields (worker, hashes, intents) never leave the server
  previewId: p.previewId, state: followupDisplayState(p.state, p.invoices), expiresAt: p.expiresAt, actor: p.actor,
  invoices: p.invoices.map(({ orderId, fingerprint, expectedStatusId, targetStatusId, reviews, recovery, statusDispatchState,
    statusDispatchAt, reconciled, resolutions, ...row }) => row),
});
async function save(p: Preview) {
  await pool.query("UPDATE app_settings SET value=$2::jsonb,updated_at=now() WHERE key=$1", [PREFIX + p.previewId, JSON.stringify(p)]);
}
async function candidates(runId: string) {
  return db.select({ job: jobs, dryRun: runs.dryRun }).from(jobs)
    .innerJoin(runs, eq(runs.id, jobs.runId))
    .where(and(eq(jobs.runId, runId), eq(jobs.docType, "workorder"), eq(jobs.status, "printed")));
}
function base(job: PqPrintJob): Entry {
  return { jobId: job.id, orderId: job.printavoOrderId, visualId: job.visualId ?? "",
    nickname: job.nickname ?? "", currentStatus: job.sourceStatusName ?? "Unknown",
    targetStatus: "", categories: [], eligible: true, statusDispatchState: "not_started", message: "Preview will read the live invoice and current saved rules.", state: "candidate" };
}
async function livePlan(job: PqPrintJob, dryRun: boolean, config: Awaited<ReturnType<typeof getAutoPrintConfig>>) {
  const [latest] = await db.select().from(jobs).where(and(eq(jobs.printavoOrderId, job.printavoOrderId),
    eq(jobs.docType, "workorder"), eq(jobs.status, "printed"))).orderBy(desc(jobs.createdAt)).limit(1);
  if (latest?.id !== job.id) throw new Error("A newer accepted workorder exists. Use its run instead.");
  const active = await db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.printavoOrderId, job.printavoOrderId),
    inArray(jobs.status, ["pending", "retry_pending", "submission_unknown"]))).limit(1);
  if (active.length) throw new Error("Another print/retry or unknown submission is active. Review that first.");
  const live = await fetchLiveOrderStatus("invoice", job.printavoOrderId);
  const response = await getPrintavoClient().query<{ invoice?: Detail | null }>(workorderDetailQuery("invoice", job.printavoOrderId));
  const node = response.invoice;
  if (!live || !node || live.orderId !== job.printavoOrderId || node.id !== job.printavoOrderId ||
      String(live.visualId) !== job.visualId || String(node.visualId) !== job.visualId) throw new Error("Live invoice identity could not be verified.");
  const classification = classifyAutoPrint(node);
  const target = config.routingMode === "conditional" ? conditionalAutoPrintDestination(config.routingRules, {
    classification, nickname: node.nickname ?? null, sourceStatusId: job.sourceStatusId,
    businessDaysOut: node.customerDueAt ? businessDaysUntilDue(new Date(), new Date(node.customerDueAt)) : null,
  }) : destinationMappingForClassification(classification, config.categoryMappings);
  const rule = config.routingMode === "conditional" ? target as import("./configValidation").AutoPrintRoutingRule | null : null;
  const reason = followupEligibility({
    accepted: job.status === "printed" && !!job.printnodeJobId, dryRun,
    merch: /\bMERCH\b/i.test(job.sourceStatusName ?? "") && /\bMERCH\b/i.test(live.statusName ?? ""),
    recognized: /^\d{5,7}\s/.test(node.nickname ?? ""),
    currentStatusId: live.statusId, sourceStatusId: job.sourceStatusId, targetStatusId: target?.statusId ?? null,
    complete: !node.lineItemGroups.pageInfo.hasNextPage && node.lineItemGroups.nodes.every(g =>
      !g.lineItems.pageInfo.hasNextPage && !g.imprints.pageInfo.hasNextPage),
  });
  if (reason) throw new Error(reason);
  const assignments = planMerchCategories(node, rule, node.nickname ?? null, job.sourceStatusName);
  const fingerprint = followupHash({ node: normalizeFollowupDates(node), live, assignments, target });
  return { node, live, target: target!, assignments, fingerprint };
}

export async function previewFollowup(runId: string, jobIds: string[], actor: string, recoveryParent?: string): Promise<AutoPrintFollowupPreview> {
  const config = await getAutoPrintConfig();
  const available = await candidates(runId);
  const p: Preview = { previewId: randomUUID(), state: "preview", actor, runId, configHash: followupHash(config),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), invoices: [] };
  for (const id of jobIds) {
    const selected = available.find(c => c.job.id === id);
    if (!selected) throw new Error("A selected workorder is not an accepted print in this run.");
    const { job, dryRun } = selected;
    const entry = base(job);
    try {
      const locked = await pool.query("SELECT 1 FROM app_settings WHERE key=$1", [lockKey(job.printavoOrderId)]);
      if (locked.rowCount && !recoveryParent) throw new Error("A previous correction is active or needs manual verification. Use Review & Resolve in correction history.");
      const plan = await livePlan(job, dryRun, config);
      if (recoveryParent) entry.recovery = await inspectRecovery(recoveryParent, job.id, plan.node,
        plan.live.statusId!, plan.target.statusId, plan.assignments, actor);
      entry.nickname = plan.node.nickname ?? entry.nickname;
      entry.currentStatus = plan.live.statusName ?? "";
      entry.expectedStatusId = plan.live.statusId!;
      entry.targetStatusId = plan.target.statusId;
      entry.targetStatus = plan.target.statusName;
      entry.fingerprint = plan.fingerprint;
      entry.reviews = [];
      const categories = plan.assignments.length ? await liveCategories() : [];
      for (const name of new Set(plan.assignments.map(a => a.categoryName))) {
        const matches = categories.filter(c => c.name.trim().toLowerCase() === name.toLowerCase());
        if (matches.length !== 1) throw new Error(`Missing or ambiguous live category: ${name}`);
        const selectedLines = plan.assignments.filter(a => a.categoryName === name);
        for (let i = 0; i < selectedLines.length; i += 100) {
          const review = await previewReview(actor, selectedLines.slice(i, i + 100).map(a => ({
            orderId: job.printavoOrderId, lineItemId: a.lineItemId,
          })), false, matches[0].id);
          if (review.lines.some(l => !l.eligible || l.statusId !== entry.expectedStatusId)) throw new Error("Category or status changed while previewing. Preview again.");
          entry.reviews.push(review.previewId);
        }
      }
      entry.categories = plan.assignments.map(a => {
        const line = plan.node.lineItemGroups.nodes.flatMap(g => g.lineItems.nodes).find(l => l.id === a.lineItemId);
        return `Line ${a.lineItemId} · ${line?.itemNumber ?? ""} ${line?.color ?? ""} · ${line?.items ?? 0} units → ${a.categoryName}`;
      });
      entry.state = entry.categories.length || entry.expectedStatusId !== entry.targetStatusId ? "ready" : "noop";
      entry.eligible = entry.state === "ready";
      entry.message = entry.eligible ? "Only the listed changes will be applied. Existing nonblank categories are preserved." : "Already matches the rules; no changes needed.";
      if (entry.recovery) {
        const verified = entry.recovery.categories.filter(c => c.currentId === c.targetId);
        entry.categories.unshift(...verified.map(c => `Confirmed · Line ${c.lineId} → ${c.targetName} (no write)`));
        entry.state = "ready"; entry.eligible = true;
        entry.message = `Recovery review: ${verified.length} categories already correct; ${plan.assignments.length} still blank. Confirmation applies only remaining changes and resolves this hold. No printing. Avoid editing this invoice in Printavo during recovery.`;
      }
    } catch (e) { entry.eligible = false; entry.state = "blocked"; entry.message = message(e); }
    p.invoices.push(entry);
  }
  await pool.query("INSERT INTO app_settings(key,value) VALUES($1,$2::jsonb)", [PREFIX + p.previewId, JSON.stringify(p)]);
  return dto(p);
}

export async function reviewFollowup(parentId: string, jobIds: string[], actor: string) {
  // One invoice per recovery preview keeps each hold and confirmation independent.
  if (jobIds.length !== 1) throw new Error("Review one held invoice at a time.");
  const { parent } = await readRecoveryParent(parentId, jobIds[0]);
  return previewFollowup(parent.runId, jobIds, actor, parentId);
}

/** Claim before side effects. Restart/timeout ambiguity is durable and cannot replay. */
export async function confirmFollowup(id: string, actor: string, log: Logger) {
  const config = await getAutoPrintConfig();
  const workerId = `${BOOT_ID}:${randomUUID()}`;
  activeConfirms.add(workerId); // Registered before the claim so no sweep can see an unowned "applying" row.
  try {
    const claim = await pool.query(`UPDATE app_settings SET value=value || jsonb_build_object('state','applying','worker',$4::text),updated_at=now()
      WHERE key=$1 AND value->>'actor'=$2 AND value->>'state'='preview'
        AND (value->>'expiresAt')::timestamptz > now() AND value->>'configHash'=$3 RETURNING value`,
      [PREFIX + id, actor, followupHash(config), workerId]);
    if (!claim.rowCount) throw new Error("Preview expired, rules changed, or confirmation already claimed. Refresh history; do not resend.");
    return await applyClaimed(id, claim.rows[0].value as Preview, actor, log);
  } finally { activeConfirms.delete(workerId); }
}

async function applyClaimed(id: string, p: Preview, actor: string, log: Logger) {
  const available = await candidates(p.runId);
  const statusEntries: Entry[] = [];
  for (const entry of p.invoices) {
    if (!entry.eligible) continue;
    let locked = false, attempted = false;
    try {
      const selected = available.find(c => c.job.id === entry.jobId);
      if (!selected) throw new Error("Accepted print is no longer available.");
      if (!entry.recovery) locked = !!(await pool.query("INSERT INTO app_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING RETURNING key",
        [lockKey(entry.orderId), JSON.stringify({ previewId: id, actor })])).rowCount;
      if (!entry.recovery && !locked) throw new Error("Another correction is active or unresolved; manual review required.");
      const freshConfig = await getAutoPrintConfig();
      if (followupHash(freshConfig) !== p.configHash) throw new Error("Rules changed after preview.");
      const plan = await livePlan(selected.job, selected.dryRun, freshConfig);
      if (plan.fingerprint !== entry.fingerprint) throw new Error("Invoice details, status, or destination changed since preview. No changes made.");
      if (entry.recovery) {
        const freshRecovery = await inspectRecovery(entry.recovery.parentId, entry.jobId, plan.node,
          plan.live.statusId!, plan.target.statusId, plan.assignments, actor);
        if (followupHash(freshRecovery) !== followupHash(entry.recovery)) throw new Error("Recovery evidence changed since preview; review again.");
        attempted = true; // A lost COMMIT response must remain reviewable, not silently unlock.
        await claimRecovery(entry.recovery, entry.jobId, entry.orderId, id, actor);
        locked = true; attempted = true; // Transferred holds must survive any subsequent interruption.
      }
      entry.state = "applying"; await save(p);
      for (const reviewId of entry.reviews ?? []) {
        attempted = true;
        const result = await commitReview(actor, reviewId, log, { postCheckMissing: true });
        const unconfirmed = result.results.filter(r => r.outcome !== "updated" && r.outcome !== "skipped");
        if (unconfirmed.length) throw new Error(`Status change withheld: ${unconfirmed.map(r => `line ${r.lineItemId}: ${r.message}`).join("; ")}`);
      }
      if (entry.expectedStatusId !== entry.targetStatusId) {
        const live = await fetchLiveOrderStatus("invoice", entry.orderId);
        if (!live || live.statusId !== entry.expectedStatusId || String(live.visualId) !== entry.visualId) throw new Error("Status changed during category updates; destination was not applied.");
        entry.state = "applying";
        entry.message = "Category steps completed; preparing the guarded status batch.";
        statusEntries.push(entry);
      } else {
        entry.state = "updated"; entry.message = "Category changes confirmed; invoice was already at the destination status.";
      }
      await save(p);
      if (entry.state === "updated") await pool.query("DELETE FROM app_settings WHERE key=$1 AND value->>'previewId'=$2", [lockKey(entry.orderId), id]);
    } catch (e) {
      const waiting = statusEntries.indexOf(entry);
      if (waiting >= 0) statusEntries.splice(waiting, 1);
      entry.state = attempted ? "review_required" : "blocked"; entry.message = message(e);
      await save(p);
      if (locked && !attempted) await pool.query("DELETE FROM app_settings WHERE key=$1 AND value->>'previewId'=$2", [lockKey(entry.orderId), id]);
    }
  }
  if (statusEntries.length) {
    try {
      if (followupHash(await getAutoPrintConfig()) !== p.configHash) throw new Error("Rules changed during category processing; status batch withheld.");
      const at = new Date().toISOString();
      for (const entry of statusEntries) { entry.statusDispatchState = "attempted"; entry.statusDispatchAt = at; }
      await save(p); // Persist before the non-idempotent status submission.
      const result = await startPqStatusJob("autoprint", statusEntries.map(entry => ({
        orderId: entry.orderId, expectedStatusId: entry.expectedStatusId!, targetStatusId: entry.targetStatusId!,
      })), log);
      if (result.status !== "started") {
        for (const entry of statusEntries) entry.statusDispatchState = "not_submitted";
        throw new Error("Status worker could not accept the batch. Review completed categories before any further action.");
      }
      for (const entry of statusEntries) {
        entry.statusJobId = result.job.id; entry.state = "status_queued";
        entry.message = "Category steps completed; status update queued with a live-status guard. Watch this result before any further action.";
      }
    } catch (e) {
      for (const entry of statusEntries) { entry.state = "review_required"; entry.message = message(e); }
    }
  }
  p.state = "complete"; await save(p);
  return dto(p);
}

export async function listFollowup(runId: string) {
  const available = await candidates(runId);
  // Keep older held corrections reachable even after many newer previews.
  const saved = await pool.query(`SELECT value FROM app_settings p WHERE p.key LIKE $1 AND p.value->>'runId'=$2
    AND (p.key IN (SELECT key FROM app_settings WHERE key LIKE $1 AND value->>'runId'=$2 ORDER BY updated_at DESC LIMIT 20)
      OR EXISTS (SELECT 1 FROM app_settings h WHERE h.key LIKE 'autoprint.followup.invoice:%'
        AND h.value->>'previewId'=p.value->>'previewId'))
    ORDER BY p.updated_at DESC`, [PREFIX + "%", runId]);
  const history: AutoPrintFollowupPreview[] = [];
  for (const row of saved.rows) {
    const p = await sweepInterrupted(row.value as Preview);
    for (const entry of p.invoices.filter(e => e.state === "status_queued" && e.statusJobId)) {
      const statusJob = await getPqStatusJob(entry.statusJobId!);
      if (!statusJob || statusJob.status === "running") continue;
      const line = statusJob.lines.find(l => l.orderId === entry.orderId);
      const live = await fetchLiveOrderStatus("invoice", entry.orderId).catch(() => null);
      if (!live && statusJob.status === "success") continue; // Read outage is not proof of a failed write.
      const confirmed = line && ["done", "skipped"].includes(line.status) && live?.statusId === entry.targetStatusId;
      entry.state = confirmed ? "updated" : "review_required";
      entry.message = confirmed ? "Status and category steps completed. No documents printed." : "Status update needs manual review; do not repeat blindly.";
      // This save is restricted to completed previews; never overwrite an applying worker.
      if (p.state === "complete") {
        const recorded = await pool.query(`UPDATE app_settings SET
          value=jsonb_set(value,ARRAY['invoices',$3::text],$2::jsonb),updated_at=now()
          WHERE key=$1 AND value->>'state'='complete'
          AND value->'invoices'->($3::int)->>'jobId'=$4
          AND value->'invoices'->($3::int)->>'state'='status_queued'
          AND value->'invoices'->($3::int)->>'statusJobId'=$5 RETURNING key`,
          [PREFIX + p.previewId, JSON.stringify(entry), String(p.invoices.indexOf(entry)), entry.jobId, entry.statusJobId]);
        if (confirmed && recorded.rowCount) await pool.query("DELETE FROM app_settings WHERE key=$1 AND value->>'previewId'=$2", [lockKey(entry.orderId), p.previewId]);
      }
    }
    history.push(dto(p));
  }
  return { invoices: available.filter(c => !c.dryRun && c.job.printnodeJobId && /\bMERCH\b/i.test(c.job.sourceStatusName ?? ""))
    .map(c => { const { orderId, statusDispatchState, ...entry } = base(c.job); return entry; }), history };
}

/**
 * Restart recovery: an "applying" preview with no live worker in this process
 * was interrupted. Entries holding the invoice lock become review_required
 * (outcome unknown, never replayed); entries that never took the lock are
 * marked as not started. Local bookkeeping only — no upstream reads or writes.
 */
async function sweepInterrupted(p: Preview): Promise<Preview> {
  if (p.state !== "applying" || workerAlive(p)) return p;
  for (const entry of p.invoices) {
    if (!entry.eligible || !["ready", "applying"].includes(entry.state)) continue;
    const lock = (await pool.query("SELECT value FROM app_settings WHERE key=$1", [lockKey(entry.orderId)])).rows[0]?.value;
    if (lock?.previewId === p.previewId) {
      entry.state = "review_required";
      entry.message = "Interrupted by a server restart before this correction finished. Outcome unknown; use Verify live state before any further action.";
    } else {
      entry.state = "blocked";
      entry.message = "Interrupted by a server restart before this invoice started. No changes were made.";
    }
  }
  p.state = "complete";
  await pool.query("UPDATE app_settings SET value=$2::jsonb,updated_at=now() WHERE key=$1 AND value->>'state'='applying'",
    [PREFIX + p.previewId, JSON.stringify(p)]);
  return p;
}

type Evidence = ReconcileResult & { parent: Preview; entry: Entry; hash: string; visualId: string;
  interruptedReviews: string[] };

/** Read-only: live Printavo reads plus local records. Never writes upstream. */
async function gatherEvidence(parentId: string, jobId: string): Promise<Evidence> {
  const row = (await pool.query("SELECT value FROM app_settings WHERE key=$1", [PREFIX + parentId])).rows[0]?.value as Preview | undefined;
  if (!row) throw new Error("Correction not found.");
  if (row.state === "applying" && workerAlive(row)) throw new Error("This correction is still running. Wait for it to finish, then verify.");
  const parent = await sweepInterrupted(row);
  const entry = parent.invoices.find(e => e.jobId === jobId);
  if (!entry || parent.state !== "complete" || entry.state !== "review_required") {
    throw new Error("Only held corrections needing review can be verified. Refresh history.");
  }
  const lock = (await pool.query("SELECT value FROM app_settings WHERE key=$1", [lockKey(entry.orderId)])).rows[0]?.value;
  if (lock?.previewId !== parentId) throw new Error("This hold was already resolved or belongs to another correction. Refresh history.");
  if (!entry.expectedStatusId || !entry.targetStatusId) throw new Error("The held correction has no recorded status intent; resolve it in Printavo manually.");

  const reviewIds = [...new Set([...(entry.recovery?.reviewIds ?? []), ...(entry.reviews ?? [])])];
  const reviews = reviewIds.length ? (await pool.query(
    "SELECT id,state,snapshot,results FROM chipply_category_reviews WHERE id=ANY($1::text[])", [reviewIds])).rows : [];
  // Same proof rules as recovery inspection, including legacy records without a dispatch state.
  const categoryStoppedStatus = !entry.statusDispatchState && reviews.filter(r => (entry.reviews ?? []).includes(r.id))
    .some(r => (r.results ?? []).some((l: { orderId: string; outcome: string }) => l.orderId === entry.orderId && !["updated", "skipped"].includes(l.outcome)));
  const statusNotSubmitted = categoryStoppedStatus || ["not_started", "not_submitted"].includes(entry.statusDispatchState ?? "") ||
    (!entry.statusDispatchState && [
      "Status worker could not accept the batch. Review completed categories before any further action.",
      "Rules changed during category processing; status batch withheld.",
    ].includes(entry.message));
  // Status job evidence: the recorded job, or any job created after an unproven dispatch (including legacy records).
  const jobIds = entry.statusJobId ? [entry.statusJobId] : !statusNotSubmitted
    ? (await pool.query(`SELECT id FROM pq_status_jobs WHERE trigger='autoprint' AND created_at >= $1::timestamptz - interval '1 minute'
        AND state->'lines' @> $2::jsonb ORDER BY created_at`, [entry.statusDispatchAt ?? new Date(Date.parse(parent.expiresAt) - 10 * 60_000).toISOString(),
        JSON.stringify([{ orderId: entry.orderId, targetStatusId: entry.targetStatusId }])])).rows.map(r => String(r.id))
    : [];
  const statusJobs = [];
  for (const id of jobIds) {
    const job = await getPqStatusJob(id);
    if (job) statusJobs.push({ id, status: job.status, line: job.lines.find(l => l.orderId === entry.orderId) ?? null });
  }
  const lineIds = [...new Set(reviews.flatMap(r => (r.snapshot?.lines ?? []).map((l: { lineItemId: string }) => l.lineItemId)))];
  const claims = lineIds.length ? (await pool.query(
    "SELECT line_item_id,review_id,state FROM chipply_category_claims WHERE line_item_id=ANY($1::text[])", [lineIds])).rows : [];

  const live = await fetchLiveOrderStatus("invoice", entry.orderId);
  const node = (await getPrintavoClient().query<{ invoice?: Detail | null }>(workorderDetailQuery("invoice", entry.orderId))).invoice;
  if (!live || !node || live.orderId !== entry.orderId || node.id !== entry.orderId ||
    String(live.visualId) !== entry.visualId || String(node.visualId) !== entry.visualId) {
    throw new Error("Live invoice identity could not be verified. Nothing was changed.");
  }
  if (node.lineItemGroups.pageInfo.hasNextPage || node.lineItemGroups.nodes.some(g => g.lineItems.pageInfo.hasNextPage)) {
    throw new Error("Live invoice lines could not be read completely. Nothing was changed.");
  }
  const result = classifyReconciliation({
    orderId: entry.orderId, expectedStatusId: entry.expectedStatusId, targetStatusId: entry.targetStatusId,
    targetStatusName: entry.targetStatus, liveStatusId: live.statusId ?? null, liveStatusName: live.statusName ?? null,
    statusJobId: entry.statusJobId, statusDispatchState: entry.statusDispatchState, statusNotSubmitted,
    statusJobs, reviewIds, reviews, claims, liveLines: node.lineItemGroups.nodes.flatMap(g => g.lineItems.nodes),
  });
  const interruptedReviews = reviews.filter(r => r.state === "committing").map(r => String(r.id));
  const hash = followupHash({ entry, lock, items: result.items, blockers: result.blockers, statusJobs, claims, live: live.statusId });
  return { ...result, parent, entry, hash, visualId: entry.visualId, interruptedReviews };
}

/** Locked read-modify-write of one history entry; never removes other entries or history. */
async function mutateEntry(previewId: string, jobId: string, fn: (entry: Entry, client: { query: typeof pool.query }) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const source = (await client.query("SELECT value FROM app_settings WHERE key=$1 FOR UPDATE", [PREFIX + previewId])).rows[0]?.value as Preview | undefined;
    const entry = source?.invoices.find(e => e.jobId === jobId);
    if (!source || !entry) throw new Error("Correction history changed. Verify again.");
    await fn(entry, client as unknown as { query: typeof pool.query });
    await client.query("UPDATE app_settings SET value=$2::jsonb,updated_at=now() WHERE key=$1", [PREFIX + previewId, JSON.stringify(source)]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK"); throw err; }
  finally { client.release(); }
}

type Verification = {
  verificationId: string; previewId: string; jobId: string; visualId: string; actor: string;
  expiresAt: string; checkedAt: string; state: "verified" | "releasing" | "staging" | "released" | "staged" | "stage_failed";
  items: ReconcileItem[]; blockers: string[]; canRelease: boolean; canStage: boolean; hash: string;
  stagedPreviewId?: string;
};
const verificationDto = ({ hash, ...v }: Verification) => ({
  ...v, items: v.items.map(({ key, kind, label, outcome, detail }) => ({ key, kind, label, outcome, detail })),
});

/** Read-only live verification of one held invoice; stores an actor-bound, expiring record. */
export async function verifyFollowup(parentId: string, jobId: string, actor: string) {
  const e = await gatherEvidence(parentId, jobId);
  const v: Verification = { verificationId: randomUUID(), previewId: parentId, jobId, visualId: e.visualId, actor,
    checkedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), state: "verified",
    items: e.items, blockers: e.blockers, canRelease: e.canRelease, canStage: e.canStage, hash: e.hash };
  await pool.query("INSERT INTO app_settings(key,value) VALUES($1,$2::jsonb)", [VERIFY + v.verificationId, JSON.stringify(v)]);
  return verificationDto(v);
}

/**
 * Explicit human resolution. "release" clears the hold with no Printavo writes;
 * "stage" records the attestation and builds a NEW recovery preview that still
 * needs its own confirmation. Neither prints, resends, overwrites categories or
 * deletes history.
 */
export async function resolveFollowup(verificationId: string, actor: string, action: "release" | "stage",
  acknowledged: string[], note: string | null) {
  const stored = (await pool.query("SELECT value FROM app_settings WHERE key=$1", [VERIFY + verificationId])).rows[0]?.value as Verification | undefined;
  if (!stored || stored.actor !== actor || stored.state !== "verified" || Date.parse(stored.expiresAt) <= Date.now()) {
    throw new Error("Verification expired, belongs to another administrator, or was already used. Verify again.");
  }
  const missing = missingAcknowledgements(stored.items, acknowledged);
  if (missing.length) throw new Error("Confirm you checked every unconfirmed item in Printavo before resolving.");
  const fresh = await gatherEvidence(stored.previewId, stored.jobId);
  if (fresh.hash !== stored.hash) throw new Error("Live evidence changed since verification. Nothing was changed; verify again.");
  if (action === "release" && !fresh.canRelease) throw new Error(fresh.blockers[0] ?? "This hold cannot be released yet.");
  if (action === "stage" && !fresh.canStage) throw new Error("Only proven remaining changes without conflicts can be staged. Release the hold instead after handling it in Printavo.");
  const claimed = await pool.query(`UPDATE app_settings SET value=jsonb_set(value,'{state}',$2::jsonb),updated_at=now()
    WHERE key=$1 AND value->>'state'='verified' AND value->>'actor'=$3 RETURNING value`,
    [VERIFY + verificationId, JSON.stringify(action === "release" ? "releasing" : "staging"), actor]);
  if (!claimed.rowCount) throw new Error("This verification was already used. Refresh history.");
  const at = new Date().toISOString();
  const resolution: Resolution = { verificationId, action, actor, at, note: note?.trim() || null,
    acknowledged: fresh.items.filter(i => i.outcome !== "confirmed").map(({ key, label, outcome }) => ({ key, label, outcome })) };
  const entryHash = followupHash(fresh.entry);
  const reset = () => pool.query("UPDATE app_settings SET value=jsonb_set(value,'{state}','\"verified\"'::jsonb) WHERE key=$1 AND value->>'state' IN ('releasing','staging')", [VERIFY + verificationId]).catch(() => {});
  try {
    await mutateEntry(stored.previewId, stored.jobId, async (entry, client) => {
      if (followupHash(entry) !== entryHash) throw new Error("Correction history changed. Verify again.");
      if (action === "release") {
        const released = await client.query("DELETE FROM app_settings WHERE key=$1 AND value->>'previewId'=$2 RETURNING key", [lockKey(entry.orderId), stored.previewId]);
        if (!released.rowCount) throw new Error("This hold was already resolved by someone else.");
        const reviewIds = new Set([...(entry.recovery?.reviewIds ?? []), ...(entry.reviews ?? [])]);
        for (const item of fresh.items.filter(i => i.kind === "category" && i.lineId).sort((x, y) => x.lineId!.localeCompare(y.lineId!))) {
          // Same lock family as the category writer and recovery transfer.
          if (!(await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1,719204)) AS acquired", [item.lineId])).rows[0]?.acquired) {
            throw new Error("A category update is active on this invoice. Verify again later.");
          }
          const claim = (await client.query("SELECT review_id,state FROM chipply_category_claims WHERE line_item_id=$1 FOR UPDATE", [item.lineId])).rows[0];
          // Only this correction's own unresolved claims; never another review's claim.
          if (!claim || !reviewIds.has(claim.review_id) || !["unknown", "in_flight"].includes(claim.state)) continue;
          await client.query("UPDATE chipply_category_claims SET state=$2,updated_at=now() WHERE line_item_id=$1",
            [item.lineId, item.outcome === "confirmed" ? "updated" : "reconciled"]);
        }
        entry.resolutions = [...(entry.resolutions ?? []), resolution];
        entry.state = "resolved"; entry.eligible = false;
        entry.message = `Hold released by ${actor} after live verification (${fresh.items.filter(i => i.outcome === "confirmed").length} confirmed, ${resolution.acknowledged.length} acknowledged). No Printavo changes were made.${resolution.note ? ` Note: ${resolution.note}` : ""}`;
      } else {
        // Recorded before the staged preview is built: the preview binds to this exact history entry.
        entry.resolutions = [...(entry.resolutions ?? []), resolution];
        entry.message = `${entry.message} Verified by ${actor}; staging a separate correction for the remaining changes (needs its own confirmation).`;
        entry.reconciled = { verificationId, actor, at, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          interruptedReviews: fresh.interruptedReviews,
          statusCleared: fresh.items.some(i => i.kind === "status" && i.outcome === "remaining") };
      }
    });
  } catch (err) { await reset(); throw err; }
  let preview: AutoPrintFollowupPreview | undefined;
  if (action === "stage") {
    let failure: string | null = null;
    try {
      preview = await reviewFollowup(stored.previewId, [stored.jobId], actor);
      if (preview.invoices[0]?.state !== "ready") failure = preview.invoices[0]?.message ?? "The staged correction could not be prepared.";
    } catch (err) { failure = message(err); }
    if (failure) {
      // Withdraw the attestation so nothing can use it; the hold stays and history records the withdrawal.
      await mutateEntry(stored.previewId, stored.jobId, async entry => {
        if (entry.reconciled?.verificationId === verificationId) delete entry.reconciled;
        entry.resolutions = [...(entry.resolutions ?? []), { ...resolution, at: new Date().toISOString(), note: `Staging withdrawn: ${failure}` }];
        entry.message = `${entry.message} Staging was withdrawn (${failure}); the hold is unchanged.`;
      }).catch(() => {});
      await pool.query("UPDATE app_settings SET value=$2::jsonb,updated_at=now() WHERE key=$1", [VERIFY + verificationId, JSON.stringify({ ...stored, state: "stage_failed" })]);
      throw new Error(`No correction was staged: ${failure} The hold is unchanged; verify again.`);
    }
  }
  const done: Verification = { ...stored, state: action === "release" ? "released" : "staged", stagedPreviewId: preview?.previewId };
  await pool.query("UPDATE app_settings SET value=$2::jsonb,updated_at=now() WHERE key=$1", [VERIFY + verificationId, JSON.stringify(done)]);
  return { verification: verificationDto(done), preview };
}
