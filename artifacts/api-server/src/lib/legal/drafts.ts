/**
 * DRAFT end-user license agreement and privacy policy for Mint Hub — development preview only.
 *
 * - Served only by the admin-only, development-only route in routes/legalDrafts.ts.
 * - Not published. The planned final paths (/terms and /privacy on the published Hub
 *   domain) do NOT exist; no public route serves this text.
 * - Statements are limited to practices verified in the code (see
 *   docs/quickbooks-production-readiness.md). Anything unverified belongs in
 *   REVIEW_CHECKLIST, never in the public text.
 * - Legal terms (governing law, warranties, liability, effective date) are intentionally
 *   absent and listed in the checklist for counsel; do not fill them in without approval.
 */

export const DRAFT_STATUS = "DRAFT — NOT PUBLISHED — FOR INTERNAL REVIEW ONLY" as const;
export const COMPANY = "Mint Printworks LLC";
export const CONTACT_EMAIL = "it@mintprintworks.com";
export const PLANNED_PATHS = { terms: "/terms", privacy: "/privacy" } as const;

export type DraftSection = { heading: string; paragraphs: string[] };
export type DraftDocument = {
  id: "eula" | "privacy";
  title: string;
  status: typeof DRAFT_STATUS;
  plannedPath: string;
  effectiveDate: null;
  sections: DraftSection[];
};
export type ChecklistItem = { id: string; topic: string; state: "unknown" | "decision_needed"; detail: string };

export const EULA_DRAFT: DraftDocument = {
  id: "eula",
  title: "Mint Hub End-User License Agreement",
  status: DRAFT_STATUS,
  plannedPath: PLANNED_PATHS.terms,
  effectiveDate: null,
  sections: [
    { heading: "Who we are", paragraphs: [
      `Mint Hub is an internal business application operated by ${COMPANY} ("Mint Printworks", "we"). These terms apply to anyone who uses Mint Hub, including when Mint Hub is connected to QuickBooks Online.`,
    ] },
    { heading: "Who may use Mint Hub", paragraphs: [
      "Mint Hub is for Mint Printworks staff whom an administrator has authorized. Access is role-based: each person sees only the areas their role allows.",
      "Connecting, verifying or disconnecting QuickBooks, and the check-review tools, are limited to administrators.",
    ] },
    { heading: "QuickBooks connections", paragraphs: [
      "Mint Hub keeps a test (sandbox) QuickBooks connection and a production QuickBooks connection completely separate. They use different settings, different stored records and different encryption keys. Disconnecting one does not affect the other.",
      "An administrator connects QuickBooks by signing in at Intuit and granting consent there. Mint Hub does not receive or store your Intuit password.",
      "The first check on a production connection reads only the company's identity and its list of accounts. It does not create, change or delete anything in QuickBooks.",
    ] },
    { heading: "Check drafts", paragraphs: [
      "Where Mint Hub prepares fundraiser checks, it prepares drafts for staff review. Any change to a draft's check details requires a written reason, is recorded with who made it and when, and clears any earlier approval, so the draft needs a fresh approval.",
      "When check creation is allowed, Mint Hub creates checks in QuickBooks only as \"Print Later\" checks. Mint Hub never prints checks, never mails them and never moves money. Printing, signing and mailing remain manual steps outside Mint Hub.",
    ] },
    { heading: "Acceptable use", paragraphs: [
      "Use Mint Hub only for Mint Printworks business. Do not try to get around access limits, share your sign-in, or use another person's account.",
    ] },
    { heading: "Ending a connection", paragraphs: [
      "An administrator can disconnect QuickBooks in Mint Hub at any time. Mint Hub then removes its stored connection and asks Intuit to revoke access. If Intuit does not confirm the revocation, Mint Hub says so, and the app can also be removed from within QuickBooks.",
    ] },
    { heading: "Privacy", paragraphs: [
      `How Mint Hub handles information is described in the Mint Hub Privacy Policy (planned at ${PLANNED_PATHS.privacy}).`,
    ] },
    { heading: "Contact", paragraphs: [
      `Questions about these terms: ${CONTACT_EMAIL}.`,
    ] },
  ],
};

export const PRIVACY_DRAFT: DraftDocument = {
  id: "privacy",
  title: "Mint Hub Privacy Policy",
  status: DRAFT_STATUS,
  plannedPath: PLANNED_PATHS.privacy,
  effectiveDate: null,
  sections: [
    { heading: "Who we are", paragraphs: [
      `This policy explains how ${COMPANY} handles information in Mint Hub, its internal business application, including its connection to QuickBooks Online.`,
    ] },
    { heading: "Who can see the information", paragraphs: [
      "Only signed-in Mint Printworks staff can use Mint Hub, and access is role-based. QuickBooks connection details, check drafts and browser-sign-in tools are limited to administrators.",
    ] },
    { heading: "Services Mint Hub connects to, and what it uses them for", paragraphs: [
      "Intuit QuickBooks Online: to connect with an administrator's consent; to confirm which company is connected (company name, legal name and country) and to read the list of accounts (name, type, subtype and whether active); and, where allowed, to find or create the vendor for a check and to create \"Print Later\" checks.",
      "Chipply, through a remote browser service (Browserbase): when an administrator consents, a remote browser opens the Chipply sign-in page so that administrator can sign in to read a fundraiser report for one specific store. Mint Hub never asks for or stores the Chipply password, and requests that sessions not be recorded and that session logs be turned off.",
      "Sign-in provider (Clerk): to sign staff in to Mint Hub.",
    ] },
    { heading: "What Mint Hub stores", paragraphs: [
      "For a QuickBooks connection: the access and refresh tokens Intuit issues (encrypted), the QuickBooks company ID, when the connection was made and renewed, and which administrator made it.",
      "For check drafts: the draft details, staff edits with their reasons, and a record of who changed or approved what, and when.",
      "For the remote browser: reference numbers, times, the administrator's consent and short summaries of results. Mint Hub does not store page contents, cookies, passwords or browser links.",
    ] },
    { heading: "What Mint Hub does not keep", paragraphs: [
      "The production connection's verification step drops account balances and account numbers, and Mint Hub does not store that verification response.",
      "Connection secrets and tokens are not displayed to staff and are not written to Mint Hub's logs.",
    ] },
    { heading: "How connection secrets are protected", paragraphs: [
      "QuickBooks tokens are encrypted before they are stored, and each encrypted token is tied to its own company connection. The test and production connections use separate encryption keys.",
      "One-time values used during sign-in at Intuit are stored only in scrambled (hashed) form, can be used once, and expire after 10 minutes.",
    ] },
    { heading: "Disconnecting and deletion", paragraphs: [
      "When an administrator disconnects QuickBooks, Mint Hub always removes its stored connection and tokens, and asks Intuit to revoke access. That revocation request is best effort; if Intuit does not confirm it, Mint Hub tells the administrator.",
      "A saved remote-browser profile has an expiry time. Mint Hub checks for expiry, and deletes an expired profile, the next time someone uses that page. It is also deleted when an administrator disconnects or turns the feature off.",
    ] },
    { heading: "Contact", paragraphs: [
      `Questions about this policy: ${CONTACT_EMAIL}.`,
    ] },
  ],
};

/** Admin-only. Unverified items stay here and must never be stated in the public text. */
export const REVIEW_CHECKLIST: ChecklistItem[] = [
  { id: "hosting-region", topic: "Hosting and data region", state: "unknown", detail: "Not verified. Visible in the Publishing tool (Advanced). Decide whether to name the hosting provider and region at all." },
  { id: "provider-retention", topic: "Provider retention (Intuit, Browserbase, Clerk, hosting)", state: "unknown", detail: "Their own retention and deletion practices are not verified; the drafts make no claim about them." },
  { id: "backups", topic: "Database backups and how long they are kept", state: "unknown", detail: "Not verified for development or production; the drafts say nothing about backups." },
  { id: "automatic-deletion", topic: "Automatic deletion", state: "unknown", detail: "No background deletion exists. Browser profiles expire on next interaction; QuickBooks tokens stay until disconnect. Decide whether a retention period is needed." },
  { id: "whole-hub-scope", topic: "Scope: QuickBooks feature vs whole Hub", state: "decision_needed", detail: "Drafts cover the QuickBooks connection and related check and browser tools. The Hub also uses Printavo, Missive, Gmail, Dropbox, Google Drive, Shippo, Resend, PrintNode, SanMar, S&S and an AI provider; decide whether the public policy must cover them." },
  { id: "production-scope", topic: "Production capabilities described", state: "decision_needed", detail: "Production is built but switched off and read-only. Vendor and Print Later check creation exist only in the sandbox today; confirm the wording before any production write path is reviewed." },
  { id: "sharing-statement", topic: "Sharing / sale of data statement", state: "decision_needed", detail: "No statement included; needs an approved business decision." },
  { id: "legal-terms", topic: "Governing law, warranties, liability, changes to terms", state: "decision_needed", detail: "Intentionally omitted from the EULA; requires counsel or owner decision." },
  { id: "effective-date", topic: "Effective date and version", state: "decision_needed", detail: "Not set. Set only when publishing is approved." },
  { id: "final-urls", topic: "Final URLs", state: "unknown", detail: "Planned /terms and /privacy on the published Hub domain. Routes do not exist and must be public (signed-out) pages when approved; a custom domain would change them." },
  { id: "intuit-forms", topic: "Intuit app profile and questionnaire", state: "unknown", detail: "Not submitted. Fill in only after the pages are published at their final URLs." },
  { id: "batch-summary-recipient", topic: "Check batch summaries", state: "decision_needed", detail: "Unchanged: still sent to info@mintprintworks.com. The legal contact (it@mintprintworks.com) is separate." },
];

export function legalDraftsPayload() {
  return { status: DRAFT_STATUS, company: COMPANY, contactEmail: CONTACT_EMAIL, published: false as const,
    documents: [EULA_DRAFT, PRIVACY_DRAFT], checklist: REVIEW_CHECKLIST };
}
