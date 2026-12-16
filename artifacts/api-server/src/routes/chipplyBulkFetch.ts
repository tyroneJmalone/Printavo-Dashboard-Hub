import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import {
  GetChipplyBulkFetchResponse,
  QueueChipplyFetchBody,
  QueueChipplyFetchResponse,
} from "@workspace/api-zod";
import { requireCheckPermission } from "../lib/finance/chipplyChecks/permissions";
import { ChecksError } from "../lib/finance/chipplyChecks/service";
import { defaultChecksService } from "./financeChipplyChecks";
import { chipplyAutoFetch } from "../lib/finance/reportBrowser/chipplyAutoFetchRuntime";
import { ReportBrowserError } from "../lib/finance/reportBrowser/browserbase";
import { closeEmailImportConfigured } from "../lib/chipply/closeEmailAutoImport";
import { fetchCloseEmailForStore } from "../lib/chipply/storeCloseEmailFetch";
import {
  newJob,
  processQueue,
  result,
  retry,
  sources,
  type Job,
  type Store,
} from "../lib/chipply/bulkFetch";
import { logger } from "../lib/logger";

const live = process.env.REPLIT_DEPLOYMENT === "1";
const key = `chipply_bulk_fetch_${live ? "production" : "development"}`;
const path = "/finance/chipply-checks/bulk-fetch";
// A file upload satisfies missing-only mode but is not a browser fetch. Keep
// the two concepts distinct so a manual upload never invents a fetch time.
async function stores(ids: string[] | null = null) {
  const { rows } = await pool.query<Store>(
    `SELECT s.id,s.store_name AS name,coalesce(s.event_id,'') AS "salesId",
  s.event_id ~ '^[0-9]{5,7}$' AND NOT EXISTS(SELECT FROM chipply_stores t WHERE t.event_id=s.event_id AND NOT t.archived AND t.id<>s.id) AS "uniqueId",
  EXISTS(SELECT FROM chipply_store_pending_updates p WHERE p.store_id=s.id AND p.status='pending') AS pending,
  EXISTS(SELECT FROM chipply_data_current c JOIN chipply_data_snapshots d ON d.id=c.snapshot_id WHERE c.store_id=s.id AND d.payload->>'salesOrder'=s.event_id)
   AND (SELECT a.parsed->>'salesOrder' FROM chipply_account_summaries a WHERE a.store_id=s.id ORDER BY a.created_at DESC,a.id DESC LIMIT 1)=s.event_id AS pair,
  greatest((e.value->>'at')::timestamptz,(SELECT max(i.processed_at) FROM chipply_close_email_imports i WHERE i.sales_id=s.event_id AND i.outcome IN ('created','updated_from_newer_email','already_in_hub','manual_fetch'))) AS email,
  greatest((r.value->>'at')::timestamptz,(SELECT max((x->>'finishedAt')::timestamptz) FROM app_settings a,jsonb_array_elements(a.value->'runs') x WHERE a.key='chipply_report_autofetch' AND x->>'storeId'=s.id::text AND x->>'salesId'=s.event_id AND x->>'state'='imported')) AS reports
 FROM chipply_stores s LEFT JOIN app_settings e ON e.key='chipply_email_success:'||s.id||':'||s.event_id
 LEFT JOIN app_settings r ON r.key='chipply_report_success:'||s.id||':'||s.event_id
 WHERE NOT s.archived AND ($1::uuid[] IS NULL OR s.id=ANY($1::uuid[])) ORDER BY s.store_name,s.id`,
    [ids],
  );
  return rows.map((s) => ({
    ...s,
    email: s.email ? new Date(s.email).toISOString() : null,
    reports: s.reports ? new Date(s.reports).toISOString() : null,
  }));
}
async function load() {
  return (
    await pool.query<{ value: Job }>(
      "SELECT value FROM app_settings WHERE key=$1",
      [key],
    )
  ).rows[0]?.value;
}
// Writers (including retries) share a session lock. GET remains available while
// a report is downloading. A dead process releases the lock automatically.
async function exclusive<T>(
  fn: (save: (j: Job) => Promise<void>) => Promise<T>,
) {
  const client = await pool.connect();
  let discard = false;
  try {
    if (
      !(
        await client.query(
          "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok",
          [key],
        )
      ).rows[0].ok
    )
      return null;
    try {
      return await fn(async (j) => {
        await client.query(
          `INSERT INTO app_settings(key,value) VALUES ($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`,
          [key, JSON.stringify(j)],
        );
      });
    } finally {
      await client
        .query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key])
        .catch(() => {
          discard = true;
        });
    }
  } finally {
    client.release(discard);
  }
}
let working = false;
async function drain() {
  if (working) return;
  working = true;
  try {
    if (!(await load())?.active) return;
    await exclusive(async (save) => {
      const job = await load();
      if (!job?.active) return;
      const history = async () =>
        (await defaultChecksService()).historyBatch(job.by, job.refresh);
      let shared: ReturnType<typeof history> | undefined;
      await processQueue(job, {
        save,
        current: async (id) => (await stores([id]))[0],
        async email(row) {
          if (!closeEmailImportConfigured())
            return result("paused", "Connect Missive first");
          const r = await fetchCloseEmailForStore(row.id, job.by, row.salesId);
          if (r.outcome === "not_found")
            return result("failed", "No usable email found in search range");
          return result(
            "done",
            r.differing.length
              ? "Fetched — review differences"
              : r.filled.length
                ? "Filled missing details"
                : "Up to date",
          );
        },
        async reports(row) {
          try {
            const run = await chipplyAutoFetch(process.env, logger).runQueued(
              row.id,
              job.by,
              row.salesId,
            );
            if (run.state === "imported")
              return result("done", "Both reports imported");
            if (run.message.startsWith("Another Chipply download"))
              return result("queued", "Waiting for downloader");
            if (
              /sign in to Chipply again|browser time|usage limit/i.test(
                run.message,
              )
            )
              return result(
                "paused",
                "Check Chipply sign-in and included browser time",
              );
            return result(
              "failed",
              run.imported.dataExport
                ? "Only Data Export imported. Review report history."
                : "See store report history for details",
            );
          } catch (e) {
            if (!(e instanceof ReportBrowserError)) throw e;
            if (e.code === "busy")
              return result("queued", "Waiting for downloader");
            if (
              [
                "browser_time_low",
                "disabled",
                "signin_required",
                "not_configured",
              ].includes(e.code)
            )
              return result("paused", e.message);
            return result("failed", "Check store and browser availability");
          }
        },
        async payees(row) {
          if (!live)
            return result(
              "blocked",
              "Real store lookup requires the published Hub",
            );
          try {
            return await (
              await (shared ??= history())
            )(row.id, row.salesId);
          } catch (error) {
            if (
              error instanceof ChecksError &&
              ["not_found", "uncertain"].includes(error.code)
            )
              return result(
                "blocked",
                error.code === "not_found"
                  ? "Not in the current closed-store check list"
                  : "Reconcile previous check first",
              );
            return result(
              "failed",
              "Could not search QuickBooks. Check connection and retry.",
            );
          }
        },
      });
    });
  } catch {
    logger.error("Chipply queue interrupted; will recover from saved progress");
  } finally {
    working = false;
  }
}
export function startBulkRecovery() {
  if (live) {
    void drain();
    setInterval(() => void drain(), 30000).unref();
  }
}
const router: IRouter = Router();
router.get(path, requireCheckPermission("approval"), async (_req, res) => {
  const [job, times] = await Promise.all([load(), stores()]);
  if (job?.active) void drain();
  res
    .set("Cache-Control", "no-store")
    .json(GetChipplyBulkFetchResponse.parse({ live, job, times }));
});
router.post(path, requireCheckPermission("approval"), async (req, res) => {
  const body = QueueChipplyFetchBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Select 1–500 stores." });
    return;
  }
  const input = body.data,
    by = String(req.staff?.email ?? req.staff?.id);
  const saved = await exclusive(async (save) => {
    const current = await load();
    if (current?.active) return null;
    if (input.retryId) {
      if (current?.id !== input.retryId || !retry(current, by)) return null;
      await save(current);
      return current;
    }
    if (
      !input.storeIds?.length ||
      !sources.some((k) => input[k]) ||
      (input.payees && !live)
    )
      return null;
    const selected = await stores(input.storeIds);
    if (selected.length !== input.storeIds.length) return null;
    const job = newJob(input, selected, by);
    await save(job);
    return job;
  });
  if (!saved) {
    res.status(409).json({
      error: "Queue busy or selection changed. Refresh before trying again.",
    });
    return;
  }
  res.status(202).json(QueueChipplyFetchResponse.parse(saved));
  void drain();
});
export default router;
