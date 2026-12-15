import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeCycle, decideStore, deliverCycleEmail, nextScheduledDay, previewCycle, renderCycleEmail, runCycle, weeklySlotDue,
  CycleError, MailRejectedError,
  type CycleDeps, type CycleRecord, type CycleStoreRow, type LatestEmail, type EmailLedger,
} from "../src/lib/finance/chipplyChecks/weeklyCycle";
import type { CycleCandidate } from "../src/lib/finance/chipplyChecks/service";

const addr = { line1: "1 Main St", line2: null, city: "Concord", state: "NH", postalCode: "03301" };
function cand(over: Partial<CycleCandidate> = {}): CycleCandidate {
  return {
    storeId: "s1", eventId: "123456", storeName: "Spring Spirit Wear", organizationName: "Concord PTO", closedAt: "2026-12-08",
    amount: "250.00", payeeName: "Concord PTO", printOnCheckName: "Concord PTO", mailingAddress: addr,
    holds: [], checkId: null, writeInProgress: false, reviewState: null, ...over,
  };
}
const email = (id = "m1", count = 1, deliveredAt = "2026-12-08T15:00:00Z"): LatestEmail => ({ messageId: id, deliveredAt, count });

// ── Schedule ─────────────────────────────────────────────────────────

test("slot is due only Wednesday 8:00–8:14 AM Eastern", () => {
  assert.deepEqual(weeklySlotDue(new Date("2026-12-16T13:00:00Z")), { cycleDate: "2026-12-16" }); // 8:00 EST
  assert.ok(weeklySlotDue(new Date("2026-12-16T13:14:59Z")));
  assert.equal(weeklySlotDue(new Date("2026-12-16T13:15:00Z")), null); // 8:15: no catch-up
  assert.equal(weeklySlotDue(new Date("2026-12-16T12:59:59Z")), null);
  assert.equal(weeklySlotDue(new Date("2026-12-17T13:00:00Z")), null); // Thursday
  assert.equal(weeklySlotDue(new Date("2026-12-16T18:00:00Z")), null); // 1 PM: missed run is not caught up
});

test("schedule follows daylight-saving time (civil 8 AM Eastern)", () => {
  // Summer (EDT, UTC-4): 8 AM = 12:00 UTC.
  assert.ok(weeklySlotDue(new Date("2026-07-15T12:05:00Z")));
  assert.equal(weeklySlotDue(new Date("2026-07-15T13:05:00Z")), null);
  // Week of the March 2027 change (Sun Mar 14): Wed Mar 17 is EDT.
  assert.ok(weeklySlotDue(new Date("2027-03-17T12:00:00Z")));
  assert.equal(weeklySlotDue(new Date("2027-03-17T13:00:00Z")), null);
  // Week before (Mar 10, still EST).
  assert.ok(weeklySlotDue(new Date("2027-03-10T13:00:00Z")));
  // November change (Sun Nov 7, 2027): Wed Nov 10 is EST.
  assert.ok(weeklySlotDue(new Date("2027-11-10T13:00:00Z")));
  assert.equal(weeklySlotDue(new Date("2027-11-10T12:00:00Z")), null);
});

test("next scheduled day", () => {
  assert.equal(nextScheduledDay(new Date("2026-12-11T15:00:00Z")), "2026-12-16"); // Friday
  assert.equal(nextScheduledDay(new Date("2026-12-16T12:00:00Z")), "2026-12-16"); // Wed 7 AM
  assert.equal(nextScheduledDay(new Date("2026-12-16T14:00:00Z")), "2026-12-23"); // Wed 9 AM
});

// ── Week transitions ─────────────────────────────────────────────────

test("pending until a week after the store closed, then final, then stays final", () => {
  const w1 = decideStore(null, cand(), email(), "2026-12-09");
  assert.equal(w1.group, "pending");
  assert.equal(w1.next!.intakeCycle, "2026-12-08", "the week counts from the close date");
  assert.equal(w1.entry.finalOn, "2026-12-15");
  const w2 = decideStore(w1.next, cand(), email(), "2026-12-16");
  assert.equal(w2.group, "final");
  assert.equal(w2.next!.finalizedCycle, "2026-12-16");
  const w3 = decideStore(w2.next, cand(), email(), "2026-12-23");
  assert.equal(w3.group, "final");
});

test("a manual run mid-week does not shorten the pause", () => {
  const w1 = decideStore(null, cand(), email(), "2026-12-09");
  const mid = decideStore(w1.next, cand(), email(), "2026-12-12");
  assert.equal(mid.group, "pending");
  assert.equal(mid.next!.intakeCycle, "2026-12-08");
});

test("held for error with plain reasons; clearing the hold starts a new pause", () => {
  const holds = [{ code: "missing_payee", message: "The payee name is missing." }];
  const h = decideStore(null, cand({ holds }), email(), "2026-12-09");
  assert.equal(h.group, "held");
  assert.deepEqual(h.entry.reasons, ["The payee name is missing."]);
  const c = decideStore(h.next, cand(), email(), "2026-12-12");
  assert.equal(c.group, "pending");
  assert.equal(c.entry.restartReason, "Hold cleared");
  assert.equal(c.next!.intakeCycle, "2026-12-08", "clearing a hold does not restart the week after close");
  const late = decideStore(h.next, cand(), email(), "2026-12-16");
  assert.equal(late.group, "final", "a hold cleared after the week has passed goes straight to final");
});

test("a store first seen more than a week after it closed is final right away; open orders are not a reason to wait", () => {
  const d = decideStore(null, cand({ closedAt: "2026-11-20" }), email("m1", 1, "2026-11-20T15:00:00Z"), "2026-12-09");
  assert.equal(d.group, "final");
  assert.equal(d.next!.finalizedCycle, "2026-12-09");
});

test("a reopened store waits a week from its newest close email", () => {
  const d = decideStore(null, cand({ closedAt: "2026-11-20" }), email("m2", 2, "2026-12-05T15:00:00Z"), "2026-12-09");
  assert.equal(d.group, "pending");
  assert.equal(d.entry.finalOn, "2026-12-12");
});

test("account configuration is a notice, not a per-store hold", () => {
  const { result } = computeCycle({ cycleDate: "2026-12-09", includeFrom: "2026-12-01",
    candidates: [cand({ holds: [{ code: "accounts_missing", message: "Bank and expense account names are not configured." }] })],
    emails: new Map(), previous: new Map() });
  assert.equal(result.pending.length, 1);
  assert.equal(result.held.length, 0);
  assert.equal(result.notices.length, 1);
});

test("reopened store (newer close email) restarts the pause", () => {
  const w1 = decideStore(null, cand(), email("m1"), "2026-12-09");
  const w2 = decideStore(w1.next, cand(), email("m2", 2, "2026-12-14T15:00:00Z"), "2026-12-16");
  assert.equal(w2.group, "pending");
  assert.match(w2.entry.restartReason!, /Reopened/);
  assert.equal(w2.entry.reopened, true);
  assert.equal(w2.next!.restarts, 1);
  assert.equal(w2.next!.intakeCycle, "2026-12-14", "the week restarts from the newer close email");
});

test("changed amount or payee restarts the pause, even after final", () => {
  const w1 = decideStore(null, cand(), email(), "2026-12-09");
  const w2 = decideStore(w1.next, cand(), email(), "2026-12-16");
  assert.equal(w2.group, "final");
  const w3 = decideStore(w2.next, cand({ amount: "275.00" }), email(), "2026-12-23");
  assert.equal(w3.group, "pending");
  assert.match(w3.entry.restartReason!, /changed/);
  const w4 = decideStore(w1.next, cand({ payeeName: "Concord  pto " }), email(), "2026-12-16");
  assert.equal(w4.group, "final", "whitespace/case differences are not a payee change");
});

test("a store with a check or a write in progress is reported, never moved", () => {
  const w1 = decideStore(null, cand(), email(), "2026-12-09");
  const busy = decideStore(w1.next, cand({ writeInProgress: true }), email(), "2026-12-16");
  assert.equal(busy.group, "notMoved");
  assert.equal(busy.next!.state, "pending");
  assert.equal(busy.next!.intakeCycle, "2026-12-08");
  const done = decideStore(w1.next, cand({ checkId: "991" }), email(), "2026-12-16");
  assert.equal(done.group, "notMoved");
  assert.equal(done.next!.state, "completed");
  const later = decideStore(done.next, cand({ checkId: "991" }), email(), "2026-12-23");
  assert.equal(later.group, "none", "reported once, then left out");
});

test("stores closed before the start date are left out", () => {
  const { result } = computeCycle({ cycleDate: "2026-12-09", includeFrom: "2026-12-01",
    candidates: [cand({ storeId: "old", closedAt: "2026-11-20" }), cand()], emails: new Map(), previous: new Map() });
  assert.deepEqual(result.pending.map(e => e.storeId), ["s1"]);
});

// ── Email content ────────────────────────────────────────────────────

test("email: three sections, required columns, draft wording, no internal notes or addresses", () => {
  const { result } = computeCycle({ cycleDate: "2026-12-09", includeFrom: "2026-12-01",
    candidates: [cand(), cand({ storeId: "s2", storeName: "Held Store", holds: [{ code: "x", message: "Reason here." }] })],
    emails: new Map(), previous: new Map() });
  const m = renderCycleEmail(result, "https://hub.example.com/finance/chipply-checks#weekly");
  assert.equal(m.to, "info@mintprintworks.com");
  assert.ok(!("cc" in m) && !("bcc" in m));
  for (const s of ["HELD FOR ERROR (1)", "PENDING 1-WEEK PAUSE (1)", "FINAL — READY FOR APPROVAL (0)"]) assert.ok(m.text.includes(s), s);
  assert.match(m.text, /Spring Spirit Wear \(#123456\) \| Organization: Concord PTO \| Closed: Dec 8, 2026 \| Payee: Concord PTO \| Draft amount: \$250\.00/);
  assert.match(m.text, /Reason: Reason here\./);
  assert.match(m.text, /draft amounts/);
  assert.doesNotMatch(m.text, /paid amount|amount paid|was paid|paid on/i);
  assert.doesNotMatch(m.text, /1 Main St|03301/);
});

// ── Runner: idempotency and email claim ─────────────────────────────

function memDeps(over: Partial<CycleDeps> = {}, candidates: CycleCandidate[] = [cand()]) {
  const cycles = new Map<string, CycleRecord>();
  const states = new Map<string, CycleStoreRow>();
  const sent: Array<{ key: string; subject: string }> = [];
  const deps: CycleDeps = {
    async candidates() { return candidates; },
    async latestEmails() { return new Map([["s1", email()]]); },
    async includeFrom() { return "2026-12-01"; },
    async claimCycle(d, trigger, by, retry) {
      const ex = cycles.get(d);
      if (ex && !(retry && ex.state === "failed")) return false;
      cycles.set(d, { cycleDate: d, trigger, runBy: by, state: "running", startedAt: "t", completedAt: null, result: null, email: null });
      return true;
    },
    async getCycle(d) { const c = cycles.get(d); return c ? structuredClone(c) : null; },
    async loadStates() { return new Map(states); },
    async complete(d, rows, result) { rows.forEach(r => states.set(r.storeId, r)); Object.assign(cycles.get(d)!, { state: "complete", result }); },
    async fail(d) { cycles.get(d)!.state = "failed"; },
    async claimEmail(d, l) { const c = cycles.get(d)!; if (c.email) return false; c.email = l; return true; },
    async saveEmail(d, l) { cycles.get(d)!.email = l; },
    mailer: { mode: "live", async send(m, key) { sent.push({ key, subject: m.subject }); return { id: "re_1" }; } },
    link: null,
    ...over,
  };
  return { deps, cycles, states, sent };
}

test("runs once per day; a repeat run is refused and sends nothing", async () => {
  const { deps, sent, states } = memDeps();
  const rec = await runCycle(deps, { cycleDate: "2026-12-09", trigger: "schedule", by: null });
  assert.equal(rec.email?.state, "sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].key, "chipply-weekly-2026-12-09");
  await assert.rejects(runCycle(deps, { cycleDate: "2026-12-09", trigger: "manual", by: "a", allowRetryFailed: true }),
    (e: unknown) => e instanceof CycleError && e.code === "already_ran");
  assert.equal(sent.length, 1);
  assert.equal(states.get("s1")!.intakeCycle, "2026-12-08");
  await deliverCycleEmail(deps, "2026-12-09");
  assert.equal(sent.length, 1, "delivery after a claim never re-sends");
});

test("an unclear send is left unconfirmed and never retried automatically", async () => {
  let calls = 0;
  const { deps, cycles } = memDeps({ mailer: { mode: "live", async send() { calls++; throw new Error("timed out"); } } });
  await runCycle(deps, { cycleDate: "2026-12-09", trigger: "schedule", by: null });
  assert.equal((cycles.get("2026-12-09")!.email as EmailLedger).state, "unconfirmed");
  await deliverCycleEmail(deps, "2026-12-09");
  assert.equal(calls, 1);
});

test("a definite refusal is recorded as failed (nothing was sent)", async () => {
  const { deps, cycles } = memDeps({ mailer: { mode: "live", async send() { throw new MailRejectedError("refused (422)"); } } });
  await runCycle(deps, { cycleDate: "2026-12-09", trigger: "schedule", by: null });
  assert.equal((cycles.get("2026-12-09")!.email as EmailLedger).state, "failed");
});

test("preview mailer stores the message and never calls the provider", async () => {
  const { deps, cycles } = memDeps({ mailer: { mode: "preview", async send() { throw new Error("must not send"); } } });
  await runCycle(deps, { cycleDate: "2026-12-09", trigger: "manual", by: "a" });
  const l = cycles.get("2026-12-09")!.email!;
  assert.equal(l.state, "previewed");
  assert.match(l.message.text, /PENDING 1-WEEK PAUSE \(1\)/);
});

test("a failed run saves no store moves and can be retried by hand", async () => {
  let boom = true;
  const { deps, states, cycles } = memDeps({ async candidates() { if (boom) throw new Error("db down"); return [cand()]; } });
  await assert.rejects(runCycle(deps, { cycleDate: "2026-12-09", trigger: "schedule", by: null }));
  assert.equal(cycles.get("2026-12-09")!.state, "failed");
  assert.equal(states.size, 0);
  await assert.rejects(runCycle(deps, { cycleDate: "2026-12-09", trigger: "schedule", by: null }), /already ran/);
  boom = false;
  const rec = await runCycle(deps, { cycleDate: "2026-12-09", trigger: "manual", by: "a", allowRetryFailed: true });
  assert.equal(rec.state, "complete");
});

test("preview saves nothing", async () => {
  const { deps, states, cycles } = memDeps();
  const p = await previewCycle(deps, "2026-12-09");
  assert.equal(p.result.pending.length, 1);
  assert.equal(states.size, 0);
  assert.equal(cycles.size, 0);
});

test("two-week flow through the runner reaches final", async () => {
  const { deps } = memDeps();
  await runCycle(deps, { cycleDate: "2026-12-09", trigger: "schedule", by: null });
  const rec = await runCycle(deps, { cycleDate: "2026-12-16", trigger: "schedule", by: null });
  assert.equal(rec.result!.final.length, 1);
  assert.match(rec.email!.message.subject, /1 final, 0 pending, 0 held/);
});
