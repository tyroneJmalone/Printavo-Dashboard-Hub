import type { Logger } from "pino";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { refreshOrderDetail, type DetailAgg } from "./detail";

/**
 * Open-goods refresh.
 *
 * The 5-minute poll only re-checks the newest invoices (list crawl floor +
 * product-status sweep). Long-running jobs whose lines still say
 * "need ordering" can sit deeper than that, so edits to them only landed
 * with the nightly full refresh and the Purchasing queue showed stale
 * lines for up to a day (invoice #23416, Dec 2026).
 *
 * Every poll therefore also re-reads the details of invoices that still
 * have a need_ordering line but were not covered by this poll's sweep.
 * Least-recently-checked first, capped per poll so a large backlog can
 * never eat the shared Printavo request budget; the rotation catches the
 * rest on following polls.
 */
export const OPEN_GOODS_REFRESH_MAX = 25;

export interface OpenGoodsAgg {
  candidates: number;
  checked: number;
  failed: number;
}

export async function refreshOpenGoodsOrders(
  alreadyCovered: Set<string>,
  detailAgg: DetailAgg,
  logger: Logger,
  syncRunId: number,
): Promise<{ agg: OpenGoodsAgg; refreshedIds: string[] }> {
  const result = (await db.execute(sql`
    SELECT o.printavo_id
    FROM pv_orders o
    WHERE o.order_type = 'invoice'
      AND EXISTS (
        SELECT 1 FROM pv_line_items li
        WHERE li.order_id = o.printavo_id AND li.product_status = 'need_ordering'
      )
    ORDER BY o.detail_synced_at ASC NULLS FIRST
  `)) as unknown as { rows: { printavo_id: string }[] };

  const candidates = result.rows
    .map((r) => r.printavo_id)
    .filter((id) => !alreadyCovered.has(id));
  const agg: OpenGoodsAgg = { candidates: candidates.length, checked: 0, failed: 0 };
  const refreshedIds: string[] = [];

  for (const id of candidates.slice(0, OPEN_GOODS_REFRESH_MAX)) {
    try {
      // No force: the detail hash compares against what Printavo returns
      // right now, so unchanged orders cost one read and no writes.
      const outcome = await refreshOrderDetail(id, "invoices", detailAgg, logger, { syncRunId });
      agg.checked += 1;
      if (outcome !== "missing_order") refreshedIds.push(id);
    } catch (err) {
      agg.failed += 1;
      logger.warn({ err, orderId: id }, "Open-goods refresh failed for order");
    }
  }
  if (agg.candidates > 0) logger.info(agg, "Open-goods refresh finished");
  return { agg, refreshedIds };
}
