/**
 * Admin-only review checklist for Mint Hub's public legal pages (development only).
 *
 * The approved public text now lives in the Hub front end (artifacts/hub/src/legal/publicPolicies.ts) and is served
 * signed-out at /terms and /privacy. Tyler approved it on 2026-12-05 with a QuickBooks-only scope and the decision
 * that Mint Printworks does not sell or share data.
 * This checklist holds only items that are unverified or undecided. It must never become public, and none of these
 * items may be stated on the public pages until confirmed.
 */

export const COMPANY = "Mint Printworks LLC";
export const CONTACT_EMAIL = "it@mintprintworks.com";
export const PUBLIC_PATHS = { terms: "/terms", privacy: "/privacy" } as const;

export type ChecklistItem = { id: string; topic: string; state: "unknown" | "decision_needed" | "resolved"; detail: string };

export const REVIEW_CHECKLIST: ChecklistItem[] = [
  { id: "publish", topic: "Publishing the pages", state: "decision_needed", detail: "Built but not published. /terms and /privacy go live only when the Hub is published, which needs its own approval." },
  { id: "effective-date", topic: "Effective date", state: "resolved", detail: "December 5, 2026 (Tyler, 2026-12-05). Shown on /terms and /privacy." },
  { id: "legal-terms", topic: "Governing law, warranties, liability, changes to terms", state: "decision_needed", detail: "Intentionally not in the EULA. Add only with counsel or owner approval." },
  { id: "hosting-region", topic: "Hosting and data region", state: "unknown", detail: "Not verified (Publishing tool → Advanced). Not stated publicly." },
  { id: "provider-retention", topic: "Provider retention (Intuit, Clerk, hosting)", state: "unknown", detail: "Their own retention and deletion practices are not verified; the pages make no claim about them." },
  { id: "backups", topic: "Database backups and how long they are kept", state: "unknown", detail: "Not verified; the pages say nothing about backups." },
  { id: "automatic-deletion", topic: "Retention period", state: "decision_needed", detail: "No automatic deletion exists: QuickBooks tokens stay until disconnect. Decide whether a retention period is needed." },
  { id: "production-scope", topic: "Production capabilities described", state: "decision_needed", detail: "Production go-live approved 2026-12-05; read-only (connect, verify, disconnect). Vendor and Print Later check creation exist only in the sandbox today; the pages describe them as 'where allowed'." },
  { id: "intuit-forms", topic: "Intuit app profile and questionnaire", state: "unknown", detail: "Not submitted. Fill in only after the pages are live at their final URLs." },
  { id: "final-urls", topic: "Final URLs", state: "unknown", detail: "Planned https://MintHub.replit.app/terms and /privacy. A custom domain would change them." },
  { id: "whole-hub-scope", topic: "Scope", state: "resolved", detail: "Tyler (2026-12-05): the public policy covers QuickBooks only. The Browserbase/Chipply pilot and other Hub services are out of scope." },
  { id: "sharing-statement", topic: "Selling and sharing", state: "resolved", detail: "Tyler (2026-12-05): Mint Printworks does not sell or share data. Stated as covering QuickBooks data." },
  { id: "batch-summary-recipient", topic: "Check batch summaries", state: "resolved", detail: "Unchanged: still sent to info@mintprintworks.com. The legal contact (it@mintprintworks.com) is separate." },
];

export function legalReviewPayload() {
  return { company: COMPANY, contactEmail: CONTACT_EMAIL, publicPaths: PUBLIC_PATHS, published: false as const, checklist: REVIEW_CHECKLIST };
}
