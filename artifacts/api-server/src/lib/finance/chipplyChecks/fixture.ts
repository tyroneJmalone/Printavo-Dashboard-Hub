import type { CandidateSource, ChipplyCheckCandidate } from "./types";

/**
 * SYNTHETIC FIXTURE — not real customer data.
 *
 * No authorized Chipply source for store-close labels, finalized reports, notes
 * or prior checks is connected to the Hub, so this explicit mock stands in.
 * Every organization, person and address below is invented; addresses use the
 * fictional "Example" street names. The page labels this source as synthetic.
 */
const link = (label: string, slug: string) => ({ label, url: `https://example.invalid/synthetic/${slug}` });
const addr = (line1: string, city: string, state: string, postalCode: string) => ({ line1, line2: null, city, state, postalCode });

export const SYNTHETIC_CANDIDATES: ChipplyCheckCandidate[] = [
  {
    storeId: "syn-1001", eventId: "900101", storeName: "Synthetic Falcons Booster Store", organizationName: "SYNTHETIC Falcons Boosters",
    closedAt: "2026-11-20", label: "check_ready", labeledBy: "fixture", chipplyStoreId: null,
    report: { status: "finalized", finalizedAt: "2026-11-22", fundraisingTotal: "1250.00",
      orgFees: [{ description: "League registration fee", amount: "75.00", verified: true }], cardFees: "41.30", url: link("Report", "900101-report").url },
    notes: { payeeName: "SYNTHETIC Falcons Boosters", printOnCheckName: "SYNTHETIC Falcons Boosters",
      mailingAddress: addr("100 Example Way", "Concord", "NH", "03301"), sourceUrl: link("Notes", "900101-notes").url },
    priorChecks: [], recordedPayout: null,
    sourceLinks: [link("Finalized report", "900101-report"), link("Store notes", "900101-notes")],
  },
  {
    storeId: "syn-1002", eventId: "900102", storeName: "Synthetic Riverside PTO Spirit Wear", organizationName: "SYNTHETIC Riverside PTO",
    closedAt: "2026-11-18", label: "check_ready", labeledBy: "fixture", chipplyStoreId: null,
    report: { status: "finalized", finalizedAt: "2026-11-19", fundraisingTotal: "480.50", orgFees: [], cardFees: "15.10", url: link("Report", "900102-report").url },
    notes: { payeeName: null, printOnCheckName: null, mailingAddress: null, sourceUrl: link("Notes", "900102-notes").url },
    priorChecks: [{ payeeName: "SYNTHETIC Riverside PTO", printOnCheckName: "SYNTHETIC Riverside PTO",
      mailingAddress: addr("22 Example Lane", "Manchester", "NH", "03101"), verified: true, date: "2025-11-02", reference: "Synthetic prior check 5501" }],
    recordedPayout: null,
    sourceLinks: [link("Finalized report", "900102-report"), link("Prior check record", "900102-prior")],
  },
  {
    storeId: "syn-1003", eventId: "900103", storeName: "Synthetic Hawks Hockey Store", organizationName: "SYNTHETIC Hawks Hockey",
    closedAt: "2026-11-15", label: "check_ready", labeledBy: "fixture", chipplyStoreId: null,
    report: { status: "finalized", finalizedAt: "2026-11-16", fundraisingTotal: "900.00", orgFees: [], cardFees: "28.00", url: link("Report", "900103-report").url },
    notes: { payeeName: "SYNTHETIC Hawks Hockey Assoc.", printOnCheckName: "SYNTHETIC Hawks Hockey Assoc.",
      mailingAddress: addr("7 Example Rd", "Nashua", "NH", "03060"), sourceUrl: link("Notes", "900103-notes").url },
    priorChecks: [{ payeeName: "SYNTHETIC Hawks Hockey", printOnCheckName: "SYNTHETIC Hawks Hockey",
      mailingAddress: addr("PO Box 12 Example", "Nashua", "NH", "03061"), verified: true, date: "2025-03-01", reference: "Synthetic prior check 4410" }],
    recordedPayout: null,
    sourceLinks: [link("Finalized report", "900103-report"), link("Store notes", "900103-notes"), link("Prior check record", "900103-prior")],
  },
  {
    storeId: "syn-1004", eventId: "900104", storeName: "Synthetic Chorus Fundraiser", organizationName: "SYNTHETIC Chorus Parents",
    closedAt: "2026-11-25", label: "check_ready", labeledBy: "fixture", chipplyStoreId: null,
    report: { status: "draft", finalizedAt: null, fundraisingTotal: "310.00", orgFees: [], cardFees: "9.70", url: link("Report", "900104-report").url },
    notes: { payeeName: "SYNTHETIC Chorus Parents", printOnCheckName: null, mailingAddress: addr("3 Example Ct", "Keene", "NH", "03431"), sourceUrl: link("Notes", "900104-notes").url },
    priorChecks: [], recordedPayout: null, sourceLinks: [link("Draft report", "900104-report")],
  },
  {
    storeId: "syn-1005", eventId: "900105", storeName: "Synthetic Lacrosse Store", organizationName: "SYNTHETIC Lacrosse Club",
    closedAt: "2026-11-10", label: "check_ready", labeledBy: "fixture", chipplyStoreId: null,
    report: { status: "finalized", finalizedAt: "2026-11-11", fundraisingTotal: "640.00", orgFees: [], cardFees: "20.00", url: link("Report", "900105-report").url },
    notes: { payeeName: null, printOnCheckName: null, mailingAddress: null, sourceUrl: null },
    priorChecks: [], recordedPayout: null, sourceLinks: [link("Finalized report", "900105-report")],
  },
  {
    storeId: "syn-1006", eventId: "900106", storeName: "Synthetic Swim Team Store", organizationName: "SYNTHETIC Swim Team",
    closedAt: "2026-10-30", label: "check_ready", labeledBy: "fixture", chipplyStoreId: null,
    report: { status: "finalized", finalizedAt: "2026-10-31", fundraisingTotal: "200.00", orgFees: [], cardFees: "6.00", url: link("Report", "900106-report").url },
    notes: { payeeName: "SYNTHETIC Swim Team", printOnCheckName: "SYNTHETIC Swim Team", mailingAddress: addr("9 Example Pl", "Dover", "NH", "03820"), sourceUrl: link("Notes", "900106-notes").url },
    priorChecks: [], recordedPayout: { reference: "Synthetic payout record SP-77" },
    sourceLinks: [link("Finalized report", "900106-report"), link("Payout record", "900106-payout")],
  },
  {
    storeId: "syn-1007", eventId: "900107", storeName: "Synthetic Band Store (unlabeled)", organizationName: "SYNTHETIC Marching Band",
    closedAt: "2026-11-28", label: null, labeledBy: null, chipplyStoreId: null,
    report: { status: "finalized", finalizedAt: "2026-11-29", fundraisingTotal: "150.00", orgFees: [], cardFees: "4.50", url: link("Report", "900107-report").url },
    notes: { payeeName: "SYNTHETIC Marching Band", printOnCheckName: "SYNTHETIC Marching Band", mailingAddress: addr("11 Example St", "Salem", "NH", "03079"), sourceUrl: link("Notes", "900107-notes").url },
    priorChecks: [], recordedPayout: null, sourceLinks: [link("Finalized report", "900107-report")],
  },
];

export function createSyntheticSource(env: Record<string, string | undefined> = process.env,
  candidates: ChipplyCheckCandidate[] = SYNTHETIC_CANDIDATES): CandidateSource {
  return {
    describe: () => ({
      kind: "synthetic_fixture",
      label: "Synthetic fixture — no Chipply source is connected; all organizations, people and addresses are invented",
      connected: false,
      accounts: {
        bankAccountName: env.CHIPPLY_CHECKS_SANDBOX_BANK_ACCOUNT || "Checking",
        expenseAccountName: env.CHIPPLY_CHECKS_SANDBOX_EXPENSE_ACCOUNT || "Miscellaneous",
      },
    }),
    async listCandidates() { return structuredClone(candidates); },
  };
}
