// Synthetic, in-memory emulation of the Chipply Checks one-click approval
// contract (QuickBooks SANDBOX environment). Runs in the Playwright process;
// it has no database, QuickBooks, Chipply or email access. Response shapes and
// messages mirror api-server lib/finance/chipplyChecks/service.ts.
import type { BrowserContext, Route } from "@playwright/test";
import { randomBytes } from "node:crypto";

type Hold = { code: string; message: string };
const ADDR = (line1: string) => ({ line1, line2: null, city: "Nashua", state: "NH", postalCode: "03060" });
const DAY = "2026-12-02T15:00:00.000Z";

/** Synthetic stores. `plan` is what the fresh server read / execution will do for that store. */
export const STORES = {
  A: { id: "syn-a", name: "Synthetic Alpha Boosters", payee: "Alpha Boosters Club", amount: "412.50", vendor: { kind: "reuse", vendorId: "58", displayName: "Alpha Boosters Club" } },
  B: { id: "syn-b", name: "Synthetic Bravo PTO", payee: "Bravo PTO", amount: "1250.00", vendor: { kind: "create" } },
  C: { id: "syn-c", name: "Synthetic Charlie Band", payee: "Charlie Band Parents", amount: "300.00", vendor: { kind: "reuse", vendorId: "61", displayName: "Charlie Band Parents" } },
  D: { id: "syn-d", name: "Synthetic Delta Soccer", payee: null, amount: "220.00" },
  E: { id: "syn-e", name: "Synthetic Echo Hockey", payee: "Echo Hockey Assoc", amount: "3100.00" },
  F: { id: "syn-f", name: "Synthetic Foxtrot Chorus", payee: "Foxtrot Chorus", amount: "180.25", vendor: { kind: "reuse", vendorId: "70", displayName: "Foxtrot Chorus" } },
  G: { id: "syn-g", name: "Synthetic Golf Robotics", payee: "Golf Robotics Team", amount: "95.00", vendor: { kind: "reuse", vendorId: "71", displayName: "Golf Robotics Team" } },
  H: { id: "syn-h", name: "Synthetic Hotel Lacrosse", payee: "Hotel Lacrosse Boosters", amount: "640.00", vendor: { kind: "create" } },
  Q: { id: "syn-q", name: "Synthetic Quebec Theater", payee: "Quebec Theater Guild", amount: "275.00" },
} as const;
export const COMPANY = "Sandbox Company_US_1";
export const BANK = "Checking";
export const EXPENSE = "Cost of Goods Sold:Fundraising";
/** Stores the page should pre-tick: ready/approved and hold-free. */
export const SELECTABLE = ["A", "B", "C", "F", "G", "H"] as const;

type Key = keyof typeof STORES;
type Review = Record<string, unknown> & { state: string; check: null | { id: string; amount: string; printStatus: string }; events: { at: string; by: string; action: string }[] };

function draft(k: Key) {
  const s = STORES[k];
  return { storeId: s.id, eventId: `9${s.id.slice(-1).charCodeAt(0)}00`, storeName: s.name, organizationName: `${s.name} Org`, reportFinalizedAt: DAY,
    fundraisingTotal: s.amount, orgFeesDeducted: "0.00", cardFeesNotDeducted: "0.00", amount: s.amount, payeeName: s.payee ?? "", printOnCheckName: s.payee ?? "",
    mailingAddress: ADDR(`${k}1 Main St`), payeeSource: "chipply_notes", bankAccountName: BANK, expenseAccountName: EXPENSE, memo: `Chipply ${s.name}`, sourceLinks: [] };
}
function review(k: Key, state: string, extra: Partial<Review> = {}): Review {
  const s = STORES[k];
  return { storeId: s.id, state, draft: draft(k), draftHash: `hash-${k}`, holds: [], vendorPlan: "vendor" in s ? s.vendor : { kind: "create" },
    stagedAt: DAY, stagedBy: "admin-a@example.invalid", approvedAt: null, approvedBy: null, approvedHash: null, vendor: null, check: null,
    sandboxCompany: COMPANY, events: [{ at: DAY, by: "admin-a@example.invalid", action: "staged" }], environment: "sandbox", ...extra };
}

export class MockChecks {
  requests: { method: string; path: string; body?: unknown }[] = [];
  /** Every write that would reach QuickBooks (vendor create / check create). Must stay empty until a confirm. */
  writes: string[] = [];
  prepares: { items: { storeId: string; draftHash: string }[] }[] = [];
  confirmations = new Map<string, Record<string, unknown> & { used: boolean; items: { storeId: string }[] }>();
  batches: Record<string, unknown>[] = [];
  reviews = new Map<Key, Review>();
  checkSeq = 1001;

  constructor() {
    this.reviews.set("B", review("B", "draft"));
    this.reviews.set("C", review("C", "approved", { approvedAt: DAY, approvedBy: "admin-a@example.invalid", approvedHash: "hash-C" }));
    this.reviews.set("E", review("E", "held", { holds: [{ code: "over_ceiling", message: "Amount $3,100.00 is over the $2,500.00 per-check limit." }] }));
    this.reviews.set("Q", review("Q", "check_created", { check: { id: "990", amount: "275.00", printStatus: "NeedToPrint" },
      events: [{ at: new Date(Date.now() - 2 * 864e5).toISOString(), by: "admin-a@example.invalid", action: "check_created" }] }));
  }

  private candidate(k: Key) {
    const s = STORES[k];
    const sourceHolds: Hold[] = k === "D" ? [{ code: "payee_missing", message: "No “PROFIT CHECK:” payee in the Account Summary notes and no verified prior check." }] : [];
    return { storeId: s.id, eventId: draft(k).eventId, storeName: s.name, organizationName: `${s.name} Org`, closedAt: DAY, label: "check_ready",
      amount: s.amount, payeeName: s.payee, eligible: true, sourceHolds, review: this.reviews.get(k) ?? null,
      draftHash: sourceHolds.length ? null : `hash-${k}`, hubStore: null, hubStoreStatus: "no_stable_key" };
  }

  overview() {
    return { source: { kind: "fixture", label: "Synthetic fixture.", connected: false, accounts: { bankAccountName: BANK, expenseAccountName: EXPENSE } },
      environment: "sandbox",
      sandbox: { enabled: true, connected: true, reauthorizationRequired: false, disabledReasons: [], liveMode: "unavailable" },
      policy: { amountCeiling: "2500.00", batchesEnabled: true, requireWriteConfirmation: false, accountsPinned: true },
      writesEnabled: true, writesDisabledReason: null,
      candidates: (Object.keys(STORES) as Key[]).map(k => this.candidate(k)) };
  }

  weekly() {
    return { schedule: "Wednesdays 8 AM Eastern", scheduled: false, nextRun: "2026-12-16T13:00:00.000Z", manualRunAvailable: true, emailMode: "preview", emailNote: null,
      settings: { includeClosedOnOrAfter: "2026-11-01", setBy: null, setAt: null }, latest: null, recent: [] };
  }

  private keyOf(storeId: string) { return (Object.keys(STORES) as Key[]).find(k => STORES[k].id === storeId)!; }

  /** Read-only fresh summary. F's draft "changed" since the page loaded, so it is skipped. */
  prepare(body: { items: { storeId: string; draftHash: string }[] }, by: string) {
    this.prepares.push(structuredClone(body));
    const items: unknown[] = []; const excluded: unknown[] = [];
    for (const w of body.items) {
      const k = this.keyOf(w.storeId); const s = STORES[k];
      if (!SELECTABLE.includes(k as typeof SELECTABLE[number])) { excluded.push({ storeId: s.id, storeName: s.name, reason: "Not selectable." }); continue; }
      if (w.draftHash !== `hash-${k}`) { excluded.push({ storeId: s.id, storeName: s.name, reason: "It was approved for a different version of the draft. Reload the page." }); continue; }
      if (k === "F") { excluded.push({ storeId: s.id, storeName: s.name, reason: "The draft changed after you reviewed it. Reload the page and review it again." }); continue; }
      const d = draft(k);
      items.push({ storeId: s.id, storeName: s.name, eventId: d.eventId, draftHash: w.draftHash, payeeName: d.payeeName,
        printOnCheckName: k === "H" ? "Hotel Lacrosse Boosters Inc" : d.printOnCheckName, amount: d.amount, mailingAddress: d.mailingAddress,
        vendor: "vendor" in s && s.vendor.kind === "reuse" ? s.vendor : { kind: "create", displayName: d.payeeName } });
    }
    const total = (items as { amount: string }[]).reduce((n, i) => n + Math.round(Number(i.amount) * 100), 0);
    const conf = { id: randomBytes(16).toString("hex"), environment: "sandbox", issuedBy: by, issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), companyName: COMPANY, bankAccountName: BANK, expenseAccountName: EXPENSE,
      items, excluded, totalAmount: (total / 100).toFixed(2), newVendorCount: (items as { vendor: { kind: string } }[]).filter(i => i.vendor.kind === "create").length };
    if (items.length) this.confirmations.set(conf.id, { ...conf, used: false } as never);
    const { issuedBy: _i, ...dto } = conf;
    return dto;
  }

  /** Executes per store: A,B queued (B creates a vendor), C held (changed after confirm), G rejected, H vendor created then check unconfirmed. */
  confirm(body: { requestId: string; confirmationId: string }, by: string): { status: number; body: unknown } {
    if (!body.requestId) return { status: 400, body: { error: "A batch request id is required" } };
    const conf = this.confirmations.get(body.confirmationId);
    if (!conf || conf.used) return { status: 409, body: { error: "This confirmation was already used or does not exist. Nothing was written; review the batch again." } };
    if (conf.issuedBy !== by) return { status: 409, body: { error: "This confirmation was shown to another admin. Nothing was written." } };
    conf.used = true;
    const now = new Date().toISOString();
    const out: unknown[] = [];
    for (const it of conf.items as unknown as { storeId: string; storeName: string; eventId: string; amount: string }[]) {
      const k = this.keyOf(it.storeId);
      const base = { storeId: it.storeId, storeName: it.storeName, eventId: it.eventId, amount: it.amount, checkId: null, verifiedAmount: null, vendorId: null, vendorCreated: false };
      if (k === "A" || k === "B") {
        let vendorId: string | null = null;
        if (k === "B") { vendorId = "201"; this.writes.push(`vendor:${k}`); }
        const checkId = String(this.checkSeq++); this.writes.push(`check:${k}`);
        this.reviews.set(k, review(k, "check_created", { approvedAt: now, approvedHash: `hash-${k}`, check: { id: checkId, amount: it.amount, printStatus: "NeedToPrint" },
          events: [{ at: now, by, action: "approved" }, { at: now, by, action: "check_created" }] }));
        out.push({ ...base, status: "queued", checkId, verifiedAmount: it.amount, vendorId, vendorCreated: k === "B",
          detail: `${k === "B" ? "New vendor created and read back. " : ""}Check confirmed by read-back: Print Later` });
      } else if (k === "C") {
        out.push({ ...base, status: "held", detail: "The draft was approved for a different version after you confirmed. Nothing was written." });
      } else if (k === "G") {
        this.reviews.set(k, review(k, "approved", { approvedAt: now, approvedBy: by, approvedHash: "hash-G" }));
        out.push({ ...base, status: "failed", detail: "QuickBooks rejected the check: Duplicate document number." });
      } else if (k === "H") {
        this.writes.push(`vendor:${k}`, `check:${k}`);
        this.reviews.set(k, review(k, "uncertain", { approvedAt: now, approvedBy: by, approvedHash: "hash-H", vendor: { id: "202", displayName: "Hotel Lacrosse Boosters", createdByHub: true } }));
        out.push({ ...base, status: "unconfirmed", vendorId: "202", vendorCreated: true,
          detail: "QuickBooks did not confirm the check. Reconcile in the Hub; it was not retried. New vendor 202 was created and read back." });
      }
    }
    for (const x of conf.excluded as unknown as { storeId: string; storeName: string; reason: string }[]) {
      out.push({ storeId: x.storeId, storeName: x.storeName, eventId: null, amount: null, status: "held", checkId: null, verifiedAmount: null,
        detail: `Skipped before confirmation: ${x.reason} Nothing was written.` });
    }
    const batch = { id: `batch-${randomBytes(6).toString("hex")}`, submittedAt: now, submittedBy: by, completedAt: now, state: "complete", kind: "approve_and_queue",
      items: out, notification: { to: "info@example.invalid", state: "previewed", mode: "preview",
        message: { to: "info@example.invalid", subject: "Chipply checks batch: 2 queued, 2 held, 1 failed, 1 need reconcile", text: "Counts and totals only." } } };
    this.batches.unshift(batch);
    return { status: 200, body: batch };
  }

  /** Installs fail-closed routing for one browser context bound to one admin identity. */
  async attach(context: BrowserContext, blocked: string[], admin = "admin-a", role = "admin") {
    await context.addInitScript(([a, r]) => { localStorage.setItem("test-admin", a); localStorage.setItem("test-role", r); }, [admin, role]);
    const by = `${admin}@example.invalid`;
    await context.route("**/*", async (route: Route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.href.startsWith("http://localhost:5182/")) {
        if (!/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) blocked.push(url.href);
        return route.abort();
      }
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const body = req.method() === "POST" ? req.postDataJSON?.() ?? {} : undefined;
      this.requests.push({ method: req.method(), path: url.pathname, body });
      const json = (status: number, b: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
      if (role !== "admin") return json(403, { error: "Admin only" });
      const base = "/api/finance/chipply-checks";
      const m = req.method(), p = url.pathname;
      if (m === "GET" && p === base) return json(200, this.overview());
      if (m === "GET" && p === `${base}-weekly`) return json(200, this.weekly());
      if (m === "GET" && p === `${base}/batches`) return json(200, { batches: this.batches });
      if (m === "GET" && p === `${base}/intake/missive`) return json(200, { channel: "missive", readOnly: true, note: "", items: [] });
      if (m === "POST" && p === `${base}/batches/approval`) return json(200, this.prepare(body, by));
      if (m === "POST" && p === `${base}/batches/approval/confirm`) { const r = this.confirm(body, by); return json(r.status, r.body); }
      blocked.push(`${m} ${p}`);
      return json(501, { error: `Unmocked request blocked: ${m} ${p}` });
    });
  }
}
