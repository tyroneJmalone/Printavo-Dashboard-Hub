import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { reset, state } from "./autoPrintFollowupFixture";
import { previewFollowup, confirmFollowup, listFollowup, reviewFollowup, verifyFollowup, resolveFollowup } from "../src/lib/printQueue/autoPrint/followup";
import { createAutoPrintFollowupRouter } from "../src/routes/autoPrintFollowup";

// All Printavo reads/writes are injected fixtures: no real upstream mutations.
const log = {} as any;
const P = "autoprint.followup.preview:";
const LOCK = "autoprint.followup.invoice:invoice";
const outcome = (v: any, key: string) => v.items.find((i: any) => i.key === key)?.outcome;
const tick = () => new Promise(r => setImmediate(r));
function addSecondLine() {
  state.node.lineItemGroups.nodes[0].lineItems.nodes.push({ id: "line2", itemNumber: "64000", color: "Navy", items: 4, category: null });
}
async function held(setup: () => void) {
  reset(); setup();
  const p = await previewFollowup("run", ["job"], "admin");
  const r = await confirmFollowup(p.previewId, "admin", log);
  assert.equal(r.invoices[0].state, "review_required");
  return p.previewId;
}
const writes = () => state.categoryCalls + state.statusCalls;

test("partial category success: verification is read-only and staging applies only the remaining line", async () => {
  const parent = await held(() => { addSecondLine(); state.outcomes = { line2: "unknown" }; });
  assert.equal(state.categoryCalls, 1); assert.equal(state.statusCalls, 0);
  const v = await verifyFollowup(parent, "job", "admin");
  assert.equal(writes(), 1);
  assert.equal(outcome(v, "category:line"), "confirmed");
  assert.equal(outcome(v, "category:line2"), "remaining");
  assert.equal(outcome(v, "status"), "remaining");
  assert.equal(v.canStage, true);
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "stage", [], null), /every unconfirmed item/);
  await assert.rejects(resolveFollowup(v.verificationId, "other-admin", "stage", ["status", "category:line2"], null), /another administrator/);
  assert.equal(state.settings.get(LOCK).previewId, parent);
  state.outcomes = {};
  const staged = await resolveFollowup(v.verificationId, "admin", "stage", ["status", "category:line2"], "Checked in Printavo");
  assert.equal(writes(), 1, "staging never writes upstream");
  assert.equal(staged.preview?.invoices[0].state, "ready");
  assert.deepEqual(state.lastReviewLines, ["line2"]);
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "release", ["status", "category:line2"], null), /already used/);
  const r = await confirmFollowup(staged.preview!.previewId, "admin", log);
  assert.equal(r.state, "status_queued");
  assert.equal(state.categoryCalls, 2); assert.equal(state.statusCalls, 1);
  assert.deepEqual(state.categoryWrites, ["line", "line2", "line2"]);
  const original = state.settings.get(P + parent).invoices[0];
  assert.equal(original.state, "recovery_started");
  assert.equal(original.resolutions.length, 1);
  assert.equal(original.resolutions[0].note, "Checked in Printavo");
});

test("ambiguous status-job creation stays held until verified; release never resends", async () => {
  const setup = () => { state.statusLost = true; };
  let parent = await held(setup);
  assert.equal(state.statusCalls, 1);
  assert.equal((await reviewFollowup(parent, ["job"], "admin")).invoices[0].state, "blocked", "existing fast path still fails closed");

  // Job row exists from the lost acknowledgement and stopped without confirming this invoice.
  state.statusJobRows = ["status-job"];
  state.statusJob = { id: "status-job", status: "interrupted", lines: [{ orderId: "invoice", status: "pending" }] };
  let v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "status"), "unknown");
  assert.equal(outcome(v, "category:line"), "confirmed");
  assert.equal(v.canStage, false, "an unknown status outcome can only be released, never staged");
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "stage", ["status"], null), /Only proven remaining/);
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "release", [], null), /every unconfirmed item/);
  const released = await resolveFollowup(v.verificationId, "admin", "release", ["status"], null);
  assert.equal(released.verification.state, "released");
  assert.equal(state.statusCalls, 1); assert.equal(state.categoryCalls, 1);
  assert.equal(state.settings.has(LOCK), false);
  assert.equal(state.claims.get("line").state, "updated");
  const history = await listFollowup("run");
  const h = history.history.find(x => x.previewId === parent)!;
  assert.equal(h.state, "resolved");
  assert.equal(h.invoices[0].state, "resolved");
  assert.match(h.invoices[0].message, /No Printavo changes/);

  // A still-running job blocks any resolution.
  parent = await held(setup);
  state.statusJobRows = ["status-job"];
  state.statusJob = { id: "status-job", status: "running", lines: [{ orderId: "invoice", status: "pending" }] };
  v = await verifyFollowup(parent, "job", "admin");
  assert.equal(v.canRelease, false);
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "release", ["status"], null), /still running/);
  assert.equal(state.settings.get(LOCK).previewId, parent);

  // Destination already reached: confirmed with no acknowledgement needed.
  parent = await held(setup);
  state.live.statusId = "target";
  v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "status"), "confirmed");
  await resolveFollowup(v.verificationId, "admin", "release", [], null);
  assert.equal(state.statusCalls, 1);

  // No job row after the interrupted request: proven not submitted; staging queues exactly one new guarded job.
  parent = await held(setup);
  v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "status"), "remaining");
  assert.match(v.items[0].detail, /no status write was submitted/);
  state.statusLost = false;
  const staged = await resolveFollowup(v.verificationId, "admin", "stage", ["status"], null);
  assert.equal(state.statusCalls, 1);
  const r = await confirmFollowup(staged.preview!.previewId, "admin", log);
  assert.equal(r.invoices[0].state, "status_queued");
  assert.equal(state.statusCalls, 2);
  assert.equal(state.statusInputs[0].expectedStatusId, "source");
  assert.equal(state.categoryCalls, 1, "already-confirmed category is not resent");
});

test("restart recovery: interrupted confirm is swept to held, then verified and staged without replay", async () => {
  reset();
  state.commitGate = new Promise(() => {}); // the worker stops mid-write, like a crash
  const p = await previewFollowup("run", ["job"], "admin");
  void confirmFollowup(p.previewId, "admin", log);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(state.claims.get("line").state, "in_flight");
  await assert.rejects(verifyFollowup(p.previewId, "job", "admin"), /still running/);
  // Simulate a server restart: the record was written by a previous process.
  state.settings.get(P + p.previewId).worker = "previous-boot";
  state.commitGate = null;
  const list = await listFollowup("run");
  const h = list.history.find(x => x.previewId === p.previewId)!;
  assert.equal(h.invoices[0].state, "review_required");
  assert.match(h.invoices[0].message, /restart/);
  assert.equal(state.settings.get(LOCK).previewId, p.previewId, "hold survives the restart");
  assert.equal((await reviewFollowup(p.previewId, ["job"], "admin")).invoices[0].state, "blocked");
  const v = await verifyFollowup(p.previewId, "job", "admin");
  assert.equal(outcome(v, "category:line"), "remaining");
  assert.match(v.items.find((i: any) => i.key === "category:line")!.detail, /interrupted/);
  assert.equal(state.categoryCalls, 1);
  const staged = await resolveFollowup(v.verificationId, "admin", "stage", ["status", "category:line"], null);
  assert.equal(staged.preview?.invoices[0].state, "ready");
  const r = await confirmFollowup(staged.preview!.previewId, "admin", log);
  assert.equal(r.state, "status_queued");
  assert.equal(state.categoryCalls, 2); assert.equal(state.statusCalls, 1);
});

test("legacy holds without a recorded dispatch state search status jobs and never assume nothing was sent", async () => {
  const parent = await held(() => { state.statusLost = true; });
  const stored = state.settings.get(P + parent).invoices[0];
  delete stored.statusDispatchState; delete stored.statusDispatchAt; stored.message = "connection reset";
  let v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "status"), "unknown");
  assert.equal(v.canStage, false);
  state.statusJobRows = ["status-job"];
  state.statusJob = { id: "status-job", status: "failed", lines: [{ orderId: "invoice", status: "stale" }] };
  v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "status"), "remaining");
  assert.match(v.items[0].detail, /skipped/);
});

test("staging attestations are actor-bound and withdrawn when no usable correction can be staged", async () => {
  const parent = await held(() => { state.unknown = true; });
  const v = await verifyFollowup(parent, "job", "admin");
  state.active = true; // a new print became active: the staged preview would be blocked
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "stage", ["status", "category:line"], null), /No correction was staged/);
  const entry = state.settings.get(P + parent).invoices[0];
  assert.equal(entry.reconciled, undefined);
  assert.equal(entry.resolutions.length, 2, "staging attempt and its withdrawal both stay in history");
  assert.match(entry.resolutions[1].note, /Staging withdrawn/);
  assert.equal(entry.state, "review_required");
  assert.equal(state.settings.get("autoprint.followup.verify:" + v.verificationId).state, "stage_failed");
  assert.equal(state.settings.get(LOCK).previewId, parent);
  assert.equal(writes(), 1);
});

test("an attestation never lets a different administrator bypass interrupted-evidence guards", async () => {
  reset();
  state.commitGate = new Promise(() => {});
  const p = await previewFollowup("run", ["job"], "admin");
  void confirmFollowup(p.previewId, "admin", log);
  for (let i = 0; i < 20; i++) await tick();
  state.settings.get(P + p.previewId).worker = "previous-boot";
  state.commitGate = null;
  await listFollowup("run");
  const v = await verifyFollowup(p.previewId, "job", "admin");
  const staged = await resolveFollowup(v.verificationId, "admin", "stage", ["status", "category:line"], null);
  assert.equal(staged.preview?.invoices[0].state, "ready");
  assert.equal((await reviewFollowup(p.previewId, ["job"], "other-admin")).invoices[0].state, "blocked");
  await assert.rejects(confirmFollowup(staged.preview!.previewId, "other-admin", log));
  assert.equal(state.categoryCalls, 1);
});

test("a polling sweep never marks a live confirmation as interrupted", async () => {
  reset();
  let release!: () => void;
  state.commitGate = new Promise<void>(r => { release = r; });
  const p = await previewFollowup("run", ["job"], "admin");
  const running = confirmFollowup(p.previewId, "admin", log);
  for (let i = 0; i < 20; i++) await tick();
  const list = await listFollowup("run");
  assert.equal(list.history.find(h => h.previewId === p.previewId)?.state, "applying");
  assert.equal(state.settings.get(P + p.previewId).state, "applying");
  release(); state.commitGate = null;
  assert.equal((await running).invoices[0].state, "status_queued");
});

test("conflicts are never overwritten; stale evidence rejects without changing the hold", async () => {
  let parent = await held(() => { state.unknown = true; });
  state.node.lineItemGroups.nodes[0].lineItems.nodes[0].category = { id: "other", name: "Embroidery" };
  let v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "category:line"), "conflict");
  assert.equal(v.canStage, false);
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "stage", ["status", "category:line"], null), /Only proven remaining/);
  v = await verifyFollowup(parent, "job", "admin");
  await resolveFollowup(v.verificationId, "admin", "release", ["status", "category:line"], null);
  assert.equal(state.node.lineItemGroups.nodes[0].lineItems.nodes[0].category.id, "other");
  assert.equal(writes(), 1);
  assert.equal(state.claims.get("line").state, "reconciled");

  parent = await held(() => { state.unknown = true; });
  v = await verifyFollowup(parent, "job", "admin");
  state.node.lineItemGroups.nodes[0].lineItems.nodes[0].category = { id: "cat", name: "Screen Printing" };
  await assert.rejects(resolveFollowup(v.verificationId, "admin", "release", ["status", "category:line"], null), /evidence changed/);
  assert.equal(state.settings.get(LOCK).previewId, parent);
  assert.equal(state.claims.get("line").state, "unknown");

  // Another review's claim is reported and preserved.
  parent = await held(() => { state.unknown = true; });
  state.claims.get("line").review_id = "someone-else";
  v = await verifyFollowup(parent, "job", "admin");
  assert.equal(outcome(v, "category:line"), "conflict");
  await resolveFollowup(v.verificationId, "admin", "release", ["status", "category:line"], null);
  assert.deepEqual(state.claims.get("line"), { line_item_id: "line", review_id: "someone-else", state: "unknown" });
});

test("verification and resolution endpoints are admin-only and validate input", async () => {
  let calls = 0;
  const no = async () => { throw Error("must not reach service"); };
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.headers["x-role"]) req.staff = { role: String(req.headers["x-role"]), email: "admin@test.invalid" } as any; next(); });
  app.use(createAutoPrintFollowupRouter({ listFollowup: no, previewFollowup: no, confirmFollowup: no, reviewFollowup: no,
    verifyFollowup: async () => { calls++; return {} as any; }, resolveFollowup: async () => { calls++; return {} as any; } } as any));
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
  const id = "00000000-0000-4000-8000-000000000001";
  const base = `http://127.0.0.1:${(server.address() as any).port}/print-queue/auto-print/followup`;
  const post = (url: string, role: string, body: unknown) => fetch(url, { method: "POST",
    headers: { "x-role": role, "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    for (const role of ["staff", "manager", ""]) {
      assert.equal((await post(`${base}/${id}/verify`, role, { jobId: id })).status, 403);
      assert.equal((await post(`${base}/verifications/${id}/resolve`, role, { action: "release", acknowledged: [] })).status, 403);
    }
    assert.equal((await post(`${base}/${id}/verify`, "admin", { jobId: "bad" })).status, 400);
    assert.equal((await post(`${base}/verifications/${id}/resolve`, "admin", { action: "resend", acknowledged: [] })).status, 400);
    assert.equal(calls, 0);
    assert.equal((await post(`${base}/${id}/verify`, "admin", { jobId: id })).status, 200);
    assert.equal((await post(`${base}/verifications/${id}/resolve`, "admin", { action: "stage", acknowledged: ["status"] })).status, 200);
    assert.equal(calls, 2);
  } finally { await new Promise<void>(r => server.close(() => r())); }
});
