import { Router, type IRouter, type Request, type Response } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { logger } from "../lib/logger";
import {
  createSandboxService, readSandboxConfig, QuickBooksSandboxError, QB_BINDING_COOKIE, QB_CALLBACK_PATH,
  STATE_TTL_MS, type SandboxService,
} from "../lib/quickbooks/sandbox";
import { createPgSandboxStore } from "../lib/quickbooks/sandboxStore";

/**
 * Development-only, admin-only QuickBooks SANDBOX routes. Mounted only outside
 * published deployments (see routes/index.ts). Every route is admin-guarded,
 * including the Intuit callback, which must arrive in the same signed-in browser.
 */
export function createQuickBooksSandboxRouter(makeService: () => SandboxService = () =>
  createSandboxService({ config: readSandboxConfig(), store: createPgSandboxStore(), fetch })): IRouter {
  const router: IRouter = Router();
  const base = "/auth/quickbooks-sandbox";
  const settingsUrl = (result: string) => `/settings?group=connections&section=quickbooks-sandbox&quickbooks=${result}`;
  const fail = (res: Response, error: unknown) => {
    if (error instanceof QuickBooksSandboxError) {
      const status = error.code === "disabled" ? 409 : error.code === "not_connected" || error.code === "reauthorization_required" ? 409 : 502;
      res.status(status).json({ error: error.message, code: error.code });
      return;
    }
    // Never log the error object: provider/client errors could carry request details.
    logger.error({ kind: error instanceof Error ? error.name : typeof error }, "QuickBooks sandbox request failed");
    res.status(500).json({ error: "QuickBooks sandbox request failed" });
  };
  const staffId = (req: Request) => String(req.staff!.id);

  router.get(`${base}/status`, requireAdmin, async (_req, res) => {
    try { res.json(await makeService().status()); } catch (e) { fail(res, e); }
  });

  // POST (not a GET link) so a cross-site page cannot start an authorization.
  router.post(`${base}/connect`, requireAdmin, async (req, res) => {
    try {
      const { authorizeUrl, binding } = await makeService().startAuthorization(staffId(req));
      res.cookie(QB_BINDING_COOKIE, binding, { httpOnly: true, secure: true, sameSite: "lax",
        path: QB_CALLBACK_PATH, maxAge: STATE_TTL_MS });
      res.json({ authorizeUrl });
    } catch (e) { fail(res, e); }
  });

  router.get(`${base}/callback`, requireAdmin, async (req, res) => {
    res.clearCookie(QB_BINDING_COOKIE, { path: QB_CALLBACK_PATH, httpOnly: true, secure: true, sameSite: "lax" });
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const q = (k: string) => typeof req.query[k] === "string" ? req.query[k] as string : undefined;
    const binding = readCookie(req.headers.cookie, QB_BINDING_COOKIE);
    try {
      await makeService().completeAuthorization({ state: q("state"), code: q("code"), realmId: q("realmId"),
        error: q("error"), staffId: staffId(req), binding });
      logger.info("QuickBooks sandbox connected (development)");
      res.redirect(303, settingsUrl("connected"));
    } catch (e) {
      const code = e instanceof QuickBooksSandboxError ? e.code : "failed";
      logger.warn({ code }, "QuickBooks sandbox authorization not completed");
      res.redirect(303, settingsUrl(code));
    }
  });

  router.post(`${base}/verify`, requireAdmin, async (_req, res) => {
    try { res.json(await makeService().verifyCompany()); } catch (e) { fail(res, e); }
  });

  router.post(`${base}/disconnect`, requireAdmin, async (_req, res) => {
    try { res.json(await makeService().disconnect()); } catch (e) { fail(res, e); }
  });
  return router;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}
