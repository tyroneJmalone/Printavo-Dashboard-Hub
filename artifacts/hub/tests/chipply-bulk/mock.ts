import { makeOverview, weekly } from "../chipply-checks/fixtures";
import type {
  ChipplyFetchJob,
  ChipplyFetchStepState,
} from "@workspace/api-client-react";

const overview = makeOverview("production");
overview.writesEnabled = false;
const stores = ["North Zebra", "North Amber", "South Birch"].map(
  (storeName, i) => ({
    store: {
      id: `hub-${i}`,
      eventId: `90010${i}`,
      storeName,
      closedAt: "2026-11-01",
      numOrders: [12, 3, 5][i],
    },
    linkedInvoiceCount: 0,
  }),
);
const at = "2026-12-01T15:00:00Z";
const times = stores.map(({ store }, i) => ({
  id: store.id,
  reports: [at, "2026-11-30T15:00:00Z", null][i],
  email: null,
}));
const base = "/api/finance/chipply-checks";
const bulk = `${base}/bulk-fetch`;
export const reason = "Matched the address on the previous fundraiser";
export const state = {
  queued: false,
  finished: false,
  saved: false,
  errors: [] as string[],
};
const step = (state: ChipplyFetchStepState) => ({ state, detail: state });
function job(): ChipplyFetchJob {
  return {
    id: "batch",
    created: at,
    active: !state.finished,
    refresh: false,
    items: stores
      .slice(0, 2)
      .map(({ store }, i) => ({
        id: store.id,
        name: store.storeName,
        salesId: store.eventId,
        email: step("done"),
        reports: step("done"),
        payees: step(i && !state.finished ? "running" : "review"),
      })),
  };
}
const holds = [
  { code: "missing_notes_no_verified_prior_check", message: "Missing payee" },
];
function candidates() {
  return stores.slice(0, state.finished ? 2 : 1).map(({ store }, i) => {
    const suggestions = ["Club", "Foundation"].map((suffix, n) => ({
      vendorId: `v${i}${n}`,
      displayName: `${store.storeName} ${suffix}`,
      printOnCheckName: `${store.storeName} ${suffix}`,
      addressComplete: true,
      addressText: `${n + 1} Example Way, Concord NH 03301`,
      checkCount: 1,
      recentChecks: [{ date: "2025-12-01", amount: "120.00" }],
      reasons: ["Organization name matches"],
    }));
    const storeId = `syn-${i}`;
    return {
      ...overview.candidates[0],
      storeId,
      storeName: store.storeName,
      eventId: store.eventId,
      hubStore: store,
      payeeName: null,
      sourceHolds: holds,
      review: {
        ...overview.candidates[0].review,
        storeId,
        holds,
        state: "held",
        draft: null,
        sourceDraft: null,
        payeeLookup: {
          at,
          by: "Fixture",
          since: "2023-12-01",
          vendorsScanned: 4,
          suggestions,
        },
        payeePick:
          i === 0 && state.saved
            ? { ...suggestions[1], reason, at, by: "Fixture" }
            : null,
      },
    };
  });
}
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
// No network fallback, including for unexpected mutations.
window.fetch = async (input, init) => {
  const { pathname: path } = new URL(
    input instanceof Request ? input.url : String(input),
    location.origin,
  );
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method === "GET") {
    switch (path) {
      case "/api/chipply/stores":
        return json({ stores });
      case "/api/chipply/close-email-imports":
        return json({ status: {}, imports: [] });
      case bulk:
        return json({
          live: true,
          times,
          job: state.queued ? job() : undefined,
        });
      case base:
        return json({ ...overview, candidates: candidates() });
      case `${base}-weekly`:
        return json({ ...weekly, latest: null });
      case "/api/print-queue/auto-print/notifications":
        return json({ items: [], total: 0, unread: 0 });
      case "/api/sync/status":
        return json({});
      case "/api/purchasing/needs-ordering":
        return json({ count: 0, orders: [] });
    }
  }
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  if (
    method === "POST" &&
    path === bulk &&
    !state.queued &&
    body.storeIds?.slice().sort().join(",") === "hub-0,hub-1" &&
    body.payees &&
    body.email &&
    body.reports &&
    body.refresh === false &&
    !body.retryId
  ) {
    state.queued = true;
    return json(job());
  }
  if (
    method === "POST" &&
    path === `${base}/syn-0/payee_choice` &&
    state.finished &&
    !state.saved &&
    body.choice === "pick" &&
    body.vendorId === "v01" &&
    body.reason === reason
  ) {
    state.saved = true;
    return json(candidates()[0].review);
  }
  state.errors.push(`${method} ${path}`);
  return json({ error: "Blocked by fixture" }, 403);
};
