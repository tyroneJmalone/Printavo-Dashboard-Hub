import { makeOverview, productionSettings, LIVE_COMPANY, weekly } from "./fixtures";
import type { Confirmation, Review } from "../../src/pages/finance/chipplyCheckTypes";

// Fail closed: NO request handled here ever delegates to real fetch. State is
// synthetic and in-memory, so every page load starts from the same fixture.
export const requests: { path: string; method: string; body: unknown }[] = [];
// "production" emulates the published Hub (second confirmation before writes);
// anything else is the development sandbox. Set before the page loads.
const env = localStorage.getItem("test-env") === "production" ? "production" : "sandbox";
const overview = makeOverview(env);
// Production: the one outstanding confirmation per store; single-use like the server's.
const pendingConfirmation = new Map<string, Confirmation>();
let confirmationSeq = 0;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const base = "/api/finance/chipply-checks";
const actor = () => `${localStorage.getItem("test-admin") ?? "admin-a"}@example.invalid`;
const event = (r: Review, action: string) => r.events.push({ at: new Date().toISOString(), by: actor(), action });

window.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
  const method = options?.method ?? (input instanceof Request ? input.method : "GET");
  const body = typeof options?.body === "string" ? JSON.parse(options.body) : null;
  const path = url.pathname;
  requests.push({ path: path + url.search, method, body });
  if ((localStorage.getItem("test-role") ?? "admin") !== "admin" && path.startsWith("/api/finance/")) return json({ error: "Admin only" }, 403);

  if (method === "GET") {
    if (path === base) return json(overview);
    if (path === `${base}/batches`) return json({ batches: [] });
    if (path === `${base}/settings`) return env === "production" ? json(productionSettings) : json({ error: "Production only" }, 404);
    if (path === `${base}/intake/missive`) return json({ channel: "missive", readOnly: true, note: "Synthetic", items: [] });
    if (path === "/api/finance/chipply-checks-weekly") return json(weekly);
    // AppShell chrome only (sidebar bell, sync button, purchasing badge).
    if (path === "/api/print-queue/auto-print/notifications") return json({ items: [], total: 0, unread: 0 });
    if (path === "/api/sync/status") return json({});
    if (path === "/api/purchasing/needs-ordering") return json({ count: 0, orders: [] });
    return json({ error: `Unmocked request blocked: ${method} ${path}` }, 501);
  }

  const m = path.match(/^\/api\/finance\/chipply-checks\/([^/]+)\/(stage|approve|confirm|vendor|check|reconcile|edit|notes)$/);
  const c = m ? overview.candidates.find(x => x.storeId === m[1]) : null;
  if (!m || !c) return json({ error: `Blocked test mutation: ${method} ${path}` }, 403);
  const action = m[2];
  const r = c.review;
  if (action === "stage") {
    if (!c.eligible) return json({ error: "Not labeled Check ready" }, 409);
    c.review = {
      storeId: c.storeId, state: c.sourceHolds.length ? "held" : "draft", draft: null, draftHash: null, holds: c.sourceHolds,
      vendorPlan: { kind: "create" }, stagedAt: new Date().toISOString(), stagedBy: actor(), approvedAt: null, approvedBy: null, approvedHash: null,
      vendor: null, check: null, sandboxCompany: "Synthetic Sandbox Co.", environment: "sandbox", events: [], notes: [], audit: [], overrides: {}, editRevision: 0,
    };
    event(c.review, "staged");
    return json(c.review);
  }
  if (!r) return json({ error: "Stage the draft first" }, 409);
  if (action === "notes") {
    r.notes = [...(r.notes ?? []), { id: `n-${Date.now()}`, at: new Date().toISOString(), by: actor(), text: String(body?.text ?? ""), auditId: null, correctsNoteId: null }];
    return json(r);
  }
  if (action === "edit") {
    if (body?.expectedRevision !== (r.editRevision ?? 0)) return json({ error: "The draft changed; reload and try again." }, 409);
    const changes = (body?.changes ?? {}) as Record<string, string>;
    if (r.draft) Object.assign(r.draft, changes, { editedFields: Object.keys(changes) });
    r.editRevision = (r.editRevision ?? 0) + 1;
    r.state = "draft"; r.approvedHash = null; r.approvedAt = null; r.draftHash = `hash-${r.storeId}-${r.editRevision}`;
    event(r, "edited");
    return json({ state: r.state, holds: r.holds });
  }
  const expectedHash = action === "approve" ? r.draftHash : r.approvedHash;
  if (action !== "reconcile" && body?.draftHash !== expectedHash) return json({ error: "Draft changed; stopped." }, 409);
  if (action === "confirm") {
    if (env !== "production") return json({ error: "This environment does not use a second confirmation" }, 409);
    const stage = body?.stage;
    const ok = stage === "vendor" ? r.state === "approved" && !r.vendor : stage === "check" ? r.state === "vendor_created" && !r.check : false;
    if (!ok) return json({ error: `Nothing to confirm for the ${String(stage)} step from state "${r.state}"` }, 409);
    const d = r.draft!;
    const confirmation: Confirmation = {
      id: (++confirmationSeq).toString(16).padStart(32, "0"), stage, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      summary: { companyName: LIVE_COMPANY, payeeName: d.payeeName, printOnCheckName: d.printOnCheckName, amount: d.amount!, bankAccountName: d.bankAccountName, expenseAccountName: d.expenseAccountName },
    };
    pendingConfirmation.set(r.storeId, confirmation);
    event(r, "write_confirmation_shown");
    return json({ review: r, confirmation });
  }
  if (env === "production" && (action === "vendor" || action === "check")) {
    const c = pendingConfirmation.get(r.storeId);
    if (!c || c.id !== body?.confirmationId || c.stage !== action) return json({ error: "Confirm the live values first" }, 409);
    pendingConfirmation.delete(r.storeId); // works once
  }
  if (action === "approve" && r.state === "draft") { r.state = "approved"; r.approvedHash = r.draftHash; r.approvedAt = new Date().toISOString(); r.approvedBy = actor(); }
  else if (action === "vendor" && r.state === "approved") { r.state = "vendor_created"; r.vendor = { id: "V-90", displayName: r.draft!.payeeName, createdByHub: true }; }
  else if ((action === "check" && r.state === "vendor_created") || (action === "reconcile" && r.state === "uncertain")) {
    r.state = "check_created"; r.check = { id: action === "check" ? "C-2001" : "C-2002", amount: r.draft!.amount, printStatus: "NeedToPrint" };
  } else return json({ error: `Cannot ${action} from ${r.state}` }, 409);
  event(r, action === "check" ? "check_created" : action === "reconcile" ? "reconciled" : action === "vendor" ? "vendor_created" : "approved");
  return json(r);
};
Object.assign(window, { checksTest: { requests } });
