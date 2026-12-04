import { Router, type IRouter, type Request, type Response } from "express";
import { logger } from "../lib/logger";
import { createSandboxService, readSandboxConfig, QuickBooksSandboxError } from "../lib/quickbooks/sandbox";
import { createPgSandboxStore } from "../lib/quickbooks/sandboxStore";
import { createSyntheticSource } from "../lib/finance/chipplyChecks/fixture";
import { createPgChecksStore } from "../lib/finance/chipplyChecks/store";
import { createQuickBooksSandboxProvider } from "../lib/finance/chipplyChecks/quickbooksProvider";
import { hubStoresById, listChipplyCloseEmails, type CloseEmailIntake } from "../lib/finance/chipplyChecks/missiveIntake";
import type { StaffUser } from "@workspace/db";
import { CHECK_ACTION_PERMISSION, CHECK_BATCH_PERMISSION, requireCheckPermission, type CheckAction } from "../lib/finance/chipplyChecks/permissions";
import { ChecksError, createChecksService, type ChecksService, type ProviderAccess } from "../lib/finance/chipplyChecks/service";

/**
 * Finance → Chipply Checks — DEVELOPMENT ONLY. Review/edit/notes need the
 * check-review permission; approval and sandbox writes need the separate
 * approval permission (both admin-only today — see permissions.ts).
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
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  const review = requireCheckPermission("review");
  router.get(base, review, async (_req, res) => {
    try { res.json(await (await makeService()).overview()); } catch (e) { fail(res, e); }
  });
  // Read-only Missive intake (existing mirror, authorized mailboxes only). Registered
  // before "/:storeId" so it is never treated as a store id.
  router.get(`${base}/intake/missive`, review, async (req, res) => {
    try {
      const items = await closeEmails(req.staff!);
      res.json({
        channel: "missive", readOnly: true, items,
        note: "Close emails are intake and source links only. The fundraising figure in a close email is not a finalized payout.",
      });
    } catch (e) { fail(res, e); }
  });
  // Batches (registered before "/:storeId"). Summary mail uses the development
  // preview mailer only: the message is stored on the batch, nothing is sent.
  router.get(`${base}/batches`, requireCheckPermission(CHECK_BATCH_PERMISSION.view), async (_req, res) => {
    try { res.json({ batches: await (await makeService()).listBatches() }); } catch (e) { fail(res, e); }
  });
  router.get(`${base}/batches/:batchId`, requireCheckPermission(CHECK_BATCH_PERMISSION.view), async (req, res) => {
    try { res.json(await (await makeService()).getBatch(String(req.params.batchId ?? ""))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/batches`, requireCheckPermission(CHECK_BATCH_PERMISSION.submit), async (req, res) => {
    try { res.json(await (await makeService()).submitBatch(body(req), by(req))); } catch (e) { fail(res, e); }
  });
  router.get(`${base}/:storeId`, review, async (req, res) => {
    try { res.json(await (await makeService()).getReview(storeId(req))); } catch (e) { fail(res, e); }
  });
  const actions: Record<CheckAction, (svc: ChecksService, req: Request) => Promise<unknown>> = {
    stage: (svc, req) => svc.stage(storeId(req), by(req)),
    edit: (svc, req) => svc.editDraft(storeId(req), body(req), by(req)),
    notes: (svc, req) => svc.addNote(storeId(req), body(req), by(req)),
    approve: (svc, req) => svc.approve(storeId(req), hashOf(req), by(req)),
    vendor: (svc, req) => svc.createVendor(storeId(req), hashOf(req), by(req)),
    check: (svc, req) => svc.createCheck(storeId(req), hashOf(req), by(req)),
    reconcile: (svc, req) => svc.reconcile(storeId(req), by(req)),
  };
  for (const action of Object.keys(CHECK_ACTION_PERMISSION) as CheckAction[]) {
    router.post(`${base}/:storeId/${action}`, requireCheckPermission(CHECK_ACTION_PERMISSION[action]), async (req, res) => {
      try { res.json(await actions[action](await makeService(), req)); } catch (e) { fail(res, e); }
    });
  }
  return router;
}
