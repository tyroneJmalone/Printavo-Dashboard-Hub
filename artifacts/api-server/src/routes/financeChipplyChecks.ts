import { Router, type IRouter, type Request, type Response } from "express";
import { requireAdmin } from "../middlewares/requireStaff";
import { logger } from "../lib/logger";
import { createSandboxService, readSandboxConfig, QuickBooksSandboxError } from "../lib/quickbooks/sandbox";
import { createPgSandboxStore } from "../lib/quickbooks/sandboxStore";
import { createSyntheticSource } from "../lib/finance/chipplyChecks/fixture";
import { createPgChecksStore } from "../lib/finance/chipplyChecks/store";
import { createQuickBooksSandboxProvider } from "../lib/finance/chipplyChecks/quickbooksProvider";
import { hubStoresById, listChipplyCloseEmails, type CloseEmailIntake } from "../lib/finance/chipplyChecks/missiveIntake";
import type { StaffUser } from "@workspace/db";
import { ChecksError, createChecksService, type ChecksService, type ProviderAccess } from "../lib/finance/chipplyChecks/service";

/**
 * Finance → Chipply Checks — DEVELOPMENT ONLY, admin only.
 * Mounted only outside published deployments (routes/index.ts). Sandbox writes
 * additionally require CHIPPLY_CHECKS_SANDBOX_WRITES=true and a connected
 * QuickBooks sandbox company. There is no live mode.
 */
export async function defaultChecksService(env: Record<string, string | undefined> = process.env): Promise<ChecksService> {
  const sandboxService = createSandboxService({ config: readSandboxConfig(env), store: createPgSandboxStore(), fetch });
  const status = await sandboxService.status();
  const usable = status.enabled && status.connected && !status.reauthorizationRequired;
  const writesEnabled = env.REPLIT_DEPLOYMENT !== "1" && env.CHIPPLY_CHECKS_SANDBOX_WRITES === "true";
  const access: ProviderAccess = {
    writesEnabled,
    writesDisabledReason: writesEnabled ? null : "CHIPPLY_CHECKS_SANDBOX_WRITES is not true",
    sandbox: { enabled: status.enabled, connected: status.connected, reauthorizationRequired: status.reauthorizationRequired, disabledReasons: status.disabledReasons },
    async provider() { return usable ? createQuickBooksSandboxProvider(sandboxService) : null; },
  };
  return createChecksService({ source: createSyntheticSource(env), store: createPgChecksStore(), access, hubStores: hubStoresById });
}

export function createFinanceChipplyChecksRouter(
  makeService: () => Promise<ChecksService> = () => defaultChecksService(),
  closeEmails: (staff: StaffUser) => Promise<CloseEmailIntake[]> = listChipplyCloseEmails,
): IRouter {
  const router: IRouter = Router();
  const base = "/finance/chipply-checks";
  const by = (req: Request) => String(req.staff?.email ?? req.staff?.id ?? "unknown");
  const fail = (res: Response, error: unknown) => {
    if (error instanceof ChecksError) { res.status(error.status).json({ error: error.message, code: error.code, holds: error.holds }); return; }
    if (error instanceof QuickBooksSandboxError) {
      res.status(error.code === "read_failed" ? 502 : 409).json({ error: error.message, code: error.code }); return;
    }
    // Never log the error object: provider errors may carry request details.
    logger.error({ kind: error instanceof Error ? error.name : typeof error }, "Chipply checks request failed");
    res.status(500).json({ error: "Chipply checks request failed" });
  };
  const hashOf = (req: Request) => {
    const h = (req.body as { draftHash?: unknown } | undefined)?.draftHash;
    if (typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h)) throw new ChecksError(400, "draft_hash_required", "Approval must include the reviewed draft hash");
    return h;
  };
  const storeId = (req: Request) => {
    const id = String(req.params.storeId ?? "");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ChecksError(400, "bad_store", "Invalid store id");
    return id;
  };
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get(base, requireAdmin, async (_req, res) => {
    try { res.json(await (await makeService()).overview()); } catch (e) { fail(res, e); }
  });
  // Read-only Missive intake (existing mirror, authorized mailboxes only). Registered
  // before "/:storeId" so it is never treated as a store id.
  router.get(`${base}/intake/missive`, requireAdmin, async (req, res) => {
    try {
      const items = await closeEmails(req.staff!);
      res.json({
        channel: "missive", readOnly: true, items,
        note: "Close emails are intake and source links only. The fundraising figure in a close email is not a finalized payout.",
      });
    } catch (e) { fail(res, e); }
  });
  router.get(`${base}/:storeId`, requireAdmin, async (req, res) => {
    try { res.json(await (await makeService()).getReview(storeId(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/:storeId/stage`, requireAdmin, async (req, res) => {
    try { res.json(await (await makeService()).stage(storeId(req), by(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/:storeId/approve`, requireAdmin, async (req, res) => {
    try { res.json(await (await makeService()).approve(storeId(req), hashOf(req), by(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/:storeId/vendor`, requireAdmin, async (req, res) => {
    try { res.json(await (await makeService()).createVendor(storeId(req), hashOf(req), by(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/:storeId/check`, requireAdmin, async (req, res) => {
    try { res.json(await (await makeService()).createCheck(storeId(req), hashOf(req), by(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/:storeId/reconcile`, requireAdmin, async (req, res) => {
    try { res.json(await (await makeService()).reconcile(storeId(req), by(req))); } catch (e) { fail(res, e); }
  });
  return router;
}
