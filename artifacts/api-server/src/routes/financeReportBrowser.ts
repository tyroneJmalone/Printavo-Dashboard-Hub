import { Router, type IRouter, type Request } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { logger } from "../lib/logger";
import { createBrowserbaseClient, openGlobalWebSocket, ReportBrowserError, SMOKE_TIMEOUT_SECONDS, type SmokeResult } from "../lib/finance/reportBrowser/browserbase";
import { CHIPPLY_ALLOWED_DOMAINS, createChipplySignIn, SAFEGUARDS, SIGNIN_SESSION_SECONDS, TAKEOVER_LINK_TTL_SECONDS } from "../lib/finance/reportBrowser/chipplySignIn";
import { pgSignInStore, readLastSmoke, saveLastSmoke, withSmokeLock } from "../lib/finance/reportBrowser/store";

/**
 * Finance → Chipply Checks → report browser (Browserbase pilot).
 * DEVELOPMENT ONLY (mounted only outside published deployments), admin only,
 * isolated from QuickBooks. Responses never include the API key, connect URL
 * or signing key. The Chipply takeover link is returned only in the start /
 * reissue response to the admin who started the sign-in, and never logged.
 */
export const SMOKE_COOLDOWN_MS = 10 * 60_000;

type SignIn = ReturnType<typeof createChipplySignIn>;
export interface ReportBrowserDeps {
  env: Record<string, string | undefined>;
  runSmoke: () => Promise<SmokeResult>;
  readLast: () => Promise<SmokeResult | null>;
  saveLast: (r: SmokeResult) => Promise<void>;
  lock: <T>(fn: () => Promise<T>) => Promise<T | null>;
  signIn: Pick<SignIn, "start" | "reissue" | "disconnect" | "status">;
  now?: () => Date;
}

export function defaultReportBrowserDeps(env: Record<string, string | undefined> = process.env): ReportBrowserDeps {
  const isDeployment = env.REPLIT_DEPLOYMENT === "1";
  return {
    env,
    runSmoke: () => createBrowserbaseClient({ apiKey: env.BROWSERBASE_API_KEY, fetch, openSocket: openGlobalWebSocket, isDeployment }).smokeTest(),
    readLast: readLastSmoke, saveLast: saveLastSmoke, lock: withSmokeLock,
    signIn: createChipplySignIn({
      apiKey: env.BROWSERBASE_API_KEY, fetch, openSocket: openGlobalWebSocket, store: pgSignInStore, isDeployment,
      onEvent: (kind) => logger.info({ kind: `chipply_signin_${kind}` }, "Chipply sign-in event"),
    }),
  };
}

const adminId = (req: Request) => String(req.staff?.email ?? req.staff?.id ?? "unknown");

export function createFinanceReportBrowserRouter(deps: ReportBrowserDeps = defaultReportBrowserDeps()): IRouter {
  const router: IRouter = Router();
  const base = "/finance/report-browser";
  const now = deps.now ?? (() => new Date());
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); res.set("Referrer-Policy", "no-referrer"); next(); });

  const fail = (res: any, e: unknown, kind: string) => {
    // Never log the error object: it could carry request details.
    const code = e instanceof ReportBrowserError ? e.code : "unexpected";
    logger.error({ kind, code }, "Report browser request failed");
    if (e instanceof ReportBrowserError) { res.status(e.status).json({ error: e.message, code }); return; }
    res.status(500).json({ error: "Request failed" });
  };

  router.get(base, requireAdmin, async (req, res) => {
    try {
      const last = await deps.readLast();
      const nextAllowedAt = last ? new Date(new Date(last.at).getTime() + SMOKE_COOLDOWN_MS).toISOString() : null;
      res.json({
        provider: "browserbase", environment: "development",
        keyConfigured: Boolean(deps.env.BROWSERBASE_API_KEY),
        projectId: "inferred from the key",
        settings: { recording: "off", sessionLogs: "off", captchaSolving: "off", stealth: "off", proxies: "off", keepAlive: "off", smokeTimeoutSeconds: SMOKE_TIMEOUT_SECONDS },
        lastSmoke: last, nextSmokeAllowedAt: nextAllowedAt,
        chipplySignIn: {
          consent: { given: true, by: "Tyler", on: "2026-12-04" },
          allowedDomains: [...CHIPPLY_ALLOWED_DOMAINS],
          sessionMinutes: SIGNIN_SESSION_SECONDS / 60, takeoverLinkMinutes: TAKEOVER_LINK_TTL_SECONDS / 60,
          safeguards: SAFEGUARDS,
          ...(await deps.signIn.status(adminId(req))),
        },
      });
    } catch (e) { fail(res, e, "report_browser_status"); }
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
    } catch (e) { fail(res, e, "report_browser_smoke"); }
  });

  router.post(`${base}/chipply-signin/start`, requireAdmin, async (req, res) => {
    try { res.json(await deps.signIn.start(adminId(req))); }
    catch (e) { fail(res, e, "chipply_signin_start"); }
  });

  router.post(`${base}/chipply-signin/link`, requireAdmin, async (req, res) => {
    try { res.json({ takeover: await deps.signIn.reissue(adminId(req)) }); }
    catch (e) { fail(res, e, "chipply_signin_link"); }
  });

  router.post(`${base}/chipply-signin/disconnect`, requireAdmin, async (req, res) => {
    try { res.json({ status: await deps.signIn.disconnect(adminId(req)) }); }
    catch (e) { fail(res, e, "chipply_signin_disconnect"); }
  });
  return router;
}
