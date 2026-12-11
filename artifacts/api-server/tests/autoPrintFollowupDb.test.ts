// Real-PostgreSQL correction tests: preview claims, per-invoice app_settings
// locks, history reload, batch outcomes, concurrent admins (in-process and
// cross-process) and SIGKILL interruption. Synthetic rows in an isolated
// schema only; upstream Printavo/category/status boundaries are in-memory.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pool } from "@workspace/db";
import { seedUpstream, up } from "./autoPrintFollowupDbUpstream";
import { previewFollowup, confirmFollowup, listFollowup, reviewFollowup } from "../src/lib/printQueue/autoPrint/followup";

const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
const PREVIEW = "autoprint.followup.preview:";
const LOCK = "autoprint.followup.invoice:";
const RUN = "00000000-0000-4000-8000-00000000f001";
const ORDERS = ["synthetic-order-a", "synthetic-order-b", "synthetic-order-c"];
const jobId = (i: number) => `00000000-0000-4000-8000-00000000f1${String(i).padStart(2, "0")}`;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params);
const setting = async (key: string) => (await q("SELECT value FROM app_settings WHERE key=$1", [key])).rows[0]?.value;
const lock = (order: string) => setting(LOCK + order);

async function seed(count: number) {
  await q("TRUNCATE app_settings, pq_print_jobs, pq_print_runs, pq_status_jobs, chipply_category_claims");
  await q(`INSERT INTO pq_print_runs(id,trigger,dry_run,status,summary,started_at) VALUES($1,'synthetic',false,'complete','{}',now())`, [RUN]);
  for (let i = 0; i < count; i++) {
    await q(`INSERT INTO pq_print_jobs(id,run_id,printavo_order_id,visual_id,nickname,doc_type,source_status_id,source_status_name,printnode_job_id,status,printed_at)
      VALUES($1,$2,$3,$4,$5,'workorder','source','MERCH - Ordered','synthetic-printnode','printed',now())`,
      [jobId(i), RUN, ORDERS[i], String(900100 + i), `12345${i} Synthetic Shop PRINT: Front`]);
  }
  seedUpstream(ORDERS.slice(0, count));
}
beforeEach(() => seed(1));
after(() => pool.end());

type ChildResult = { ok: boolean; error?: string; states?: string[]; categoryCalls?: number; statusCalls?: number };
function child(spec: Record<string, unknown>, killOn?: string) {
  const proc = spawn(process.execPath, [process.env.FOLLOWUP_CHILD_BUNDLE!], {
    env: { ...process.env, FOLLOWUP_CHILD: JSON.stringify(spec) }, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  return new Promise<{ result?: ChildResult; killed: boolean }>((resolve, reject) => {
    proc.stdout.on("data", d => {
      out += d;
      if (killOn && out.includes(killOn)) proc.kill("SIGKILL"); // Simulated crash/restart mid-write.
    });
    proc.on("error", reject);
    proc.on("exit", (_code, signal) => {
      const line = out.split("\n").find(l => l.startsWith("RESULT "));
      resolve({ result: line ? JSON.parse(line.slice(7)) : undefined, killed: signal === "SIGKILL" });
    });
  });
}

test("isolated tables never advance public sequences", async () => {
  const defaults = await q(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema=current_schema() AND column_default LIKE 'nextval%'`);
  assert.deepEqual(defaults.rows, []);
  assert.match((await q("SELECT current_schema() AS s")).rows[0].s, /^followup_db_test_/);
});

test("select, preview, confirm, then history reload confirms the status and releases the lock", async () => {
  const listed = await listFollowup(RUN);
  assert.deepEqual(listed.invoices.map(i => [i.jobId, i.state]), [[jobId(0), "candidate"]]);
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  assert.equal(p.invoices[0].state, "ready");
  assert.equal((await setting(PREVIEW + p.previewId)).state, "preview");
  assert.equal(await lock(ORDERS[0]), undefined, "preview alone takes no invoice lock");
  assert.equal(up.categoryCalls + up.statusCalls, 0);

  const r = await confirmFollowup(p.previewId, "admin-a@test.invalid", log);
  assert.equal(r.invoices[0].state, "status_queued");
  assert.equal((await lock(ORDERS[0])).previewId, p.previewId, "lock held until status is confirmed");
  await assert.rejects(confirmFollowup(p.previewId, "admin-a@test.invalid", log), /already claimed/);

  const reloaded = await listFollowup(RUN);
  const h = reloaded.history.find(x => x.previewId === p.previewId)!;
  assert.equal(h.state, "complete");
  assert.equal(h.invoices[0].state, "updated");
  assert.equal(await lock(ORDERS[0]), undefined);
  assert.equal((await setting(PREVIEW + p.previewId)).invoices[0].state, "updated", "reconciliation persisted");
  assert.deepEqual([up.categoryCalls, up.statusCalls], [1, 1]);
});

test("concurrent confirmations of one preview: exactly one claim, one write", async () => {
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  up.commitMode[ORDERS[0]] = "slow";
  const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => confirmFollowup(p.previewId, "admin-a@test.invalid", log)));
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  for (const a of attempts) if (a.status === "rejected") assert.match(String(a.reason), /already claimed/);
  assert.deepEqual([up.categoryCalls, up.statusCalls], [1, 1]);
});

test("two admins with separate previews of one invoice: the durable lock lets only one apply", async () => {
  const a = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  const b = await previewFollowup(RUN, [jobId(0)], "admin-b@test.invalid");
  up.commitMode[ORDERS[0]] = "slow";
  const [ra, rb] = await Promise.all([confirmFollowup(a.previewId, "admin-a@test.invalid", log), confirmFollowup(b.previewId, "admin-b@test.invalid", log)]);
  const states = [ra.invoices[0].state, rb.invoices[0].state].sort();
  assert.deepEqual(states, ["blocked", "status_queued"]);
  const loser = ra.invoices[0].state === "blocked" ? ra : rb;
  const winner = loser === ra ? b : a;
  assert.match(loser.invoices[0].message, /Another correction is active/);
  assert.equal((await lock(ORDERS[0])).previewId, winner.previewId);
  assert.deepEqual([up.categoryCalls, up.statusCalls], [1, 1]);
});

test("actor binding, expiry and rule changes reject before any claim or write", async () => {
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  await assert.rejects(confirmFollowup(p.previewId, "admin-b@test.invalid", log), /do not resend/);
  assert.equal((await setting(PREVIEW + p.previewId)).state, "preview", "foreign actor did not consume the preview");
  await q(`UPDATE app_settings SET value=jsonb_set(value,'{expiresAt}',to_jsonb((now()-interval '1 minute')::text)) WHERE key=$1`, [PREVIEW + p.previewId]);
  await assert.rejects(confirmFollowup(p.previewId, "admin-a@test.invalid", log), /expired/);
  const fresh = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  up.config.routingRules[0].statusId = "other-target";
  await assert.rejects(confirmFollowup(fresh.previewId, "admin-a@test.invalid", log), /rules changed/);
  assert.equal((await setting(PREVIEW + fresh.previewId)).state, "preview");
  assert.equal(await lock(ORDERS[0]), undefined);
  assert.equal(up.categoryCalls + up.statusCalls, 0);
});

test("batch partial outcomes keep only uncertain invoices held across history reloads", async () => {
  await seed(3);
  const p = await previewFollowup(RUN, [jobId(0), jobId(1), jobId(2)], "admin-a@test.invalid");
  assert.deepEqual(p.invoices.map(i => i.state), ["ready", "ready", "ready"]);
  up.commitMode[ORDERS[1]] = "unknown";
  up.node[ORDERS[2]].lineItemGroups.nodes[0].lineItems.nodes[0].items = 99; // Changed after preview.
  const r = await confirmFollowup(p.previewId, "admin-a@test.invalid", log);
  assert.deepEqual(r.invoices.map(i => i.state), ["status_queued", "review_required", "blocked"]);
  assert.equal(r.state, "review_required");
  assert.deepEqual(up.statusInputs.map((i: any) => i.orderId), [ORDERS[0]], "status batch excludes held/blocked invoices");
  assert.equal((await lock(ORDERS[1])).previewId, p.previewId);
  assert.equal(await lock(ORDERS[2]), undefined, "pre-write block releases its lock");

  for (let reload = 0; reload < 2; reload++) {
    const h = (await listFollowup(RUN)).history.find(x => x.previewId === p.previewId)!;
    assert.deepEqual(h.invoices.map(i => i.state), ["updated", "review_required", "blocked"]);
    assert.equal(h.state, "review_required");
  }
  assert.equal(await lock(ORDERS[0]), undefined);
  assert.equal((await lock(ORDERS[1])).previewId, p.previewId);
  const again = await previewFollowup(RUN, [jobId(1), jobId(2)], "admin-b@test.invalid");
  assert.equal(again.invoices[0].state, "blocked");
  assert.match(again.invoices[0].message, /Review & Resolve/);
  assert.equal(again.invoices[1].state, "ready");
});

test("errors after an accepted status request stay held and never re-dispatch", async () => {
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  up.statusMode = "throw";
  const r = await confirmFollowup(p.previewId, "admin-a@test.invalid", log);
  assert.equal(r.invoices[0].state, "review_required");
  const saved = await setting(PREVIEW + p.previewId);
  assert.equal(saved.invoices[0].statusDispatchState, "attempted", "intent persisted before submission");
  assert.equal((await lock(ORDERS[0])).previewId, p.previewId);
  await listFollowup(RUN);
  assert.equal((await lock(ORDERS[0])).previewId, p.previewId);
  assert.equal((await previewFollowup(RUN, [jobId(0)], "admin-b@test.invalid")).invoices[0].state, "blocked");
  assert.equal(up.statusCalls, 1);

  await seed(1);
  const q2 = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  await confirmFollowup(q2.previewId, "admin-a@test.invalid", log);
  up.statusJob = { id: "status-job", status: "failed", lines: [{ orderId: ORDERS[0], status: "failed" }] };
  up.live[ORDERS[0]].statusId = "source";
  const h = (await listFollowup(RUN)).history.find(x => x.previewId === q2.previewId)!;
  assert.equal(h.invoices[0].state, "review_required");
  assert.equal((await lock(ORDERS[0])).previewId, q2.previewId, "failed status job keeps the durable hold");
});

test("cross-process admins racing one preview: exactly one process claims it", async () => {
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  const waitUntil = Date.now() + 1500;
  const spec = { orders: [ORDERS[0]], previewId: p.previewId, actor: "admin-a@test.invalid", waitUntil, commitMode: { [ORDERS[0]]: "slow" } };
  const results = await Promise.all([child(spec), child(spec), child(spec)]);
  const ok = results.filter(r => r.result?.ok);
  assert.equal(ok.length, 1, JSON.stringify(results));
  assert.deepEqual(ok[0].result!.states, ["status_queued"]);
  for (const r of results.filter(r => !r.result?.ok)) assert.match(r.result!.error!, /already claimed/);
  assert.equal((await lock(ORDERS[0])).previewId, p.previewId);
});

test("process killed during the category write: claim and lock survive the restart, nothing replays", async () => {
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  const run = await child({ orders: [ORDERS[0]], previewId: p.previewId, actor: "admin-a@test.invalid",
    commitMode: { [ORDERS[0]]: "hang" } }, "CATEGORY_WRITE_STARTED");
  assert.equal(run.killed, true);
  const saved = await setting(PREVIEW + p.previewId);
  assert.equal(saved.state, "applying");
  assert.equal(saved.invoices[0].state, "applying");
  assert.equal((await lock(ORDERS[0])).previewId, p.previewId);
  // "Restarted" server: this process reads only the database.
  await assert.rejects(confirmFollowup(p.previewId, "admin-a@test.invalid", log), /already claimed/);
  assert.equal((await previewFollowup(RUN, [jobId(0)], "admin-b@test.invalid")).invoices[0].state, "blocked");
  await assert.rejects(reviewFollowup(p.previewId, [jobId(0)], "admin-b@test.invalid"), /Active\/interrupted/);
  const h = (await listFollowup(RUN)).history.find(x => x.previewId === p.previewId)!;
  assert.equal(h.state, "applying");
  assert.equal(up.categoryCalls + up.statusCalls, 0);
});

test("process killed during status submission: dispatch intent is durable and stays held", async () => {
  const p = await previewFollowup(RUN, [jobId(0)], "admin-a@test.invalid");
  const run = await child({ orders: [ORDERS[0]], previewId: p.previewId, actor: "admin-a@test.invalid", statusMode: "hang" }, "STATUS_SUBMIT_STARTED");
  assert.equal(run.killed, true);
  const saved = await setting(PREVIEW + p.previewId);
  assert.equal(saved.state, "applying");
  assert.equal(saved.invoices[0].statusDispatchState, "attempted");
  assert.equal((await lock(ORDERS[0])).previewId, p.previewId);
  await assert.rejects(confirmFollowup(p.previewId, "admin-a@test.invalid", log), /already claimed/);
  assert.equal((await previewFollowup(RUN, [jobId(0)], "admin-b@test.invalid")).invoices[0].state, "blocked");
  assert.equal(up.categoryCalls + up.statusCalls, 0);
});
