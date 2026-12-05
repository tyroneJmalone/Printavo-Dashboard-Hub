import { Router, type IRouter, type Request, type Response } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { logger } from "../lib/logger";
import {
  createProductionService, readProductionConfig, QuickBooksProductionError, QB_PROD_BINDING_COOKIE, QB_PROD_CALLBACK_PATH,
  QB_PROD_SETTINGS_PATH, QB_PROD_STORE_PREFIX, PROD_STATE_TTL_MS, TID_HISTORY_LIMIT, type IntuitFailure, type ProductionConnection, type ProductionService,
} from "../lib/quickbooks/production";
import { createPgConnectionStore, createPgIntuitTidLog } from "../lib/quickbooks/sandboxStore";
import { readCookie } from "./quickbooksSandbox";

/**
 * QuickBooks PRODUCTION routes — reviewable development implementation, OFF everywhere.
 * Currently mounted only in the development workspace (routes/index.ts), where the
 * service always reports disabled. Every route is admin-only, including the callback.
 * When disabled, connect/verify refuse and the callback consumes nothing.
 */
export function createQuickBooksProductionRouter(makeService: () => ProductionService = () =>
  createProductionService({ config: readProductionConfig(), store: createPgConnectionStore<ProductionConnection>(QB_PROD_STORE_PREFIX), fetch,
    tidLog: createPgIntuitTidLog<IntuitFailure>(`${QB_PROD_STORE_PREFIX}_intuit_tids`, TID_HISTORY_LIMIT) })): IRouter {
  const router: IRouter = Router();
  const base = "/auth/quickbooks";
  const settingsUrl = (result: string) => `${QB_PROD_SETTINGS_PATH}&quickbooks_production=${encodeURIComponent(result)}`;
  const fail = (res: Response, error: unknown) => {
    if (error instanceof QuickBooksProductionError) {
      const status = ["disabled", "not_connected", "reauthorization_required"].includes(error.code) ? 409 : error.code === "request_not_allowed" ? 403 : 502;
      res.status(status).json({ error: error.message, code: error.code });
      return;
    }
    logger.error({ kind: error instanceof Error ? error.name : typeof error }, "QuickBooks production request failed");
    res.status(500).json({ error: "QuickBooks production request failed" });
  };
  const staffId = (req: Request) => String(req.staff!.id);
  const noStore = (res: Response) => { res.set("Cache-Control", "no-store"); res.set("Referrer-Policy", "no-referrer"); };

  router.get(`${base}/status`, requireAdmin, async (_req, res) => {
    noStore(res);
    try { res.json(await makeService().status()); } catch (e) { fail(res, e); }
  });

  router.post(`${base}/connect`, requireAdmin, async (req, res) => {
    noStore(res);
    try {
      const { authorizeUrl, binding } = await makeService().startAuthorization(staffId(req));
      res.cookie(QB_PROD_BINDING_COOKIE, binding, { httpOnly: true, secure: true, sameSite: "lax", path: QB_PROD_CALLBACK_PATH, maxAge: PROD_STATE_TTL_MS });
      res.json({ authorizeUrl });
    } catch (e) { fail(res, e); }
  });

  router.get(`${base}/callback`, requireAdmin, async (req, res) => {
    res.clearCookie(QB_PROD_BINDING_COOKIE, { path: QB_PROD_CALLBACK_PATH, httpOnly: true, secure: true, sameSite: "lax" });
    noStore(res);
    const q = (k: string) => typeof req.query[k] === "string" ? req.query[k] as string : undefined;
    try {
      await makeService().completeAuthorization({ state: q("state"), code: q("code"), realmId: q("realmId"), error: q("error"),
        staffId: staffId(req), binding: readCookie(req.headers.cookie, QB_PROD_BINDING_COOKIE) });
      logger.info("QuickBooks production connected");
      res.redirect(303, settingsUrl("connected"));
    } catch (e) {
      const code = e instanceof QuickBooksProductionError ? e.code : "failed";
      logger.warn({ code }, "QuickBooks production authorization not completed");
      res.redirect(303, settingsUrl(code));
    }
  });

  router.post(`${base}/verify`, requireAdmin, async (_req, res) => {
    noStore(res);
    try { res.json(await makeService().verifyIdentity()); } catch (e) { fail(res, e); }
  });

  router.post(`${base}/disconnect`, requireAdmin, async (_req, res) => {
    noStore(res);
    try { res.json(await makeService().disconnect()); } catch (e) { fail(res, e); }
  });
  return router;
}
