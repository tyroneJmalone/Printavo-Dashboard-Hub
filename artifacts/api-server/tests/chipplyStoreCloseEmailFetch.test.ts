import { test } from "node:test";
import assert from "node:assert/strict";
import { findStoreCloseEmail, subjectMatchesStore } from "../src/lib/chipply/storeCloseEmailFetch";

const body = (sid: string, orders = 135) => `<div>ASD Fall '26 - Web Store Closed</div>
<p>Organization Contact: Pat</p><p>Store Admin: Tommy Flaherty</p>
<p>Number of Orders: ${orders}</p><p>Number of Products: 200</p><p>Total Dollars: $5,000.00</p><p>Fundraising: $841.50</p>
<a href="https://mintprintworks.chipply.com/view-confirmation-email.html?id=1&amp;SID=${sid}&amp;key=k">View</a>`;

type Conv = { id: string; subject: string; labeled?: boolean; msgs: Array<{ id: string; at: number; html: string; from?: string }> };
function fakeGet(convs: Conv[]) {
  const calls: string[] = [];
  const get = async <T,>(p: string): Promise<T> => {
    calls.push(p);
    if (p.startsWith("/v1/conversations?")) return { conversations: convs.filter(c => p.includes("all=true") || c.labeled !== false).map(c => ({ id: c.id, latest_message_subject: c.subject, last_activity_at: 1790000000 })) } as T;
    const cm = p.match(/^\/v1\/conversations\/([^/]+)\/messages/);
    if (cm) return { messages: convs.find(c => c.id === cm[1])!.msgs.map(m => ({ id: m.id, subject: convs.find(c => c.id === cm[1])!.subject, delivered_at: m.at, from_field: { address: m.from ?? "reply@chipply.com" } })) } as T;
    const mm = p.match(/^\/v1\/messages\/(.+)$/);
    if (mm) for (const c of convs) for (const m of c.msgs) if (m.id === mm[1]) return { messages: { body: m.html } } as T;
    throw new Error("unexpected " + p);
  };
  return { get, calls };
}

test("subject narrowing is loose but needs a real name", () => {
  assert.ok(subjectMatchesStore("ASD Fall '26 - Web Store Closed", "ASD Fall '26"));
  assert.ok(subjectMatchesStore("UU Church of Nashua - Web Store Closed", "UU Church of Nashua (see PROD NOTES)"));
  assert.ok(!subjectMatchesStore("ASD 2026 - Web Store Closed", "ASD Fall '26"));
  assert.ok(!subjectMatchesStore("ASD Fall '26 - Order Placed", "ASD Fall '26"));
});

test("returns the newest close email carrying this exact Sales ID", async () => {
  const { get } = fakeGet([{ id: "c1", subject: "ASD Fall '26 - Web Store Closed", msgs: [
    { id: "old", at: 1780000000, html: body("603693", 100) },
    { id: "new", at: 1790000000, html: body("603693", 135) },
  ] }]);
  const r = await findStoreCloseEmail(get, { eventId: "603693", storeName: "ASD Fall '26" });
  assert.equal(r.found?.messageId, "new");
  assert.equal(r.found?.draft.numOrders, 135);
  assert.equal(r.found?.draft.fundraising, "841.50");
});

test("never uses an email for a different Sales ID or a non-chipply sender", async () => {
  const { get } = fakeGet([{ id: "c1", subject: "ASD Fall '26 - Web Store Closed", msgs: [
    { id: "other", at: 1790000000, html: body("111111") },
    { id: "fwd", at: 1789000000, html: body("603693"), from: "tyler@mintprintworks.com" },
  ] }]);
  const r = await findStoreCloseEmail(get, { eventId: "603693", storeName: "ASD Fall '26" });
  assert.equal(r.found, null);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /chipply\.com/);
});

test("conversations already tied to the Sales ID are opened even if the name differs", async () => {
  const { get } = fakeGet([{ id: "known", subject: "Renamed Store - Web Store Closed", msgs: [{ id: "m", at: 1790000000, html: body("603693") }] }]);
  const r = await findStoreCloseEmail(get, { eventId: "603693", storeName: "ASD Fall '26" }, [{ messageId: "m", conversationId: "known" }]);
  assert.equal(r.found?.messageId, "m");
});

test("finds an untagged close email by searching every inbox after the label", async () => {
  const { get, calls } = fakeGet([{ id: "u", subject: "ASD Winter 2026 - Web Store Closed", labeled: false, msgs: [{ id: "w", at: 1790000000, html: body("690734") }] }]);
  const r = await findStoreCloseEmail(get, { eventId: "690734", storeName: "ASD Winter 2026" });
  assert.equal(r.found?.messageId, "w");
  assert.ok(calls.some(c => c.includes("shared_label=")) && calls.some(c => c.includes("all=true")));
  const none = await findStoreCloseEmail(fakeGet([]).get, { eventId: "690734", storeName: "ASD Winter 2026" }, [], { deadline: Date.now() - 1 });
  assert.equal(none.found, null, "an expired time budget stops the search without a match");
});
