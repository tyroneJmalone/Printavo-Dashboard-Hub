/**
 * Approved public EULA and privacy policy for Mint Hub's QuickBooks connection.
 *
 * Approved by Tyler on 2026-12-05. Decisions: the scope is QuickBooks only, and
 * Mint Printworks does not sell or share data.
 * Served signed-out at /terms and /privacy, but only once the Hub is published. Publishing is a separate approval.
 * Every statement must match verified code behaviour (docs/quickbooks-production-readiness.md).
 * Unverified items (hosting region, provider retention, backups, governing law, warranties,
 * liability) are deliberately NOT stated here. They stay in the admin-only checklist on the API.
 */

export const COMPANY = "Mint Printworks LLC";
export const CONTACT_EMAIL = "it@mintprintworks.com";
/** Set only when Tyler approves publishing. Null means no date is shown. */
export const EFFECTIVE_DATE: string | null = "December 5, 2026";

export type PolicySection = { heading: string; paragraphs: string[] };
export type PolicyDocument = { id: "terms" | "privacy"; path: "/terms" | "/privacy"; title: string; sections: PolicySection[] };

export const TERMS: PolicyDocument = {
  id: "terms",
  path: "/terms",
  title: "Mint Hub End-User License Agreement",
  sections: [
    { heading: "Who we are", paragraphs: [
      `Mint Hub is an internal business application operated by ${COMPANY} ("Mint Printworks", "we"). These terms apply to anyone who uses Mint Hub's connection to QuickBooks Online.`,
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
      "How Mint Hub handles QuickBooks information is described in the Mint Hub Privacy Policy at /privacy.",
    ] },
    { heading: "Contact", paragraphs: [`Questions about these terms: ${CONTACT_EMAIL}.`] },
  ],
};

export const PRIVACY: PolicyDocument = {
  id: "privacy",
  path: "/privacy",
  title: "Mint Hub Privacy Policy",
  sections: [
    { heading: "Who we are and what this covers", paragraphs: [
      `This policy explains how ${COMPANY} handles information in Mint Hub, its internal business application, when Mint Hub is connected to QuickBooks Online.`,
    ] },
    { heading: "Who can see the information", paragraphs: [
      "Only signed-in Mint Printworks staff can use Mint Hub, and access is role-based. QuickBooks connection details and check drafts are limited to administrators.",
    ] },
    { heading: "What Mint Hub uses QuickBooks for", paragraphs: [
      "Connecting, with an administrator's consent given at Intuit.",
      "Confirming which company is connected (company name, legal name and country), and reading the list of accounts (name, type, subtype and whether active).",
      "Where allowed, finding or creating the vendor for a check, and creating \"Print Later\" checks. Mint Hub never prints checks, mails them or moves money.",
    ] },
    { heading: "What Mint Hub stores", paragraphs: [
      "For a QuickBooks connection: the access and refresh tokens Intuit issues (encrypted), the QuickBooks company ID, when the connection was made and renewed, and which administrator made it.",
      "For check drafts: the draft details, staff edits with their reasons, and a record of who changed or approved what, and when.",
    ] },
    { heading: "What Mint Hub does not keep", paragraphs: [
      "The production connection's verification step drops account balances and account numbers, and Mint Hub does not store that verification response.",
      "Connection secrets and tokens are not displayed to staff and are not written to Mint Hub's logs.",
    ] },
    { heading: "How connection secrets are protected", paragraphs: [
      "QuickBooks tokens are encrypted before they are stored, and each encrypted token is tied to its own company connection. The test and production connections use separate encryption keys.",
      "One-time values used during sign-in at Intuit are stored only in scrambled (hashed) form, can be used once, and expire after 10 minutes.",
    ] },
    { heading: "Selling and sharing", paragraphs: [
      "Mint Printworks does not sell or share the data Mint Hub receives from QuickBooks.",
    ] },
    { heading: "Disconnecting and deletion", paragraphs: [
      "When an administrator disconnects QuickBooks, Mint Hub always removes its stored connection and tokens, and asks Intuit to revoke access. That revocation request is best effort; if Intuit does not confirm it, Mint Hub tells the administrator.",
    ] },
    { heading: "Contact", paragraphs: [`Questions about this policy: ${CONTACT_EMAIL}.`] },
  ],
};

export const POLICIES = [TERMS, PRIVACY] as const;
