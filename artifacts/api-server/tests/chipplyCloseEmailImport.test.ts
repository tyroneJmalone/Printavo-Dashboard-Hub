import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractSalesIds,
  evaluateCloseEmail,
  easternDate,
  runCloseEmailImport,
  MERCH_PAYOUTS_LABEL,
  type RunDeps,
  type StoreDraft,
} from "../src/lib/chipply/closeEmailAutoImport";

const body = (sid: string, extra = "") => `<div>GCCSA Fall '26 - Web Store Closed</div>
<p>Organization Contact: Elizabeth&nbsp;</p><p>Store Admin: Tommy Flaherty</p>
<p>Number of Orders: 32</p><p>Number of Products: 40</p><p>Total Dollars: $1,945.00</p><p>Fundraising: $316.00</p>
<a href="mailto:info@mintprintworks.com">x</a>
<a href="https://mintprintworks.chipply.com/view-confirmation-email.html?id=1&amp;SID=${sid}&amp;key=k">View in your browser</a>${extra}`;

const email = (over: Partial<Parameters<typeof evaluateCloseEmail>[0]> = {}) => ({
  messageId: "m1", conversationId: "c1", subject: "GCCSA Fall '26 - Web Store Closed",
  deliveredAt: new Date("2026-10-26T03:30:00Z"), fromAddress: "reply@chipply.com", html: body("643571"), ...over,
});

test("extracts only https chipply.com Sales IDs", () => {
  assert.deepEqual(extractSalesIds(body("643571")), ["643571"]);
  assert.deepEqual(extractSalesIds('<a href="https://evil.example/?SID=643571">x</a>'), []);
  assert.deepEqual(extractSalesIds('<a href="https://chipply.com.evil.example/?SID=643571">x</a>'), []);
  assert.deepEqual(extractSalesIds('<a href="http://mintprintworks.chipply.com/?SID=643571">x</a>'), []);
  assert.deepEqual(extractSalesIds('<a href="https://mintprintworks.chipply.com/?SID=12">x</a>'), []);
});

test("builds a store draft from a real-shaped close email", () => {
  const ev = evaluateCloseEmail(email());
  assert.equal(ev.outcome, "ready");
  if (ev.outcome !== "ready") return;
  assert.equal(ev.draft.eventId, "643571");
  assert.equal(ev.draft.storeName, "GCCSA Fall '26");
  assert.equal(ev.draft.orgContact, "Elizabeth");
  assert.equal(ev.draft.numOrders, 32);
  assert.equal(ev.draft.totalDollars, "1945.00");
  assert.equal(ev.draft.fundraising, "316.00");
  // 03:30 UTC on Oct 26 is still Oct 25 in Eastern time.
  assert.equal(ev.draft.closedAt, "2026-10-25");
});

test("refuses forwarded, ambiguous, link-less and zero-order emails", () => {
  assert.equal(evaluateCloseEmail(email({ fromAddress: "tyler@mintprintworks.com" })).outcome, "not_from_chipply");
  assert.equal(evaluateCloseEmail(email({ html: body("643571", '<a href="https://x.chipply.com/?sid=700001">y</a>') })).outcome, "multiple_sales_ids");
  assert.equal(evaluateCloseEmail(email({ html: "<p>Number of Orders: 3</p>" })).outcome, "no_sales_id");
  assert.equal(evaluateCloseEmail(email({ html: body("643571").replace("Number of Orders: 32", "Number of Orders: 0") })).outcome, "no_orders");
});

test("easternDate handles DST boundaries", () => {
  assert.equal(easternDate(new Date("2026-07-01T03:59:00Z")), "2026-06-30");
  assert.equal(easternDate(new Date("2026-12-01T05:01:00Z")), "2026-12-01");
});

function fakeDeps(existingSalesIds: string[]) {
  const calls: string[] = [];
  const recorded = new Map<string, string>();
  const created: StoreDraft[] = [];
  // Sales ID → whether the store was auto-created and untouched since.
  const stores = new Map<string, boolean>(existingSalesIds.map((id) => [id, false]));
  const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
  const deps: RunDeps = {
    start: new Date("2026-10-01T04:00:00Z"),
    async get<T>(path: string): Promise<T> {
      calls.push(path);
      if (path.startsWith("/v1/conversations?")) {
        assert.ok(path.includes(`shared_label=${MERCH_PAYOUTS_LABEL.id}`));
        return { conversations: [
          { id: "c3", latest_message_subject: "Rise Dance Fall 2026 - Web Store Closed", last_activity_at: sec("2026-11-02T00:00:00Z") },
          { id: "c2", latest_message_subject: "Sales Activity Report - Daily", last_activity_at: sec("2026-11-01T00:00:00Z") },
          { id: "c1", latest_message_subject: "Rise Dance Fall 2026 - Web Store Closed", last_activity_at: sec("2026-10-30T00:00:00Z") },
          { id: "c0", latest_message_subject: "Old Store - Web Store Closed", last_activity_at: sec("2026-09-01T00:00:00Z") },
        ] } as T;
      }
      const conv = /\/v1\/conversations\/(c\d)\/messages/.exec(path)?.[1];
      if (conv) {
        const when = { c3: "2026-11-02T00:00:00Z", c1: "2026-10-30T00:00:00Z", c0: "2026-09-01T00:00:00Z" }[conv as "c1"]!;
        return { messages: [{ id: `m-${conv}`, subject: "Rise Dance Fall 2026 - Web Store Closed", delivered_at: sec(when), from_field: { address: "reply@chipply.com" } }] } as T;
      }
      const msg = /\/v1\/messages\/(m-c\d)/.exec(path)?.[1];
      if (msg) return { messages: { id: msg, body: body("553498").replace("GCCSA Fall '26", "Rise Dance Fall 2026") } } as T;
      throw new Error(`unexpected ${path}`);
    },
    async processedIds(ids) { return new Set(ids.filter((id) => recorded.has(id))); },
    async record(e, r) { recorded.set(e.messageId, r.outcome); },
    async applyStore(e, d) {
      if (stores.has(d.eventId)) {
        const result = stores.get(d.eventId) ? "updated_from_newer_email" as const : "already_in_hub" as const;
        recorded.set(e.messageId, result);
        return { result, storeId: "existing" };
      }
      stores.set(d.eventId, true); created.push(d); recorded.set(e.messageId, "created");
      return { result: "created" as const, storeId: `store-${d.eventId}` };
    },
  };
  return { deps, calls, recorded, created };
}

test("run creates one store per Sales ID, oldest email first, and skips pre-start and non-close conversations", async () => {
  const f = fakeDeps([]);
  const s = await runCloseEmailImport(f.deps);
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0]!.eventId, "553498");
  assert.equal(f.recorded.get("m-c1"), "created");
  assert.equal(f.recorded.get("m-c3"), "updated_from_newer_email");
  assert.ok(!f.calls.some((p) => p.includes("/c2/") || p.includes("/c0/") || p.includes("m-c0")));
  assert.equal(s.outcomes.created, 1);
  assert.equal(s.outcomes.updated_from_newer_email, 1);
  assert.equal(s.updated.length, 1);

  // Second run downloads no bodies again.
  const before = f.calls.filter((p) => p.startsWith("/v1/messages/")).length;
  const s2 = await runCloseEmailImport(f.deps);
  assert.equal(f.calls.filter((p) => p.startsWith("/v1/messages/")).length, before);
  assert.equal(s2.messagesExamined, 0);
});

test("a store staff entered is never changed", async () => {
  const f = fakeDeps(["553498"]);
  const s = await runCloseEmailImport(f.deps);
  assert.equal(f.created.length, 0);
  assert.equal(s.outcomes.already_in_hub, 2);
});

test("run also searches every inbox for untagged close emails and remembers how far it got", async () => {
  const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
  const calls: string[] = [];
  const created: string[] = [];
  let completed: Date | null = null;
  const deps: RunDeps = {
    start: new Date("2026-10-01T04:00:00Z"),
    async get<T>(path: string): Promise<T> {
      calls.push(path);
      if (path.startsWith("/v1/conversations?") && path.includes("shared_label=")) return { conversations: [] } as T;
      if (path.startsWith("/v1/conversations?all=true")) return { conversations: [
        { id: "u1", latest_message_subject: "ASD Winter 2026 - Web Store Closed", last_activity_at: sec("2026-11-30T05:00:00Z") },
        { id: "u2", latest_message_subject: "Re: invoice", last_activity_at: sec("2026-11-29T05:00:00Z") },
      ] } as T;
      if (path.includes("/u1/messages")) return { messages: [{ id: "mu1", subject: "ASD Winter 2026 - Web Store Closed", delivered_at: sec("2026-11-30T05:00:00Z"), from_field: { address: "reply@chipply.com" } }] } as T;
      if (path.includes("/v1/messages/mu1")) return { messages: { id: "mu1", body: body("690734") } } as T;
      throw new Error(`unexpected ${path}`);
    },
    async processedIds() { return new Set(); },
    async record() {},
    async applyStore(_e, d) { created.push(d.eventId); return { result: "created" as const, storeId: "s" }; },
    allMailbox: { async completedThrough() { return completed; }, async markCompleted(at) { completed = at; } },
  };
  const s = await runCloseEmailImport(deps);
  assert.deepEqual(created, ["690734"]);
  assert.equal(s.allMailboxSearched, true);
  assert.ok(completed, "a finished all-inbox search is remembered");
  assert.ok(!calls.some((p) => p.includes("/u2/")), "non-close conversations are never opened");
});
