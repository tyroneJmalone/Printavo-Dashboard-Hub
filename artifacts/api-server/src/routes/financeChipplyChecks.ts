import { register } from "../lib/finance/chipplyChecks/register";
import {GetFundraisingRegisterResponse, LinkFundraisingCheckBody} from "@workspace/api-zod";
import { Router, type IRouter, type Request, type Response } from "express";
import { logger } from "../lib/logger";
import { createSandboxService, readSandboxConfig, QuickBooksSandboxError } from "../lib/quickbooks/sandbox";
import { createPgConnectionStore, createPgIntuitTidLog, createPgSandboxStore } from "../lib/quickbooks/sandboxStore";
import {
  createProductionService, readProductionConfig, QuickBooksProductionError, QB_PROD_STORE_PREFIX, TID_HISTORY_LIMIT,
  type IntuitFailure, type ProductionConnection, type ProductionService,
} from "../lib/quickbooks/production";
import { createQuickBooksProductionProvider } from "../lib/finance/chipplyChecks/productionProvider";
import { createHubChipplySource, CHECK_NOTES_FORMAT } from "../lib/finance/chipplyChecks/hubSource";
import {
  createPgSettingsStore, isBankAccount, isExpenseAccount, productionBatchesEnabled, productionCeiling, productionWritesSwitch,
  PRODUCTION_STORE_PREFIX, type LiveAccount, type SettingsStore,
} from "../lib/finance/chipplyChecks/productionSettings";
import { createSyntheticSource } from "../lib/finance/chipplyChecks/fixture";
import { createPgChecksStore } from "../lib/finance/chipplyChecks/store";
import { createQuickBooksSandboxProvider } from "../lib/finance/chipplyChecks/quickbooksProvider";
import { hubStoresById, listChipplyCloseEmails, type CloseEmailIntake } from "../lib/finance/chipplyChecks/missiveIntake";
import type { StaffUser } from "@workspace/db";
import { CHECK_ACTION_PERMISSION, CHECK_BATCH_PERMISSION, requireCheckPermission, type CheckAction } from "../lib/finance/chipplyChecks/permissions";
import { ChecksError, createChecksService, type ChecksService, type ProviderAccess } from "../lib/finance/chipplyChecks/service";

/**
 * Finance → Chipply Checks. Review/edit/notes need the check-review permission;
 * approval and QuickBooks writes need the separate approval permission (both
 * admin-only today — see permissions.ts).
 *
 *  - Development workspace: synthetic fixture + QuickBooks SANDBOX only (writes need
 *    CHIPPLY_CHECKS_SANDBOX_WRITES=true). The production provider is never built here.
 *  - Published Hub (REPLIT_DEPLOYMENT=1): real Hub Chipply stores + the connected live
 *    company. Writes need the admin switch in Settings → QuickBooks (off by default), accounts
 *    chosen in settings, a per-check ceiling, and a second confirmation per write.
 */
export async function defaultChecksService(env: Record<string, string | undefined> = process.env): Promise<ChecksService> {
  if (env.REPLIT_DEPLOYMENT === "1") return productionChecksService(env);
  return sandboxChecksService(env);
}

export const defaultProductionService = (env: Record<string, string | undefined> = process.env): ProductionService =>
  createProductionService({ config: readProductionConfig(env), store: createPgConnectionStore<ProductionConnection>(QB_PROD_STORE_PREFIX), fetch,
    tidLog: createPgIntuitTidLog<IntuitFailure>(`${QB_PROD_STORE_PREFIX}_intuit_tids`, TID_HISTORY_LIMIT) });

/** Published Hub only. Exported for tests (with fakes). */
export async function productionChecksService(env: Record<string, string | undefined>, deps: {
  qb?: ProductionService; settings?: SettingsStore; store?: ReturnType<typeof createPgChecksStore>; rows?: Parameters<typeof createHubChipplySource>[0]["rows"];
  hubStores?: typeof hubStoresById;
} = {}): Promise<ChecksService> {
  if (env.REPLIT_DEPLOYMENT !== "1") throw new ChecksError(409, "live_unavailable", "Live QuickBooks is available only in the published Hub");
  const qb = deps.qb ?? defaultProductionService(env);
  const settingsStore = deps.settings ?? createPgSettingsStore();
  const store = deps.store ?? createPgChecksStore(PRODUCTION_STORE_PREFIX);
  const [status, settings, stored] = await Promise.all([qb.status(), settingsStore.read(), settingsStore.readWritesSwitch?.() ?? null]);
  const usable = status.enabled && status.connected && !status.reauthorizationRequired;
  const sw = productionWritesSwitch(env, stored);
  const access: ProviderAccess = {
    writesEnabled: sw.enabled,
    writesDisabledReason: sw.reason ?? (settings ? null : "Choose the bank and expense accounts in Chipply Checks settings first"),
    sandbox: { enabled: status.enabled, connected: status.connected, reauthorizationRequired: status.reauthorizationRequired, disabledReasons: status.disabledReasons },
    async provider() { return usable ? createQuickBooksProductionProvider(qb, { writesEnabled: sw.enabled }) : null; },
  };
  if (!settings) access.writesEnabled = false;
  return createChecksService({
    environment: "production",
    source: createHubChipplySource({
      accounts: () => ({ bankAccountName: settings?.bankAccountName ?? "", expenseAccountName: settings?.expenseAccountName ?? "" }),
      reviews: () => store.listReviews(),
      rows: deps.rows,
    }),
    store, access, hubStores: deps.hubStores ?? hubStoresById,
    policy: {
      amountCeiling: productionCeiling(env),
      batchesEnabled: productionBatchesEnabled(env),
      requireWriteConfirmation: true,
      pinnedAccounts: () => settings ? { bankAccountId: settings.bankAccountId, expenseAccountId: settings.expenseAccountId } : null,
    },
  });
}

async function sandboxChecksService(env: Record<string, string | undefined>): Promise<ChecksService> {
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

export interface ChecksSettingsApi {
  environment: "sandbox" | "production";
  read(): Promise<unknown>;
  save(input: Record<string, unknown>, by: string): Promise<unknown>;
  readWritesSwitch(): Promise<unknown>;
  setWritesSwitch(enabled: boolean, by: string): Promise<unknown>;
}

/** Account settings: production reads the live list; the development workspace has nothing to choose. */
export function productionSettingsApi(env: Record<string, string | undefined> = process.env,
  deps: { qb?: ProductionService; settings?: SettingsStore; now?: () => Date } = {}): ChecksSettingsApi {
  const isProd = env.REPLIT_DEPLOYMENT === "1";
  const settingsStore = () => deps.settings ?? createPgSettingsStore();
  const live = async (): Promise<LiveAccount[]> => {
    const qb = deps.qb ?? defaultProductionService(env);
    return (await qb.verifyIdentity()).accounts.map(a => ({ id: a.id, name: a.name, type: a.type, classification: a.classification, active: a.active }));
  };
  return {
    environment: isProd ? "production" : "sandbox",
    async read() {
      if (!isProd) return { environment: "sandbox", settings: null, notesFormat: CHECK_NOTES_FORMAT, note: "The development workspace uses the sandbox account names from its environment settings." };
      const [settings, accounts, stored] = await Promise.all([settingsStore().read(), live(), settingsStore().readWritesSwitch?.() ?? null]);
      return {
        environment: "production", settings, notesFormat: CHECK_NOTES_FORMAT,
        amountCeiling: productionCeiling(env), batchesEnabled: productionBatchesEnabled(env), writes: productionWritesSwitch(env, stored),
        bankAccounts: accounts.filter(isBankAccount).map(a => ({ id: a.id, name: a.name })),
        expenseAccounts: accounts.filter(isExpenseAccount).map(a => ({ id: a.id, name: a.name, type: a.type })),
      };
    },
    async save(input, by) {
      if (!isProd) throw new ChecksError(409, "not_in_development", "Account settings apply only to the published Hub");
      const bankId = typeof input.bankAccountId === "string" ? input.bankAccountId : "";
      const expenseId = typeof input.expenseAccountId === "string" ? input.expenseAccountId : "";
      if (!/^\d{1,20}$/.test(bankId) || !/^\d{1,20}$/.test(expenseId)) throw new ChecksError(400, "bad_accounts", "Choose a bank account and an expense account");
      const accounts = await live();
      const bank = accounts.find(a => a.id === bankId && isBankAccount(a));
      const expense = accounts.find(a => a.id === expenseId && isExpenseAccount(a));
      if (!bank || !expense) throw new ChecksError(409, "accounts_not_found", "Those accounts are not active bank/expense accounts in the connected company");
      const dupNames = (name: string) => accounts.filter(a => a.active !== false && a.name.trim() === name.trim()).length > 1;
      if (dupNames(bank.name) || dupNames(expense.name)) throw new ChecksError(409, "account_name_ambiguous", "Another active account has the same name; rename one in QuickBooks first");
      const saved = { bankAccountId: bank.id, bankAccountName: bank.name, expenseAccountId: expense.id, expenseAccountName: expense.name,
        setBy: by, setAt: (deps.now ?? (() => new Date()))().toISOString() };
      await settingsStore().save(saved);
      return { settings: saved };
    },
    async readWritesSwitch() {
      const stored = isProd ? await settingsStore().readWritesSwitch?.() ?? null : null;
      const [settings] = isProd ? [await settingsStore().read()] : [null];
      return { environment: isProd ? "production" : "sandbox", switch: productionWritesSwitch(env, stored), stored,
        accountsChosen: !!settings, amountCeiling: productionCeiling(env), batchesEnabled: productionBatchesEnabled(env) };
    },
    async setWritesSwitch(enabled, by) {
      if (!isProd) throw new ChecksError(409, "not_in_development", "Live check writing can only be switched in the published Hub");
      const store = settingsStore();
      if (!store.saveWritesSwitch) throw new ChecksError(500, "switch_unavailable", "Switch storage unavailable");
      if (enabled && !(await store.read())) throw new ChecksError(409, "accounts_missing", "Choose the bank and expense accounts on the Chipply Checks page first");
      await store.saveWritesSwitch(enabled, by, (deps.now ?? (() => new Date()))().toISOString());
      logger.info({ enabled, by }, "Chipply check writing switch changed");
      return this.readWritesSwitch();
    },
  };
}

export function createFinanceChipplyChecksRouter(
  makeService: () => Promise<ChecksService> = () => defaultChecksService(),
  closeEmails: (staff: StaffUser) => Promise<CloseEmailIntake[]> = listChipplyCloseEmails,
  settingsApi: () => ChecksSettingsApi = () => productionSettingsApi(),
): IRouter {
  const router: IRouter = Router();
  const base = "/finance/chipply-checks";
  const by = (req: Request) => String(req.staff?.email ?? req.staff?.id ?? "unknown");
  const fail = (res: Response, error: unknown) => {
    if (error instanceof ChecksError) { res.status(error.status).json({ error: error.message, code: error.code, holds: error.holds }); return; }
    if (error instanceof QuickBooksSandboxError || error instanceof QuickBooksProductionError) {
      res.status(error.code === "read_failed" ? 502 : error.code === "request_not_allowed" ? 403 : 409).json({ error: error.message, code: error.code }); return;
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
  const confirmationOf = (req: Request) => {
    const c = body(req).confirmationId;
    return typeof c === "string" && /^[a-f0-9]{32}$/.test(c) ? c : null;
  };
  router.use(base, (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  const review = requireCheckPermission("review");
  const handleRegister = (action:"view"|"refresh"|"link") => async (req:Request,res:Response) => {
    try {
      const parsed = LinkFundraisingCheckBody.safeParse(req.body);
      if(action==="link"&&!parsed.success) throw new ChecksError(400,"invalid_link","Select a check and store, and provide a reason.");
      const provider = process.env.REPLIT_DEPLOYMENT === "1" ? createQuickBooksProductionProvider(defaultProductionService(),{writesEnabled:false}) : null;
      res.json(GetFundraisingRegisterResponse.parse(await register(provider,action,by(req),parsed.data)));
    } catch(e) {fail(res,e);}
  };
  router.get(`${base}/register`,review,handleRegister("view"));
  router.post(`${base}/register/refresh`,review,handleRegister("refresh"));
  router.post(`${base}/register/link`,requireCheckPermission("approval"),handleRegister("link"));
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
  // Read-only reconcile of every unconfirmed item in a finished batch. Never re-sends.
  router.post(`${base}/batches/:batchId/reconcile`, requireCheckPermission(CHECK_ACTION_PERMISSION.reconcile), async (req, res) => {
    try { res.json(await (await makeService()).reconcileBatch(String(req.params.batchId ?? ""), by(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/batches`, requireCheckPermission(CHECK_BATCH_PERMISSION.submit), async (req, res) => {
    try { res.json(await (await makeService()).submitBatch(body(req), by(req))); } catch (e) { fail(res, e); }
  });
  // One-click weekly approval: a fresh read-only summary first, then one confirmed
  // execution (approve → new vendor if shown → Print Later check, per store).
  router.post(`${base}/batches/approval`, requireCheckPermission(CHECK_BATCH_PERMISSION.submit), async (req, res) => {
    try { res.json(await (await makeService()).prepareBatchApproval(body(req), by(req))); } catch (e) { fail(res, e); }
  });
  router.post(`${base}/batches/approval/confirm`, requireCheckPermission(CHECK_BATCH_PERMISSION.submit), async (req, res) => {
    try { res.json(await (await makeService()).executeBatchApproval(body(req), by(req))); } catch (e) { fail(res, e); }
  });
  // Account settings (registered before "/:storeId"). Choosing accounts is an approval action.
  router.get(`${base}/settings`, review, async (_req, res) => {
    try { res.json(await settingsApi().read()); } catch (e) { fail(res, e); }
  });
  router.put(`${base}/settings`, requireCheckPermission("approval"), async (req, res) => {
    try { res.json(await settingsApi().save(body(req), by(req))); } catch (e) { fail(res, e); }
  });
  // Admin on/off switch for live check writing (Settings → QuickBooks). Needs approval permission.
  router.get(`${base}/writes-switch`, requireCheckPermission("approval"), async (_req, res) => {
    try { res.json(await settingsApi().readWritesSwitch()); } catch (e) { fail(res, e); }
  });
  router.put(`${base}/writes-switch`, requireCheckPermission("approval"), async (req, res) => {
    const enabled = body(req).enabled;
    if (typeof enabled !== "boolean") { res.status(400).json({ error: "enabled must be true or false" }); return; }
    try { res.json(await settingsApi().setWritesSwitch(enabled, by(req))); } catch (e) { fail(res, e); }
  });
  // Store page: current hold reasons for one Hub store (read-only; never stages or saves).
  router.get(`${base}/hub-stores/:hubStoreId/holds`, review, async (req, res) => {
    const id = String(req.params.hubStoreId ?? "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) { res.status(404).json({ error: "Store not found" }); return; }
    try { res.json({ ...(await (await makeService()).storeHolds(id)), notesFormat: CHECK_NOTES_FORMAT }); } catch (e) { fail(res, e); }
  });
  router.get(`${base}/:storeId`, review, async (req, res) => {
    try { res.json(await (await makeService()).getReview(storeId(req))); } catch (e) { fail(res, e); }
  });
  const actions: Record<CheckAction, (svc: ChecksService, req: Request) => Promise<unknown>> = {
    stage: (svc, req) => svc.stage(storeId(req), by(req)),
    edit: (svc, req) => svc.editDraft(storeId(req), body(req), by(req)),
    notes: (svc, req) => svc.addNote(storeId(req), body(req), by(req)),
    approve: (svc, req) => svc.approve(storeId(req), hashOf(req), by(req)),
    confirm: (svc, req) => svc.confirmWrite(storeId(req), body(req).stage, hashOf(req), by(req)),
    vendor: (svc, req) => svc.createVendor(storeId(req), hashOf(req), by(req), confirmationOf(req)),
    check: (svc, req) => svc.createCheck(storeId(req), hashOf(req), by(req), confirmationOf(req)),
    reconcile: (svc, req) => svc.reconcile(storeId(req), by(req)),
    vendor_choice: (svc, req) => svc.chooseVendor(storeId(req), body(req), by(req)),
    payee_lookup: (svc, req) => svc.lookupPayees(storeId(req), by(req)),
    payee_choice: (svc, req) => svc.choosePayee(storeId(req), body(req), by(req)),
  };
  for (const action of Object.keys(CHECK_ACTION_PERMISSION) as CheckAction[]) {
    router.post(`${base}/:storeId/${action}`, requireCheckPermission(CHECK_ACTION_PERMISSION[action]), async (req, res) => {
      try { res.json(await actions[action](await makeService(), req)); } catch (e) { fail(res, e); }
    });
  }
  return router;
}
