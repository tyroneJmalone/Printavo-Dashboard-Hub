import { Router, type IRouter, type Request, type Response } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { logger } from "../lib/logger";
import { ReportBrowserError } from "../lib/finance/reportBrowser/browserbase";
import { chipplyAutoFetch } from "../lib/finance/reportBrowser/chipplyAutoFetchRuntime";

/**
 * Automatic Chipply report downloads (admin only, development and published Hub).
 * Off until an admin turns it on. The takeover link is only ever returned to the
 * admin who opened the sign-in, and never logged.
 */
type Svc = ReturnType<typeof chipplyAutoFetch>;
const adminId = (req: Request) => String(req.staff?.email ?? req.staff?.id ?? "unknown");
const body = (req: Request) => (req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {});

export function createChipplyReportFetchRouter(svc: () => Svc = () => chipplyAutoFetch(process.env, logger)): IRouter {
  const router: IRouter = Router();
  const base = "/finance/chipply-report-fetch";
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); res.set("Referrer-Policy", "no-referrer"); next(); });
  const fail = (res: Response, e: unknown, kind: string) => {
    const code = e instanceof ReportBrowserError ? e.code : "unexpected";
    logger.error({ kind, code }, "Chipply auto-download request failed");
    if (e instanceof ReportBrowserError) { res.status(e.status).json({ error: e.message, code }); return; }
    res.status(500).json({ error: "Request failed" });
  };

  router.get(base, requireAdmin, async (req, res) => {
    try { res.json(await svc().status(adminId(req))); } catch (e) { fail(res, e, "status"); }
  });
  router.post(`${base}/enable`, requireAdmin, async (req, res) => {
    try { res.json(await svc().setEnabled(adminId(req), body(req).enabled === true)); } catch (e) { fail(res, e, "enable"); }
  });
  router.post(`${base}/signin/start`, requireAdmin, async (req, res) => {
    try { res.json(await svc().startSignIn(adminId(req))); } catch (e) { fail(res, e, "signin_start"); }
  });
  router.post(`${base}/signin/link`, requireAdmin, async (req, res) => {
    try { res.json({ takeover: await svc().reissueLink(adminId(req)) }); } catch (e) { fail(res, e, "signin_link"); }
  });
  router.post(`${base}/signin/cancel`, requireAdmin, async (req, res) => {
    try { res.json(await svc().cancelSignIn(adminId(req), body(req).expiresAt)); } catch (e) { fail(res, e, "signin_cancel"); }
  });
  router.post(`${base}/signin/finish`, requireAdmin, async (req, res) => {
    try { res.json(await svc().finishSignIn(adminId(req))); } catch (e) { fail(res, e, "signin_finish"); }
  });
  router.post(`${base}/disconnect`, requireAdmin, async (req, res) => {
    try { res.json(await svc().disconnect(adminId(req))); } catch (e) { fail(res, e, "disconnect"); }
  });
  router.get(`${base}/stores/:storeId`, requireAdmin, async (req, res) => {
    try {
      const st = await svc().status(adminId(req));
      res.json({ ready: st.enabled && st.signIn.saved, enabled: st.enabled, signedIn: st.signIn.saved, busy: !!st.running && st.running.storeId !== String(req.params.storeId), runs: await svc().storeRuns(String(req.params.storeId)) });
    } catch (e) { fail(res, e, "store_runs"); }
  });
  // Starts the download in the background (it takes a few minutes); the page polls the GET above.
  router.post(`${base}/stores/:storeId/run`, requireAdmin, async (req, res) => {
    try {
      const storeId = String(req.params.storeId), by = adminId(req);
      if (body(req).restage === true) {
        const salesId = body(req).salesId;
        if (process.env.REPLIT_DEPLOYMENT !== "1" || typeof salesId !== "string" || !/^\d{5,7}$/.test(salesId)) {
          res.status(400).json({error:"Refresh requires a published Hub store with a Sales ID."}); return;
        }
        const run = await svc().startStore(storeId, by, {salesId, stage: async id => {
          const {defaultChecksService} = await import("./financeChipplyChecks");
          const checks = await defaultChecksService();
          return (await checks.stage(storeId, by, id)).holds.length;
        }});
        res.status(202).json({run}); return;
      }
      res.status(202).json({ run: await svc().startStore(storeId, by) });
    } catch (e) { fail(res, e, "store_run"); }
  });
  return router;
}
