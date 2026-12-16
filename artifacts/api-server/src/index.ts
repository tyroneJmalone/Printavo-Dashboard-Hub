import app from "./app";
import { initializePrintavoConnection } from "./lib/printavoConnection";
import { startAutoPrintAlerts } from "./lib/printQueue/autoPrint/alerts";
import { startPrintscopeWorker } from "./lib/printscope/worker";
import { startSepscopeAutomation } from "./lib/printscope/automationScheduler";
import { logger } from "./lib/logger";
import { startScheduler } from "./lib/sync/scheduler";
import { startFileMirror } from "./lib/sync/fileMirror";
import { startAutoPrintScheduler } from "./lib/printQueue/autoPrint/scheduler";
import { startCatalogScheduler } from "./lib/catalog/scheduler";
import { startEmailActivityScheduler } from "./lib/emailActivity/scheduler";
import { bootstrapStaffAdmin } from "./lib/auth/bootstrap";
import { seedCustomerCategories } from "./lib/customers/seedCategories";
import { ensureInsightsRole } from "./lib/insights/guard";
import { isMintbucksConfigured } from "@workspace/mintbucks-db";
import { startPoller as startMintbucksPoller } from "./mintbucks/lib/poller";
import { startTaskSyncPoller } from "./printavoTasks/poller";
import { startColorEvidenceWorker } from "./lib/catalog/evidenceWorker";
import { startKnowledgeDriveScheduler } from "./lib/knowledgeDriveScheduler";
import { refreshDueShipments } from "./lib/purchasing/carrierTracking";
import { launchBackgroundWorkers } from "./lib/backgroundWorkers";
import { startQuoteQueueMonitor } from "./lib/quoteIntake/quoteQueue";
import { createPgDirectDeps } from "./lib/quoteIntake/pgDirect";
import { startBulkRecovery } from "./routes/chipplyBulkFetch";
import { startCloseEmailImportScheduler } from "./lib/chipply/closeEmailAutoImport";
import { startWeeklyCycleScheduler } from "./lib/finance/chipplyChecks/weeklyCycleRuntime";
import { startChipplyAutoFetchScheduler } from "./lib/finance/reportBrowser/chipplyAutoFetchRuntime";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

initializePrintavoConnection().then(() => app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  bootstrapStaffAdmin(logger).catch((err) =>
    logger.error({ err }, "staff admin bootstrap failed"),
  );
  seedCustomerCategories(logger).catch((err) =>
    logger.error({ err }, "customer category seed failed"),
  );
  ensureInsightsRole(logger).catch((err) =>
    logger.error({ err }, "insights role setup failed"),
  );
  // Every background worker goes through launchBackgroundWorkers so the
  // development-only isolation flag can hold them all off (production ignores it).
  // Voice Quote Queue monitor: its own explicit switch (QUOTE_QUEUE_MONITOR=on,
  // development only, at most ONE environment). Tyler asked for it to run in
  // the development Hub, so it is not held by dev worker isolation.
  try {
    startQuoteQueueMonitor(createPgDirectDeps(), logger);
  } catch (err) {
    logger.error({ err }, "Voice Quote Queue monitor failed to start");
  }
  launchBackgroundWorkers([
    { name: "printavo-sync-scheduler", start: () => startScheduler(logger) },
    { name: "printscope-worker", start: () => { startPrintscopeWorker().catch(() => logger.warn("PrintScope processing unavailable; other modules unaffected")); } },
    { name: "sepscope-automation", start: () => startSepscopeAutomation() },
    { name: "printavo-file-mirror", start: () => startFileMirror(logger) },
    { name: "autoprint-scheduler", start: () => startAutoPrintScheduler(logger) },
    { name: "autoprint-alerts-and-summaries", start: () => startAutoPrintAlerts(logger) },
    { name: "catalog-refresh-and-tagging", start: () => startCatalogScheduler(logger) },
    { name: "color-swatch-evidence", start: () => startColorEvidenceWorker(logger) },
    // Email activity tracker — dormant until GOOGLE_SERVICE_ACCOUNT_JSON is set.
    { name: "email-and-missive-sync", start: () => startEmailActivityScheduler(logger) },
    // Chipply close emails → Sales → Chipply Stores (published Hub only, every 30 min).
    { name: "chipply-close-email-import", start: () => startCloseEmailImportScheduler(logger) },
    // Chipply checks weekly cycle: published Hub only, Wednesdays 8 AM Eastern.
    { name: "chipply-checks-weekly-cycle", start: () => startWeeklyCycleScheduler(logger) },
    // Chipply report downloads: published Hub only, Wednesdays 7 AM Eastern, only when an admin turned it on.
    { name: "chipply-report-auto-download", start: () => startChipplyAutoFetchScheduler(logger) },
    { name: "chipply-bulk-recovery", start: startBulkRecovery },
    { name: "knowledge-drive-sync", start: () => startKnowledgeDriveScheduler(logger) },
    { name: "shipment-tracking-refresh", start: () => {
      if (process.env.NODE_ENV !== "production") return;
      // Bounded tick; opt-in and per-package cache/backoff are checked again inside.
      setInterval(() => {
        refreshDueShipments().catch((err) => logger.error({ err }, "shipment refresh failed"));
      }, 60 * 60 * 1000).unref();
    } },
    // Mint Bucks poller: dormant unless MINTBUCKS_POLLER_ENABLED=true (phased
    // ownership handoff — the standalone app keeps polling until Tyler flips it).
    { name: "mintbucks-poller", start: () => {
      if (!isMintbucksConfigured()) return;
      startMintbucksPoller().catch((err) =>
        logger.error({ err }, "Mint Bucks poller failed to start"),
      );
    } },
    // Printavo ⇄ moMINTum task-sync poller: dormant unless
    // PRINTAVO_TASK_SYNC_ENABLED=true — and that flag must be true in at most
    // ONE environment (dev vs deployment duplicate-twin hazard, see replit.md).
    { name: "printavo-momintum-task-sync", start: () => startTaskSyncPoller(logger) },
  ], logger);
})).catch(() => {
  logger.error("Could not initialize Printavo connection settings");
  process.exit(1);
});
