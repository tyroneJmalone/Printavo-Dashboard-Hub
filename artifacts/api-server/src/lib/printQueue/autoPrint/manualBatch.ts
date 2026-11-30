import type { Logger } from "pino";
import { db, pool, pqPrintRunsTable, pqPrintJobsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { getAutoPrintConfig } from "./config";
import { printNodeConfigured } from "./printNode";
import { fetchLiveOrderStatus } from "./liveDiscovery";
import { printAttemptKey } from "./candidatePlanning";
import { enqueuePrint, MANUAL_BLOCKING_STATES, MANUAL_OVERRIDABLE_STATES } from "./retryStore";
import { executePrintAttempt, finalizePrintAttempt, refreshRetryRun } from "./retryWorker";
import { startRunHeartbeat } from "./runHeartbeat";
import { isInternalReplacementInvoice } from "../../purchasing/internalInvoicePolicy";
import {
  claimRunSlot, releaseRunSlot, anyRunActive, persistSummary, sweepInterruptedRuns, toRunDto,
  EMPTY_COUNTS, type RunSummary, type StartAutoPrintResult,
} from "./engine";

/**
 * Manual batch printing: an administrator selects specific invoice numbers
 * and sends them through the SAME durable AutoPrint path (render format,
 * copies, cover sheet, PrintNode submission fence, Hub PO copies, MERCH
 * categories and status routing). Differences from a scheduled run:
 *  - no source-status discovery: only the selected invoices are considered;
 *  - the reprint gate is bypassed (the selection is the authorization), but
 *    unresolved/uncertain prior submissions still block a new send;
 *  - status/category moves only apply to invoices currently in an AutoPrint
 *    source status — anything else prints without being moved.
 * Accepted prints count as printed for later AutoPrint runs.
 */

export const MAX_MANUAL_BATCH = 30;
const INTER_ORDER_DELAY_MS = 2_000;

export interface ManualBatchCandidate {
  visualId: number;
  found: boolean;
  orderId: string | null;
  kind: "invoice" | "quote" | null;
  nickname: string | null;
  customer: string | null;
  statusName: string | null;
  inSourceStatus: boolean;
  lastPrintedAt: string | null;
  blockedReason: string | null;
}

interface MirrorRow {
  printavo_id: string; visual_id: number; order_type: string; nickname: string | null;
  customer: string | null; status_id: string | null; status_name: string | null;
}

/** Invoice preferred over a quote that shares the visual id. */
async function mirrorRows(visualIds: number[]): Promise<Map<number, MirrorRow>> {
  if (!visualIds.length) return new Map();
  const { rows } = await pool.query<MirrorRow>(
    `SELECT DISTINCT ON (visual_id) printavo_id, visual_id, order_type, nickname,
       coalesce(customer_company, contact_name) AS customer, status_id, status_name
     FROM pv_orders WHERE visual_id = ANY($1::int[])
     ORDER BY visual_id, (order_type = 'invoice') DESC, synced_at DESC NULLS LAST`, [visualIds]);
  return new Map(rows.map((r) => [Number(r.visual_id), r]));
}

async function describe(rows: MirrorRow[], requested: number[]): Promise<ManualBatchCandidate[]> {
  const config = await getAutoPrintConfig();
  const sources = new Set(config.sourceStatusIds);
  const byId = new Map(rows.map((r) => [Number(r.visual_id), r]));
  const ids = requested.map(String);
  const { rows: history } = ids.length ? await pool.query<{ visual_id: string; printed: Date | null; blocking: boolean; had_source: boolean }>(
    `SELECT visual_id, max(printed_at) FILTER (WHERE status = 'printed') AS printed,
       bool_or(status = ANY($2::text[]) OR (status = ANY($3::text[])
         AND (lease_token IS NOT NULL OR printnode_job_id IS NOT NULL))) AS blocking,
       bool_or(source_status_id = ANY($4::text[])) AS had_source
     FROM pq_print_jobs WHERE doc_type = 'workorder' AND visual_id = ANY($1::text[]) GROUP BY visual_id`,
    [ids, MANUAL_BLOCKING_STATES, MANUAL_OVERRIDABLE_STATES, config.sourceStatusIds]) : { rows: [] };
  const hist = new Map(history.map((h) => [Number(h.visual_id), h]));
  return requested.map((visualId) => {
    const row = byId.get(visualId);
    const h = hist.get(visualId);
    const blockedReason = isInternalReplacementInvoice(visualId)
      ? "Internal replacements invoice needs no workorder"
      : !row ? "Not found in Hub’s synced orders"
      : h?.blocking ? "An earlier print is in progress or may already have reached PrintNode — resolve it in Retries first"
      : null;
    return {
      visualId, found: !!row, orderId: row?.printavo_id ?? null,
      kind: row ? (row.order_type === "invoice" ? "invoice" : "quote") : null,
      nickname: row?.nickname ?? null, customer: row?.customer ?? null,
      statusName: row?.status_name ?? null,
      // Error-status invoices route from their failed AutoPrint job's source status.
      inSourceStatus: !!row?.status_id && (sources.has(row.status_id) ||
        (row.status_id === config.errorStatusId && !!h?.had_source)),
      lastPrintedAt: h?.printed ? new Date(h.printed).toISOString() : null,
      blockedReason,
    };
  });
}

/** Read-only lookup: exact numbers, or a prefix/nickname search (mirror data, no Printavo calls). */
export async function lookupManualBatch(input: { invoices?: number[]; q?: string }): Promise<ManualBatchCandidate[]> {
  if (input.invoices?.length) {
    const map = await mirrorRows(input.invoices);
    return describe([...map.values()], input.invoices);
  }
  const q = (input.q ?? "").trim();
  if (!q) return [];
  const { rows } = await pool.query<MirrorRow>(
    `SELECT DISTINCT ON (visual_id) printavo_id, visual_id, order_type, nickname,
       coalesce(customer_company, contact_name) AS customer, status_id, status_name
     FROM pv_orders
     WHERE ($1 ~ '^[0-9]+$' AND visual_id::text LIKE $1 || '%')
        OR (length($1) >= 3 AND (nickname ILIKE '%' || $1 || '%' OR customer_company ILIKE '%' || $1 || '%'))
     ORDER BY visual_id DESC, (order_type = 'invoice') DESC, synced_at DESC NULLS LAST
     LIMIT 15`, [q]);
  return describe(rows, rows.map((r) => Number(r.visual_id)));
}

export async function startManualBatchRun(
  visualIds: number[], requestedBy: string, log: Logger,
): Promise<StartAutoPrintResult> {
  const unique = [...new Set(visualIds)];
  if (!unique.length) return { status: "invalid", message: "Select at least one invoice" };
  if (unique.length > MAX_MANUAL_BATCH) return { status: "invalid", message: `Maximum ${MAX_MANUAL_BATCH} invoices per batch` };
  if (anyRunActive()) return { status: "conflict" };
  const config = await getAutoPrintConfig();
  if (config.dryRun) return { status: "invalid", message: "AutoPrint is in dry-run mode; turn dry run off to print manual batches" };
  if (!config.printerId || !Number.isSafeInteger(Number(config.printerId)) || Number(config.printerId) <= 0) {
    return { status: "invalid", message: "No printer configured" };
  }
  if (!printNodeConfigured()) return { status: "invalid", message: "PrintNode API key is not configured" };

  await sweepInterruptedRuns();
  const summary: RunSummary = {
    counts: { ...EMPTY_COUNTS, candidates: unique.length }, dryRun: false,
    printerId: config.printerId, printerName: config.printerName,
    requestedBy, requestedInvoices: unique,
  };
  const [row] = await db.insert(pqPrintRunsTable).values({
    trigger: "manual_batch", dryRun: false, status: "running", startedAt: new Date(),
    summary: summary as unknown as Record<string, unknown>,
  }).returning();
  if (!claimRunSlot(row.id)) {
    await persistSummary(row.id, { status: "failed", finishedAt: new Date(), summary: { ...summary, error: "Another run started first" } });
    return { status: "conflict" };
  }
  const stopHeartbeat = startRunHeartbeat(async () => {
    await db.update(pqPrintRunsTable).set({ updatedAt: new Date() })
      .where(and(eq(pqPrintRunsTable.id, row.id), eq(pqPrintRunsTable.status, "running")));
  }, (err) => log.error({ err, runId: row.id }, "Manual batch heartbeat failed"));
  void runManualBatch(row.id, unique, summary, log)
    .finally(() => { stopHeartbeat(); releaseRunSlot(row.id); })
    .catch((err) => log.error({ err, runId: row.id }, "Manual batch crashed"));
  return { status: "started", run: toRunDto(row) };
}

async function runManualBatch(runId: string, visualIds: number[], summary: RunSummary, log: Logger) {
  const counts = summary.counts;
  const errors: string[] = [];
  try {
    const config = await getAutoPrintConfig();
    const mirror = await mirrorRows(visualIds);
    const base = { runId, docType: "workorder", printerId: config.printerId, printerName: config.printerName, copies: config.copies };
    const skip = async (visualId: number, reason: string, extra: Partial<typeof pqPrintJobsTable.$inferInsert> = {}) => {
      await db.insert(pqPrintJobsTable).values({
        ...base, printavoOrderId: mirror.get(visualId)?.printavo_id ?? `visual:${visualId}`,
        visualId: String(visualId), nickname: mirror.get(visualId)?.nickname ?? null,
        status: "skipped", reason, ...extra,
      });
      counts.skipped++;
    };
    let first = true;
    for (const visualId of visualIds) {
      if (!first) await new Promise((r) => setTimeout(r, INTER_ORDER_DELAY_MS));
      first = false;
      try {
        if (isInternalReplacementInvoice(visualId)) { await skip(visualId, "internal_replacements_invoice_no_workorder"); continue; }
        const order = mirror.get(visualId);
        if (!order) { await skip(visualId, "invoice_not_found_in_hub"); continue; }
        const kind = order.order_type === "invoice" ? "invoice" : "quote";
        const live = await fetchLiveOrderStatus(kind, order.printavo_id);
        if (!live || live.orderId !== order.printavo_id || live.visualId !== visualId || !live.statusId) {
          await skip(visualId, "live_identity_unverified"); continue;
        }
        // Same ordering as enqueuePrint's reservation check, so the expected prior matches.
        const latest = (await pool.query<{ id: string; printed_at: Date | null }>(
          `SELECT id, printed_at FROM pq_print_jobs WHERE doc_type = 'workorder' AND status = 'printed'
             AND (printavo_order_id = $1 OR visual_id = $2)
           ORDER BY coalesce(printed_at, created_at) DESC, id DESC LIMIT 1`, [order.printavo_id, String(visualId)])).rows[0];
        // An invoice that AutoPrint moved to its error status is routed as if it
        // were still in the source status of the failed job (user-approved
        // 2026-11-30). Without such a job we cannot know the route: print only.
        const routingSource = live.statusId === config.errorStatusId && config.errorStatusId
          ? (await pool.query<{ source_status_id: string; source_status_name: string | null }>(
              `SELECT source_status_id, source_status_name FROM pq_print_jobs
                WHERE doc_type = 'workorder' AND (printavo_order_id = $1 OR visual_id = $2)
                  AND source_status_id = ANY($3::text[])
                ORDER BY created_at DESC, id DESC LIMIT 1`,
              [order.printavo_id, String(visualId), config.sourceStatusIds])).rows[0] ?? null
          : null;
        const statusChangesAllowed = config.sourceStatusIds.includes(live.statusId) || !!routingSource;
        const cycle = `manual:${runId}`;
        const queued = await enqueuePrint({
          ...base, printavoOrderId: order.printavo_id, visualId: String(visualId), nickname: order.nickname,
          sourceStatusId: live.statusId, sourceStatusName: live.statusName,
          priorJobId: latest?.id ?? null, priorPrintedAt: latest?.printed_at ?? null,
          status: "retry_pending", eligibilityCycle: cycle,
          attemptKey: printAttemptKey(`visual:${visualId}`, cycle, "manual_batch"),
        }, {
          orderKind: kind, delaysMinutes: config.retryDelaysMinutes,
          errorStatusId: statusChangesAllowed ? config.errorStatusId : null,
          manualSelection: { requestedBy: summary.requestedBy ?? "admin" }, statusChangesAllowed,
          ...(routingSource ? { routingSource: { statusId: routingSource.source_status_id, statusName: routingSource.source_status_name } } : {}),
        });
        if (!queued) {
          await skip(visualId, "prior_submission_unresolved", { sourceStatusId: live.statusId, sourceStatusName: live.statusName });
          continue;
        }
        const result = await executePrintAttempt(queued.id, `manual:${summary.requestedBy ?? "admin"}`);
        if (result) await finalizePrintAttempt(result, log);
        if (result?.status === "printed") { counts.printed++; if (result.isReprint) counts.reprinted++; }
        else if (result?.status === "exhausted") counts.failed++;
        else counts.pending++;
      } catch (err) {
        counts.failed++;
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`#${visualId}: ${message}`);
        log.error({ err, runId, visualId }, "Manual batch invoice failed");
      }
      await persistSummary(runId, { summary: { ...summary, counts } });
    }
    await persistSummary(runId, {
      status: counts.pending ? "pending" : counts.failed ? "failed" : "success",
      finishedAt: new Date(), summary: { ...summary, counts, error: errors.length ? errors.join("; ") : null },
    });
    await refreshRetryRun(runId);
  } catch (err) {
    await persistSummary(runId, {
      status: "failed", finishedAt: new Date(),
      summary: { ...summary, counts, error: err instanceof Error ? err.message : String(err) },
    });
    log.error({ err, runId }, "Manual batch failed");
  }
}
