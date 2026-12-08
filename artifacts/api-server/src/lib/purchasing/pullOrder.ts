import type { Logger } from "pino";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { ordersByVisualIdQuery, type OrdersByVisualId, type PvOrderNode } from "@workspace/printavo";
import { getPrintavoClient } from "../printavoGateway";
import { upsertOrder } from "../sync/upserts";
import { refreshOrderDetail, newDetailAgg } from "../sync/detail";

/**
 * Purchasing "Pull an invoice or quote": find one order by its Printavo
 * number, sync it and its line items into the Hub right now (reads only,
 * never a Printavo write), and report every line with its goods status.
 * Lines marked need_ordering then appear in the PO queue as usual.
 */
export interface PulledLine {
  id: string;
  itemNumber: string | null;
  color: string | null;
  description: string | null;
  items: number;
  productStatus: string | null;
}

export interface PullOrderResult {
  orderId: string;
  visualId: string;
  orderType: "invoice" | "quote";
  nickname: string | null;
  customerCompany: string | null;
  statusName: string | null;
  detailOutcome: string;
  lines: PulledLine[];
  needOrderingLines: number;
}

export class PullOrderError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const inFlight = new Set<string>();

export async function pullOrderIntoQueue(rawNumber: string, logger: Logger): Promise<PullOrderResult> {
  const visualId = rawNumber.trim().replace(/^#/, "");
  if (!/^\d{1,9}$/.test(visualId)) throw new PullOrderError(400, "Enter an invoice or quote number, like 23416");
  if (inFlight.has(visualId)) throw new PullOrderError(409, `#${visualId} is already being pulled`);
  inFlight.add(visualId);
  try {
    const data = await getPrintavoClient().query<OrdersByVisualId>(ordersByVisualIdQuery(visualId));
    const matches: { node: PvOrderNode; type: "invoice" | "quote" }[] = [
      ...data.invoices.nodes.filter((n) => String(n.visualId) === visualId).map((node) => ({ node, type: "invoice" as const })),
      ...data.quotes.nodes.filter((n) => String(n.visualId) === visualId).map((node) => ({ node, type: "quote" as const })),
    ];
    if (matches.length === 0) throw new PullOrderError(404, `Printavo has no invoice or quote #${visualId}`);
    // A converted quote keeps its number; the invoice is the live record.
    const { node, type } = matches.find((m) => m.type === "invoice") ?? matches[0];

    await upsertOrder(node, type, { emitEvents: true, syncRunId: null });
    // force: the user is asking for the current Printavo copy regardless of hashes.
    const detailOutcome = await refreshOrderDetail(node.id, type === "invoice" ? "invoices" : "quotes", newDetailAgg(), logger, { force: true });

    const lines = ((await db.execute(sql`
      SELECT li.printavo_id AS id, li.item_number, li.color, li.description, li.items, li.product_status
      FROM pv_line_items li
      WHERE li.order_id = ${node.id}
      ORDER BY li.group_id, li.printavo_id
    `)) as unknown as { rows: { id: string; item_number: string | null; color: string | null; description: string | null; items: number | null; product_status: string | null }[] }).rows
      .map((r): PulledLine => ({
        id: r.id, itemNumber: r.item_number, color: r.color, description: r.description,
        items: Number(r.items ?? 0), productStatus: r.product_status || null,
      }));

    logger.info({ visualId, orderId: node.id, type, detailOutcome, lines: lines.length }, "Purchasing pulled order from Printavo");
    return {
      orderId: node.id,
      visualId,
      orderType: type,
      nickname: node.nickname ?? null,
      customerCompany: node.contact?.customer?.companyName ?? null,
      statusName: node.status?.name ?? null,
      detailOutcome,
      lines,
      needOrderingLines: lines.filter((l) => l.productStatus === "need_ordering").length,
    };
  } finally {
    inFlight.delete(visualId);
  }
}
