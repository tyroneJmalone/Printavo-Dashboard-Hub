import { Router, type IRouter } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { logger } from "../lib/logger";
import { createBrowserbaseClient, openGlobalWebSocket, ReportBrowserError, SMOKE_TIMEOUT_SECONDS, type SmokeResult } from "../lib/finance/reportBrowser/browserbase";
import { chipplySignInPlan } from "../lib/finance/reportBrowser/chipplySignInPlan";
import { readLastSmoke, saveLastSmoke, withSmokeLock } from "../lib/finance/reportBrowser/store";

/**
 * Finance → Chipply Checks → report browser (Browserbase pilot).
 * DEVELOPMENT ONLY (mounted only outside published deployments), admin only,
 * isolated from QuickBooks. Responses never include the API key, connect URL,
 * signing key or live-view links.
 */
export const SMOKE_COOLDOWN_MS = 10 * 60_000;

export interface ReportBrowserDeps {
  env: Record<string, string | undefined>;
  runSmoke: () => Promise<SmokeResult>;
  readLast: () => Promise<SmokeResult | null>;
  saveLast: (r: SmokeResult) => Promise<void>;
  lock: <T>(fn: () => Promise<T>) => Promise<T | null>;
  now?: () => Date;
}

export function defaultReportBrowserDeps(env: Record<string, string | undefined> = process.env): ReportBrowserDeps {
  return {
    env,
    runSmoke: () => createBrowserbaseClient({ apiKey: env.BROWSERBASE_API_KEY, fetch, openSocket: openGlobalWebSocket, isDeployment: env.REPLIT_DEPLOYMENT === "1" }).smokeTest(),
    readLast: readLastSmoke, saveLast: saveLastSmoke, lock: withSmokeLock,
  };
}

export function createFinanceReportBrowserRouter(deps: ReportBrowserDeps = defaultReportBrowserDeps()): IRouter {
  const router: IRouter = Router();
  const base = "/finance/report-browser";
  const now = deps.now ?? (() => new Date());
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get(base, requireAdmin, async (_req, res) => {
    try {
      const last = await deps.readLast();
      const nextAllowedAt = last ? new Date(new Date(last.at).getTime() + SMOKE_COOLDOWN_MS).toISOString() : null;
      res.json({
        provider: "browserbase", environment: "development",
        keyConfigured: Boolean(deps.env.BROWSERBASE_API_KEY),
        projectId: "inferred from the key",
        settings: { recording: "off", sessionLogs: "off", captchaSolving: "off", stealth: "off", proxies: "off", keepAlive: "off", smokeTimeoutSeconds: SMOKE_TIMEOUT_SECONDS },
        lastSmoke: last, nextSmokeAllowedAt: nextAllowedAt,
        chipplySignIn: chipplySignInPlan(deps.env),
      });
    } catch {
      logger.error({ kind: "report_browser_status" }, "Report browser status failed");
      res.status(500).json({ error: "Could not load report browser status" });
    }
  });

  router.post(`${base}/smoke-test`, requireAdmin, async (_req, res) => {
    try {
      const last = await deps.readLast();
      if (last && now().getTime() - new Date(last.at).getTime() < SMOKE_COOLDOWN_MS) {
        res.status(429).json({ error: "A connection test ran recently. Wait 10 minutes between tests to stay well inside the free plan." });
        return;
      }
      const result = await deps.lock(async () => { const r = await deps.runSmoke(); await deps.saveLast(r); return r; });
      if (!result) { res.status(409).json({ error: "A connection test is already running" }); return; }
      res.json(result);
    } catch (e) {
      // Never log the error object: it could carry request details.
      logger.error({ kind: e instanceof ReportBrowserError ? e.code : "unexpected" }, "Report browser smoke test failed");
      res.status(500).json({ error: "Connection test failed" });
    }
  });
  return router;
}
