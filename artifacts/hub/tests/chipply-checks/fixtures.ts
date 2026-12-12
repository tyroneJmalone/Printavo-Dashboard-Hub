// Synthetic data only: mirrors the development fixture stores (syn-100x, invented
// organizations and "Example" addresses) in each review state the page handles.
import type { Candidate, Draft, Overview, Review } from "../../src/pages/finance/chipplyCheckTypes";
import type { WeeklyOverview } from "../../src/pages/finance/ChipplyCheckWeeklyCycle";

const now = Date.now();
const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
const addr = (line1: string, city: string, postalCode: string) => ({ line1, line2: null, city, state: "NH", postalCode });

function draft(storeId: string, eventId: string, storeName: string, org: string, total: string, amount: string, payee: string, a: Draft["mailingAddress"]): Draft {
  return {
    storeId, eventId, storeName, organizationName: org, reportFinalizedAt: "2026-11-22",
    fundraisingTotal: total, orgFeesDeducted: (Number(total) - Number(amount)).toFixed(2), cardFeesNotDeducted: "12.00", amount,
    payeeName: payee, printOnCheckName: payee, mailingAddress: a, payeeSource: "chipply_notes",
    bankAccountName: "Checking", expenseAccountName: "Miscellaneous", memo: `Chipply fundraiser ${eventId}`,
    sourceLinks: [{ label: "Finalized report", url: `https://example.invalid/synthetic/${eventId}-report` }],
  };
}
function review(d: Draft, state: Review["state"], extra: Partial<Review> = {}): Review {
  return {
    storeId: d.storeId, state, draft: d, draftHash: `hash-${d.storeId}`, holds: [], vendorPlan: { kind: "create" },
    stagedAt: iso(2), stagedBy: "admin-a@example.invalid", approvedAt: null, approvedBy: null, approvedHash: null,
    vendor: null, check: null, sandboxCompany: "Synthetic Sandbox Co.", environment: "sandbox",
    events: [{ at: iso(2), by: "admin-a@example.invalid", action: "staged" }],
    sourceDraft: d, overrides: {}, editRevision: 0, notes: [], audit: [], ...extra,
  };
}
const cand = (storeId: string, eventId: string, storeName: string, org: string, amount: string, payee: string | null, r: Review | null, extra: Partial<Candidate> = {}): Candidate => ({
  storeId, eventId, storeName, organizationName: org, closedAt: "2026-11-20", label: "check_ready", amount, payeeName: payee,
  eligible: true, sourceHolds: [], review: r, hubStore: { id: `hub-${storeId}`, storeName }, hubStoreStatus: "linked", ...extra,
});

export type TestEnv = "sandbox" | "production";
/** Company name the production fixture's "live" QuickBooks reads return (synthetic). */
export const LIVE_COMPANY = "SYNTHETIC Live Test Co.";

export function makeOverview(env: TestEnv = "sandbox"): Overview {
  return env === "production" ? asProduction(makeSandboxOverview()) : makeSandboxOverview();
}

/**
 * Published-Hub shape: live company, per-check ceiling and a second confirmation
 * before every vendor/check write. Same synthetic stores; nothing here is real.
 */
function asProduction(o: Overview): Overview {
  for (const c of o.candidates) if (c.review) Object.assign(c.review, { environment: "production", sandboxCompany: LIVE_COMPANY });
  return {
    ...o,
    source: { ...o.source, kind: "synthetic_fixture", label: "Synthetic production fixture — invented organizations, people and addresses." },
    environment: "production",
    sandbox: { enabled: true, connected: true, reauthorizationRequired: false, disabledReasons: [], liveMode: "available" },
    policy: { amountCeiling: "2500.00", batchesEnabled: false, requireWriteConfirmation: true, accountsPinned: true },
  };
}

export const productionSettings = {
  environment: "production" as const,
  settings: { bankAccountId: "35", bankAccountName: "Checking", expenseAccountId: "77", expenseAccountName: "Miscellaneous", setBy: "admin-a@example.invalid", setAt: "2026-12-01T15:00:00Z" },
  notesFormat: ["Payee: <legal name>", "Print on check: <name>", "Address: <street, city, state ZIP>"],
  amountCeiling: "2500.00", batchesEnabled: false, writes: { enabled: true, reason: null },
  bankAccounts: [{ id: "35", name: "Checking" }, { id: "36", name: "Synthetic Savings" }],
  expenseAccounts: [{ id: "77", name: "Miscellaneous", type: "Expense" }, { id: "78", name: "Synthetic Fundraising Payouts", type: "Cost of Goods Sold" }],
};

function makeSandboxOverview(): Overview {
  const d1 = draft("syn-1001", "900101", "Synthetic Falcons Booster Store", "SYNTHETIC Falcons Boosters", "1250.00", "1175.00", "SYNTHETIC Falcons Boosters", addr("100 Example Way", "Concord", "03301"));
  const d2 = draft("syn-1002", "900102", "Synthetic Riverside PTO Spirit Wear", "SYNTHETIC Riverside PTO", "480.50", "480.50", "SYNTHETIC Riverside PTO", addr("22 Example Lane", "Manchester", "03101"));
  const d3 = draft("syn-1003", "900103", "Synthetic Hawks Hockey Store", "SYNTHETIC Hawks Hockey", "900.00", "900.00", "SYNTHETIC Hawks Hockey Assoc.", addr("7 Example Rd", "Nashua", "03060"));
  const d5 = draft("syn-1005", "900105", "Synthetic Lacrosse Store", "SYNTHETIC Lacrosse Club", "640.00", "640.00", "SYNTHETIC Lacrosse Club", addr("5 Example Ave", "Exeter", "03833"));
  const d6 = draft("syn-1006", "900106", "Synthetic Swim Team Store", "SYNTHETIC Swim Team", "200.00", "200.00", "SYNTHETIC Swim Team", addr("9 Example Pl", "Dover", "03820"));
  const approved = { approvedAt: iso(1), approvedBy: "admin-a@example.invalid" };
  return {
    source: { kind: "synthetic_fixture", label: "Synthetic fixture — invented organizations, people and addresses.", connected: false, accounts: { bankAccountName: "Checking", expenseAccountName: "Miscellaneous" } },
    environment: "sandbox",
    sandbox: { enabled: true, connected: true, reauthorizationRequired: false, disabledReasons: [], liveMode: "unavailable" },
    policy: { amountCeiling: null, batchesEnabled: true, requireWriteConfirmation: false, accountsPinned: true },
    writesEnabled: true, writesDisabledReason: null,
    candidates: [
      cand("syn-1001", "900101", d1.storeName, d1.organizationName, d1.amount, d1.payeeName, review(d1, "draft")),
      cand("syn-1002", "900102", d2.storeName, d2.organizationName, d2.amount, d2.payeeName, review(d2, "approved", { ...approved, approvedHash: "hash-syn-1002" })),
      cand("syn-1003", "900103", d3.storeName, d3.organizationName, d3.amount, d3.payeeName, review(d3, "vendor_created", {
        ...approved, approvedHash: "hash-syn-1003", vendor: { id: "V-58", displayName: d3.payeeName, createdByHub: true } })),
      cand("syn-1004", "900104", "Synthetic Chorus Fundraiser", "SYNTHETIC Chorus Parents", "310.00", "SYNTHETIC Chorus Parents", null, {
        sourceHolds: [{ code: "report_not_finalized", message: "The Chipply report is still a draft; wait for the finalized report." }] }),
      cand("syn-1005", "900105", d5.storeName, d5.organizationName, d5.amount, d5.payeeName, review(d5, "uncertain", {
        ...approved, approvedHash: "hash-syn-1005", vendor: { id: "V-61", displayName: d5.payeeName, createdByHub: true } })),
      cand("syn-1006", "900106", d6.storeName, d6.organizationName, d6.amount, d6.payeeName, review(d6, "check_created", {
        ...approved, approvedHash: "hash-syn-1006", vendor: { id: "V-60", displayName: d6.payeeName, createdByHub: true },
        check: { id: "C-1042", amount: "200.00", printStatus: "NeedToPrint" },
        events: [{ at: iso(3), by: "admin-a@example.invalid", action: "staged" }, { at: iso(1), by: "admin-a@example.invalid", action: "check_created" }] })),
      cand("syn-1007", "900107", "Synthetic Band Store (unlabeled)", "SYNTHETIC Marching Band", "150.00", "SYNTHETIC Marching Band", null, { label: null, eligible: false }),
    ],
  };
}

export const weekly: WeeklyOverview = {
  schedule: "Wednesdays 9 AM Eastern", scheduled: false, nextRun: "2026-12-16", manualRunAvailable: true, emailMode: "preview", emailNote: "preview only in development",
  settings: { includeClosedOnOrAfter: "2026-11-01", setBy: null, setAt: null },
  latest: {
    cycleDate: "2026-12-09", trigger: "manual", runBy: "admin-a@example.invalid", state: "complete", completedAt: "2026-12-09T14:00:00Z", email: null,
    result: { cycleDate: "2026-12-09", includeFrom: "2026-11-01", held: [], final: [], notMoved: [], notices: [],
      pending: [{ storeId: "hub-weekly-only", eventId: "900110", storeName: "Synthetic Soccer Club Store", organizationName: "SYNTHETIC Soccer Club",
        closedAt: "2026-12-07", payeeName: "SYNTHETIC Soccer Club", amount: "275.00", reopened: false, closeEmails: 1, finalOn: "2026-12-16" }] },
  },
  recent: [],
};
