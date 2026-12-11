// Fully offline: real upsertOrder bundled against in-memory DB/Drizzle adapters.
// No database package, credentials, public defaults, or network is loaded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const mockDb = `
export const state = { orders: [], events: [], trace: [], failEvents: false };
export const pvOrdersTable = Object.fromEntries(
  ["printavoId", "visualId", "customerId", "orderType"].map(k => [k, k]));
export const changeEventsTable = { name: "events", entityType: "entityType",
  eventType: "eventType", entityId: "entityId" };
export const pvCustomersTable = {};
export const pvContactsTable = {};
export const pvStatusesTable = {};
function adapter(inTransaction = false) {
  return {
    select() {
      let predicate = () => true;
      let limit = Infinity;
      let source = () => state.orders;
      const query = {
        from(table) {
          if (table === changeEventsTable) source = () => state.events;
          return query;
        },
        where(p) { predicate = p; return query; },
        limit(n) { limit = n; return query; },
        for(mode) {
          if (!inTransaction) throw Error("lock outside transaction");
          state.trace.push("lock:" + mode);
          return query;
        },
        then(resolve, reject) {
          return Promise.resolve(structuredClone(source().filter(predicate).slice(0, limit)))
            .then(resolve, reject);
        }
      };
      return query;
    },
    update() {
      return { set(values) { return { async where(predicate) {
        state.trace.push("update");
        if (state.failUpdate) throw Error("update failed");
        state.orders = state.orders.map(row => predicate(row) ? { ...row, ...structuredClone(values) } : row);
      }}; }};
    },
    delete() {
      if (!inTransaction) throw Error("delete outside transaction");
      return { async where(predicate) {
        state.trace.push("delete");
        state.orders = state.orders.filter(row => !predicate(row));
      }};
    },
    insert(table) {
      if (!inTransaction) throw Error("insert outside transaction");
      return { async values(value) {
        if (table === changeEventsTable) {
          state.trace.push("events");
          if (state.failEvents) throw Error("preservation failed");
          state.events.push(...structuredClone(value));
        } else {
          state.trace.push("invoice");
          state.orders.push(structuredClone(value));
        }
      }};
    },
    async transaction(fn) {
      const before = structuredClone({ orders: state.orders, events: state.events });
      state.trace.push("begin");
      try {
        const result = await fn(adapter(true));
        state.trace.push("commit");
        return result;
      } catch (error) {
        state.orders = before.orders;
        state.events = before.events;
        state.trace.push("rollback");
        throw error;
      }
    }
  };
}
export const db = adapter();
`;

const bundle = await build({
  stdin: {
    contents: `export { upsertOrder } from "./src/lib/sync/upserts";
      export { state } from "@workspace/db";`,
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{
    name: "offline-db-only",
    setup(b) {
      b.onResolve({ filter: /^(@workspace\/db|drizzle-orm)$/ }, args => ({
        path: args.path, namespace: "offline",
      }));
      b.onLoad({ filter: /.*/, namespace: "offline" }, args => ({
        contents: args.path === "@workspace/db" ? mockDb : `
          export const eq = (column, value) => row => row[column] === value;
          export const and = (...predicates) => row => predicates.every(p => p(row));`,
        loader: "js",
      }));
    },
  }],
});
const { upsertOrder, state } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const quoteDate = "2025-12-24T14:22:00.000Z";
const firstSeen = new Date("2025-12-25T00:00:00Z");
function quote(id = "quote-a", customerId = "customer-a", visualId = 123) {
  return {
    printavoId: id, customerId, visualId, orderType: "quote",
    statusName: "Quote Approved", printavoCreatedAt: new Date(quoteDate),
    firstSeenAt: firstSeen, contentHash: "prior",
  };
}
function invoice(customerId = "customer-a") {
  return {
    id: "invoice-a", visualId: 123, total: 100,
    status: { id: "won", name: "Ready to Go" },
    contact: { id: "contact-a", customer: customerId ? { id: customerId } : null },
    timestamps: { createdAt: "2026-01-01T15:00:00Z" },
  };
}
function reset(orders) {
  Object.assign(state, { orders: structuredClone(orders), events: [], trace: [], failEvents: false, failUpdate: false });
}

test("upsert conversion preserves original quote date/customer/status in atomic quiet-seed transaction", async () => {
  reset([quote(), quote("other-customer", "customer-b"), quote("other-visual", "customer-a", 124)]);
  const result = await upsertOrder(invoice(), "invoice", { emitEvents: false, syncRunId: null });
  assert.deepEqual(result, { outcome: "converted", events: 1 });
  assert.deepEqual(state.trace, ["begin", "lock:update", "delete", "invoice", "events", "commit"]);
  assert.deepEqual(state.orders.map(o => o.printavoId), ["other-customer", "other-visual", "invoice-a"]);
  assert.deepEqual(state.orders.at(-1).firstSeenAt, firstSeen);
  assert.equal(state.orders.at(-1).printavoCreatedAt.toISOString(), "2026-01-01T15:00:00.000Z");
  assert.deepEqual(state.events[0].oldValue, {
    printavoId: "quote-a", orderType: "quote", quoteHistoryVersion: "1",
    quoteCreatedAt: quoteDate, customerId: "customer-a", statusName: "Quote Approved",
  });
  assert.equal(state.events[0].entityId, "invoice-a");
  assert.equal(state.events[0].visualId, 123);
  assert.equal(state.events[0].newValue.customerId, "customer-a");
  assert.equal(state.events[0].newValue.statusName, "Ready to Go");
});

test("ambiguous, mismatched and missing customer identities never delete a quote or fabricate conversion", async () => {
  for (const fixture of [
    { quotes: [quote(), quote("duplicate")], node: invoice() },
    { quotes: [quote("different", "customer-b")], node: invoice() },
    { quotes: [quote()], node: invoice(null) },
    { quotes: [quote("different-visual", "customer-a", 124)], node: invoice() },
  ]) {
    reset(fixture.quotes);
    const original = structuredClone(state.orders);
    const result = await upsertOrder(fixture.node, "invoice", { emitEvents: false, syncRunId: null });
    assert.deepEqual(result, { outcome: "created", events: 0 });
    assert.deepEqual(state.orders.slice(0, -1), original);
    assert.equal(state.orders.length, original.length + 1);
    assert.equal(state.trace.includes("delete"), false);
    assert.deepEqual(state.events, []);
  }
});

test("preservation insert failure rolls back invoice insertion and quote deletion together", async () => {
  reset([quote()]);
  const original = structuredClone(state.orders);
  state.failEvents = true;
  await assert.rejects(
    upsertOrder(invoice(), "invoice", { emitEvents: false, syncRunId: null }),
    /preservation failed/,
  );
  assert.deepEqual(state.orders, original);
  assert.deepEqual(state.events, []);
  assert.deepEqual(state.trace, ["begin", "lock:update", "delete", "invoice", "events", "rollback"]);
});

test("unknown original quote creation remains null, never replaced with invoice creation", async () => {
  reset([{ ...quote(), printavoCreatedAt: null }]);
  await upsertOrder(invoice(), "invoice", { emitEvents: true, syncRunId: 7 });
  assert.equal(state.events[0].oldValue.quoteCreatedAt, null);
  assert.equal(state.events[0].syncRunId, 7);
  assert.equal(state.events[0].eventType, "converted");
});
// Same-ID conversion: Printavo kept the quote's internal ID (live #23056 case).
function sameIdInvoice(overrides = {}) {
  return { ...invoice(), id: "quote-a", ...overrides };
}

test("same-ID conversion atomically snapshots the pre-update quote date and identity", async () => {
  reset([quote(), quote("other-visual", "customer-a", 124)]);
  const result = await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: true, syncRunId: 9 });
  assert.deepEqual(result, { outcome: "converted", events: 3 });
  assert.deepEqual(state.trace, ["begin", "lock:update", "update", "events", "commit"]);
  assert.equal(state.trace.includes("delete"), false);
  const row = state.orders.find(o => o.printavoId === "quote-a");
  assert.equal(row.orderType, "invoice");
  assert.deepEqual(row.firstSeenAt, firstSeen);
  const conversion = state.events.find(e => e.eventType === "converted");
  assert.deepEqual(conversion.oldValue, {
    printavoId: "quote-a", orderType: "quote", quoteHistoryVersion: "1",
    quoteCreatedAt: quoteDate, customerId: "customer-a", statusName: "Quote Approved", visualId: 123,
  });
  assert.deepEqual(conversion.newValue, {
    printavoId: "quote-a", orderType: "invoice", customerId: "customer-a",
    statusName: "Ready to Go", identity: "same_id",
  });
  assert.equal(conversion.entityId, "quote-a");
  assert.equal(conversion.visualId, 123);
  assert.equal(conversion.syncRunId, 9);
  assert.ok(state.events.some(e => e.eventType === "status_change"));
});

test("quiet same-ID conversion still retains only the conversion snapshot", async () => {
  reset([quote()]);
  const result = await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  assert.deepEqual(result, { outcome: "converted", events: 1 });
  assert.deepEqual(state.events.map(e => e.eventType), ["converted"]);
  assert.equal(state.events[0].oldValue.quoteCreatedAt, quoteDate);
});

test("identical payload hash cannot skip a quote-to-invoice classification change", async () => {
  reset([quote()]);
  // Pre-compute the hash the stored quote would carry for this exact node.
  await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  const hash = state.orders[0].contentHash;
  reset([{ ...quote(), contentHash: hash }]);
  const result = await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  assert.equal(result.outcome, "converted");
  assert.equal(state.orders[0].orderType, "invoice");
  assert.equal(state.events.length, 1);
});

test("same-ID snapshot failure rolls back the classification update; retry records exactly once", async () => {
  reset([quote()]);
  state.failEvents = true;
  await assert.rejects(
    upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null }),
    /preservation failed/,
  );
  assert.equal(state.orders[0].orderType, "quote");
  assert.equal(state.orders[0].printavoCreatedAt.toISOString(), quoteDate);
  assert.deepEqual(state.events, []);
  assert.equal(state.trace.at(-1), "rollback");

  state.failEvents = false;
  const retry = await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  assert.deepEqual(retry, { outcome: "converted", events: 1 });
  // A later sync with new content sees an invoice row, so no second snapshot.
  const later = await upsertOrder(sameIdInvoice({ total: 250 }), "invoice", { emitEvents: false, syncRunId: null });
  assert.deepEqual(later, { outcome: "updated", events: 0 });
  const unchanged = await upsertOrder(sameIdInvoice({ total: 250 }), "invoice", { emitEvents: true, syncRunId: null });
  assert.equal(unchanged.outcome, "unchanged");
  assert.equal(state.events.filter(e => e.eventType === "converted").length, 1);
  assert.equal(state.events[0].oldValue.quoteCreatedAt, quoteDate);
});

test("update failure leaves no orphan snapshot", async () => {
  reset([quote()]);
  state.failUpdate = true;
  await assert.rejects(upsertOrder(sameIdInvoice(), "invoice", { emitEvents: true, syncRunId: null }), /update failed/);
  assert.equal(state.orders[0].orderType, "quote");
  assert.deepEqual(state.events, []);
});

test("existing versioned same-ID snapshot is never duplicated (e.g. quote reverted then re-converted)", async () => {
  reset([quote()]);
  await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  // Simulate a later re-classification back to quote with a different stored date.
  state.orders[0] = { ...state.orders[0], orderType: "quote", contentHash: "x",
    printavoCreatedAt: new Date("2026-05-01T00:00:00Z") };
  const again = await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  assert.deepEqual(again, { outcome: "converted", events: 0 });
  assert.equal(state.events.filter(e => e.eventType === "converted").length, 1);
  assert.equal(state.events[0].oldValue.quoteCreatedAt, quoteDate);
});

test("unknown same-ID quote date stays null instead of using observation or invoice time", async () => {
  reset([{ ...quote(), printavoCreatedAt: null }]);
  await upsertOrder(sameIdInvoice(), "invoice", { emitEvents: false, syncRunId: null });
  assert.equal(state.events[0].oldValue.quoteCreatedAt, null);
});

test("ordinary same-classification updates do not open a conversion transaction", async () => {
  reset([{ ...quote(), orderType: "invoice", statusName: "Ready to Go" }]);
  const result = await upsertOrder(sameIdInvoice({ total: 300 }), "invoice", { emitEvents: false, syncRunId: null });
  assert.deepEqual(result, { outcome: "updated", events: 0 });
  assert.deepEqual(state.trace, ["update"]);
});
