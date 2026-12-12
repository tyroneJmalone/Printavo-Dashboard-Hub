/**
 * Database integration coverage for the PrintNode downstream monitor.
 * Runs the real monitor SQL against an isolated throwaway schema, with
 * PrintNode GET responses mocked. No printing, no Printavo, no real pq_* rows.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import pg from "pg";
import { pool, isolatedSchema } from "@workspace/db";
import { monitorPrintNode } from "../src/lib/printQueue/autoPrint/printNodeMonitor.ts";

const log = { warn() {}, error() {}, info() {} } as never;
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
const LOCK_SQL = `SELECT count(*)::int AS n FROM pg_locks
  WHERE locktype='advisory' AND granted
    AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('autoprint:printnode-monitor',0)`;

type StateFor = (id: string) => string;
let fetches: string[][] = [];
let stateFor: StateFor = () => "done";
let failNextFetch = false;
let fetchGate: Promise<void> | null = null;

function installFetchMock() {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    assert.equal(init?.method, "GET", "monitor must only issue GET requests");
    const match = /^https:\/\/api\.printnode\.com\/printjobs\/([0-9,]+)\/states$/.exec(String(url));
    assert.ok(match, `unexpected PrintNode URL ${url}`);
    const ids = match[1].split(",");
    fetches.push(ids);
    if (fetchGate) await fetchGate;
    if (failNextFetch) { failNextFetch = false; return new Response("unavailable", { status: 503 }); }
    const body = ids.map(id => [
      { printJobId: Number(id), state: "new", createTimestamp: new Date(Date.now() - 60_000).toISOString(), message: null },
      { printJobId: Number(id), state: stateFor(id), createTimestamp: new Date().toISOString(), message: "fixture detail" },
    ]);
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(text, params)).rows as T[];
}

async function addRun(dryRun = false): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO pq_print_runs (trigger,dry_run,status,summary,started_at)
     VALUES ('scheduled',$1,'success','{}'::jsonb,now()) RETURNING id`, [dryRun]);
  return row.id;
}

/** Ages are in minutes before now(); printedMinutesAgo null leaves printed_at empty. */
async function addJob(runId: string, nodeId: string | null, createdMinutesAgo: number,
  printedMinutesAgo: number | null, metadata: unknown = null): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO pq_print_jobs (run_id,printavo_order_id,visual_id,doc_type,status,printnode_job_id,
       snapshot_metadata,created_at,printed_at)
     VALUES ($1,'fixture-order','22251','workorder','printed',$2,$3::jsonb,
       now() - make_interval(mins => $4::int),
       CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(mins => $5::int) END)
     RETURNING id`, [runId, nodeId, metadata === null ? null : JSON.stringify(metadata), createdMinutesAgo, printedMinutesAgo]);
  return row.id;
}

async function monitorState(jobId: string) {
  const [row] = await q<{ m: Record<string, unknown> | null; status: string }>(
    `SELECT snapshot_metadata->'printNodeMonitor' AS m, status FROM pq_print_jobs WHERE id=$1`, [jobId]);
  return row;
}

async function setCheckedSecondsAgo(jobId: string, seconds: number) {
  await q(`UPDATE pq_print_jobs SET snapshot_metadata = jsonb_set(snapshot_metadata,'{printNodeMonitor,checkedAt}',
    to_jsonb(to_char((now() - make_interval(secs => $2::int)) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    WHERE id=$1`, [jobId, seconds]);
}

const alertKeys = async () => (await q<{ event_key: string }>(`SELECT event_key FROM pq_admin_alerts ORDER BY event_key`)).map(r => r.event_key);
const lockHolders = async () => (await admin.query(LOCK_SQL)).rows[0].n as number;

function startWorker(): { child: ChildProcess; fetched: Promise<string> } {
  const child = spawn(process.execPath, [process.env.PRINTNODE_MONITOR_WORKER!], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const fetched = new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", chunk => {
      out += chunk;
      const line = /FETCH (\S+)/.exec(out);
      if (line) resolve(line[1]);
      if (out.includes("DONE")) reject(new Error("worker finished without fetching"));
    });
    child.stderr!.on("data", chunk => process.stderr.write(chunk));
    child.on("exit", code => reject(new Error(`worker exited early (${code})`)));
    setTimeout(() => reject(new Error("worker did not reach PrintNode GET")), 20_000).unref();
  });
  return { child, fetched };
}

async function waitFor(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for ${what}`);
}

before(async () => {
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${isolatedSchema}`);
  for (const table of ["pq_print_runs", "pq_print_jobs", "pq_admin_alerts"]) {
    await admin.query(`CREATE TABLE ${isolatedSchema}.${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  // Fail fast if the real lock is already held (e.g. a misconfigured live monitor in this database).
  assert.equal(await lockHolders(), 0, "monitor advisory lock is held by another session");
  process.env.REPLIT_DEPLOYMENT = "1";
  process.env.PRINTNODE_API_KEY = "test-only-never-real";
  installFetchMock();
});

beforeEach(async () => {
  await q(`TRUNCATE pq_admin_alerts, pq_print_jobs, pq_print_runs`);
  fetches = []; stateFor = () => "done"; failNextFetch = false; fetchGate = null;
});

after(async () => {
  await admin.query(`DROP SCHEMA IF EXISTS ${isolatedSchema} CASCADE`).catch(() => {});
  await admin.end();
  await pool.end();
});

test("fixture tables are isolated and keep the real unique event-key index", async () => {
  const [path] = await q<{ s: string }>(`SELECT current_schema() AS s`);
  assert.equal(path.s, isolatedSchema);
  const idx = await q(`SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename='pq_admin_alerts'
    AND indexdef ILIKE '%UNIQUE%(event_key)%'`, [isolatedSchema]);
  assert.equal(idx.length, 1);
  await q(`INSERT INTO pq_admin_alerts (event_key,kind,payload) VALUES ('dup','manual_review','{}')`);
  await assert.rejects(q(`INSERT INTO pq_admin_alerts (event_key,kind,payload) VALUES ('dup','manual_review','{}')`),
    (err: { code?: string }) => err.code === "23505");
});

test("a second worker process is excluded by the advisory lock and a killed worker leaves nothing behind", async () => {
  const run = await addRun();
  const job = await addJob(run, "101", 5, 5);
  stateFor = () => "error";
  const worker = startWorker();
  try {
    assert.equal(await worker.fetched, "https://api.printnode.com/printjobs/101/states");
    assert.equal(await lockHolders(), 1);

    // Simultaneous in-process worker: lock is busy, so it skips without any PrintNode GET.
    await monitorPrintNode(log);
    assert.equal(fetches.length, 0);
    assert.equal((await monitorState(job)).m, null);

    // Abrupt restart: the in-flight worker dies mid-transaction.
    worker.child.kill("SIGKILL");
    await waitFor(async () => (await lockHolders()) === 0, "advisory lock release after worker death");
  } finally { worker.child.kill("SIGKILL"); }

  assert.equal((await monitorState(job)).m, null, "no partial observation from the killed worker");
  assert.deepEqual(await alertKeys(), []);

  // Restarted worker picks the job up immediately (the dead check was never recorded).
  await monitorPrintNode(log);
  assert.deepEqual(fetches, [["101"]]);
  const after = await monitorState(job);
  assert.equal(after.m?.state, "error");
  assert.equal(after.m?.terminal, true);
  assert.equal(after.status, "printed", "accepted job status must not change");
  assert.deepEqual(await alertKeys(), [`printnode:${job}:failure`]);
  assert.equal(await lockHolders(), 0);
});

test("two simultaneous in-process monitor calls perform one check and one alert", async () => {
  const run = await addRun();
  const job = await addJob(run, "202", 5, 5);
  stateFor = () => "expired";
  let release!: () => void;
  fetchGate = new Promise(r => { release = r; });
  const first = monitorPrintNode(log);
  await waitFor(async () => fetches.length === 1, "first worker GET");
  await monitorPrintNode(log); // second worker finds the lock held and returns
  release();
  await first;
  assert.equal(fetches.length, 1);
  assert.deepEqual(await alertKeys(), [`printnode:${job}:failure`]);
});

test("observations and alerts commit atomically and recover after a failed write", async () => {
  const run = await addRun();
  const okJob = await addJob(run, "301", 10, 10);
  const badJob = await addJob(run, "302", 5, 5);
  stateFor = id => (id === "302" ? "error" : "done");
  await admin.query(`CREATE FUNCTION ${isolatedSchema}.fail_alert() RETURNS trigger LANGUAGE plpgsql AS
    $$BEGIN RAISE EXCEPTION 'simulated crash during alert write'; END$$`);
  await admin.query(`CREATE TRIGGER fail_alert BEFORE INSERT ON ${isolatedSchema}.pq_admin_alerts
    FOR EACH ROW EXECUTE FUNCTION ${isolatedSchema}.fail_alert()`);
  try {
    await assert.rejects(monitorPrintNode(log),
      (err: { cause?: { message?: string } }) => /simulated crash/.test(err.cause?.message ?? ""));
  } finally {
    await admin.query(`DROP TRIGGER fail_alert ON ${isolatedSchema}.pq_admin_alerts`);
    await admin.query(`DROP FUNCTION ${isolatedSchema}.fail_alert()`);
  }
  assert.equal((await monitorState(okJob)).m, null, "earlier observation in the batch rolled back");
  assert.equal((await monitorState(badJob)).m, null);
  assert.deepEqual(await alertKeys(), []);
  assert.equal(await lockHolders(), 0);

  await monitorPrintNode(log);
  assert.equal(fetches.length, 2);
  assert.equal((await monitorState(okJob)).m?.state, "done");
  assert.equal((await monitorState(badJob)).m?.state, "error");
  assert.deepEqual(await alertKeys(), [`printnode:${badJob}:failure`]);
});

test("event keys deduplicate repeats, stay distinct per cause, and never collide with pre-submission alerts", async () => {
  const run = await addRun();
  const job = await addJob(run, "401", 180, 180); // accepted 3h ago
  await q(`INSERT INTO pq_admin_alerts (event_key,kind,job_id,run_id,payload)
    VALUES ($1,'retry_failed',$2,$3,'{}')`, [`autoprint:retry:${job}:failed`, job, run]);
  stateFor = () => "new";
  await monitorPrintNode(log);
  await setCheckedSecondsAgo(job, 180);
  await monitorPrintNode(log);
  const stalled = `printnode:${job}:stalled`;
  assert.deepEqual(await alertKeys(), [`autoprint:retry:${job}:failed`, stalled].sort());
  const [{ n }] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM pq_admin_alerts WHERE event_key=$1`, [stalled]);
  assert.equal(n, 1);

  // Three consecutive outages raise a separate monitoring alert, still deduplicated.
  for (let i = 0; i < 4; i++) {
    failNextFetch = true;
    await setCheckedSecondsAgo(job, 180);
    await monitorPrintNode(log);
  }
  const m = (await monitorState(job)).m;
  assert.equal(m?.state, "unavailable");
  assert.equal(m?.failures, 4);
  assert.deepEqual(await alertKeys(), [`autoprint:retry:${job}:failed`, `printnode:${job}:monitor-unavailable`, stalled].sort());
  assert.equal((await monitorState(job)).status, "printed");
});

test("checks are paced at two minutes per job", async () => {
  const run = await addRun();
  const job = await addJob(run, "501", 5, 5);
  stateFor = () => "new";
  await monitorPrintNode(log);
  await monitorPrintNode(log);
  assert.equal(fetches.length, 1, "immediate re-run must not re-check");
  await setCheckedSecondsAgo(job, 100);
  await monitorPrintNode(log);
  assert.equal(fetches.length, 1, "100 seconds is inside the two-minute window");
  await setCheckedSecondsAgo(job, 130);
  await monitorPrintNode(log);
  assert.equal(fetches.length, 2, "130 seconds is outside the two-minute window");
  stateFor = () => "done";
  await setCheckedSecondsAgo(job, 130);
  await monitorPrintNode(log);
  await setCheckedSecondsAgo(job, 600);
  await monitorPrintNode(log);
  assert.equal(fetches.length, 3, "terminal jobs are never re-checked");
});

test("batches are capped at 20 jobs and the least recently checked go first", async () => {
  const run = await addRun();
  const ids: { job: string; node: string }[] = [];
  for (let i = 0; i < 25; i++) {
    const node = String(600 + i);
    ids.push({ job: await addJob(run, node, 30 - i, 30 - i), node });
  }
  stateFor = () => "new";
  await monitorPrintNode(log);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].length, 20);
  assert.deepEqual(fetches[0], ids.slice(0, 20).map(x => x.node), "never-checked jobs go oldest-created first");
  await monitorPrintNode(log);
  assert.deepEqual(fetches[1], ids.slice(20).map(x => x.node));
  await monitorPrintNode(log);
  assert.equal(fetches.length, 2, "everything is paced now");

  // Stagger check ages: the 20 stalest checks are picked, regardless of creation order.
  for (const [i, { job }] of ids.entries()) await setCheckedSecondsAgo(job, 200 + i * 10);
  await monitorPrintNode(log);
  assert.deepEqual([...fetches[2]].sort(), ids.slice(5).map(x => x.node).sort());
});

test("the 14-day window uses acceptance time, so a recently accepted old job is still monitored", async () => {
  const run = await addRun();
  const dryRun = await addRun(true);
  const day = 24 * 60;
  const recoveredOld = await addJob(run, "701", 30 * day, 10); // created 30d ago, accepted 10 min ago
  const unprintedRecent = await addJob(run, "702", 13 * day, null);
  const acceptedLongAgo = await addJob(run, "703", 20 * day, 15 * day);
  const createdLongAgo = await addJob(run, "704", 15 * day, null);
  const dry = await addJob(dryRun, "705", 5, 5);
  const notNumeric = await addJob(run, "dry-run-123", 5, 5);
  const missing = await addJob(run, null, 5, 5);
  const before = await q(`SELECT id,status,printed_at,created_at,printnode_job_id FROM pq_print_jobs ORDER BY id`);
  stateFor = () => "new";
  await monitorPrintNode(log);
  assert.deepEqual([...fetches[0]].sort(), ["701", "702"]);
  // The stall threshold also uses acceptance time: 10 minutes is not delayed even though creation was 30 days ago.
  assert.equal((await monitorState(recoveredOld)).m?.state, "new");
  assert.deepEqual(await alertKeys(), [`printnode:${unprintedRecent}:stalled`]);
  for (const id of [acceptedLongAgo, createdLongAgo, dry, notNumeric, missing]) {
    assert.equal((await monitorState(id)).m, null);
  }
  assert.deepEqual(await q(`SELECT id,status,printed_at,created_at,printnode_job_id FROM pq_print_jobs ORDER BY id`), before);
});

test("outside a deployment the monitor touches nothing", async () => {
  const run = await addRun();
  const job = await addJob(run, "801", 5, 5);
  process.env.REPLIT_DEPLOYMENT = "0";
  try { await monitorPrintNode(log); } finally { process.env.REPLIT_DEPLOYMENT = "1"; }
  assert.equal(fetches.length, 0);
  assert.equal((await monitorState(job)).m, null);
});
