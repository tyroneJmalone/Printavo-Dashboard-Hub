import { Router, type IRouter, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger";
import { requireCheckPermission } from "../lib/finance/chipplyChecks/permissions";
import { CycleError } from "../lib/finance/chipplyChecks/weeklyCycle";
import {
  previewWeeklyCycle, runWeeklyCycleManually, saveWeeklySettings, weeklyOverview,
} from "../lib/finance/chipplyChecks/weeklyCycleRuntime";

/**
 * Finance → Chipply Checks weekly cycle (admin-only). Hub bookkeeping only:
 * nothing here approves anything or talks to QuickBooks.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const by = (req: Request) => String(req.staff?.email ?? req.staff?.id ?? "unknown");

function fail(res: Response, error: unknown) {
  if (error instanceof CycleError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
  logger.error({ kind: error instanceof Error ? error.name : typeof error }, "Chipply weekly cycle request failed");
  res.status(500).json({ error: "Chipply weekly cycle request failed" });
}

export function createChipplyCheckCycleRouter(): IRouter {
  const router: IRouter = Router();
  const base = "/finance/chipply-checks-weekly";
  const review = requireCheckPermission("review");
  const approval = requireCheckPermission("approval");
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get(base, review, async (_req, res) => {
    try { res.json(await weeklyOverview()); } catch (e) { fail(res, e); }
  });
  /** What a run today would do. Saves nothing, sends nothing. */
  router.post(`${base}/preview`, review, async (_req, res) => {
    try { res.json(await previewWeeklyCycle()); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/run`, approval, async (req, res) => {
    try { res.json({ cycle: await runWeeklyCycleManually(by(req)) }); } catch (e) { fail(res, e); }
  });
  router.put(`${base}/settings`, approval, async (req, res) => {
    try { res.json({ settings: await saveWeeklySettings((req.body ?? {}) as Record<string, unknown>, by(req)) }); } catch (e) { fail(res, e); }
  });

  // ── Store page: cycle place, close-email history, pending updates ──
  router.get("/chipply/stores/:id/check-cycle", review, async (req, res) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) { res.status(404).json({ error: "Store not found" }); return; }
    try {
      const [state, emails, updates] = await Promise.all([
        pool.query(`SELECT state, intake_cycle::text, finalized_cycle::text, last_cycle::text, hold_reasons, restarts, history
                      FROM chipply_check_cycle_stores WHERE store_id = $1`, [id]),
        pool.query(`SELECT i.message_id, i.delivered_at, i.outcome, i.detail
                      FROM chipply_close_email_imports i JOIN chipply_stores s ON s.id = $1
                     WHERE (i.store_id = s.id OR (s.event_id IS NOT NULL AND i.sales_id = s.event_id))
                       AND i.outcome IN ('created','updated_from_newer_email','already_in_hub','manual_fetch')
                     ORDER BY i.delivered_at DESC NULLS LAST LIMIT 20`, [id]),
        pool.query(`SELECT id, message_id, delivered_at, figures, status, decided_by, decided_at
                      FROM chipply_store_pending_updates WHERE store_id = $1 ORDER BY delivered_at DESC NULLS LAST LIMIT 20`, [id]),
      ]);
      const s = state.rows[0];
      res.json({
        cycle: s ? {
          state: s.state, intakeCycle: s.intake_cycle, finalizedCycle: s.finalized_cycle, lastCycle: s.last_cycle,
          holdReasons: s.hold_reasons ?? [], restarts: s.restarts, history: s.history ?? [],
        } : null,
        closeEmails: emails.rows.map(r => ({ messageId: r.message_id, deliveredAt: r.delivered_at, outcome: r.outcome, detail: r.detail })),
        reopened: emails.rows.length > 1,
        pendingUpdates: updates.rows.map(r => ({
          id: r.id, messageId: r.message_id, deliveredAt: r.delivered_at, figures: r.figures, status: r.status,
          decidedBy: r.decided_by, decidedAt: r.decided_at,
        })),
      });
    } catch (e) { fail(res, e); }
  });

  /**
   * Accept copies the newer close-email figures onto the store; dismiss keeps the
   * store as it is. Either way the decision is recorded. A store whose Sales Report
   * is imported cannot take close-email figures (re-import the report instead).
   */
  router.post("/chipply/stores/:id/pending-updates/:updateId/:decision", approval, async (req, res) => {
    const id = String(req.params.id), updateId = String(req.params.updateId), decision = String(req.params.decision);
    if (!UUID_RE.test(id) || !UUID_RE.test(updateId) || !["accept", "dismiss"].includes(decision)) {
      res.status(404).json({ error: "Update not found" }); return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const u = await client.query(
        `SELECT u.figures, u.status, s.order_total IS NOT NULL AS has_report
           FROM chipply_store_pending_updates u JOIN chipply_stores s ON s.id = u.store_id
          WHERE u.id = $1 AND u.store_id = $2 FOR UPDATE OF u, s`, [updateId, id]);
      const row = u.rows[0];
      if (!row) throw new CycleError(404, "not_found", "Update not found");
      if (row.status !== "pending") throw new CycleError(409, "already_decided", "This update was already decided.");
      if (decision === "accept") {
        if (row.has_report) throw new CycleError(409, "report_imported",
          "This store's Sales Report is already imported, so close-email figures cannot replace it. Import the newer Sales Report instead, then dismiss this update.");
        const f = row.figures as Record<string, unknown>;
        await client.query(
          `UPDATE chipply_stores SET closed_at = COALESCE($2::date, closed_at), num_orders = $3, num_products = $4,
                  total_dollars = $5, fundraising = $6, updated_at = now() WHERE id = $1`,
          [id, f.closedAt ?? null, f.numOrders ?? null, f.numProducts ?? null, f.totalDollars ?? null, f.fundraising ?? null]);
      }
      await client.query(
        `UPDATE chipply_store_pending_updates SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`,
        [updateId, decision === "accept" ? "accepted" : "dismissed", by(req)]);
      await client.query("COMMIT");
      res.json({ ok: true, status: decision === "accept" ? "accepted" : "dismissed" });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      fail(res, e);
    } finally { client.release(); }
  });
  return router;
}
