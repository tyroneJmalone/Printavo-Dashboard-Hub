---
name: QuickBooks sandbox boundaries
description: Scope limits for the development-only Intuit/QuickBooks connection (fundraiser-check groundwork).
---
The QuickBooks connection is development-only and sandbox-only. It is off unless the flag and app secrets are set. Accounting calls pass a fixed allowlist: sandbox reads plus, for Finance → Chipply Checks only, vendor create and Print Later check create (no updates/voids/deletes/sends/bill payments). A custom Intuit OAuth callback was chosen over the Replit connector.

**Why:** the user requested it on 2026-12-04. No live Intuit authorization, vendor/check/payment writes, automatic jobs, production migration or deployment are allowed. Legal and privacy text must not be invented.

**How to apply:** any production enablement, write scope or scheduled renewal is new work. It needs approved policy URLs, hosting-region verification, compliance input and a separate write-path safety review. Keep renewals serialized under the database lock, and persist a rejected-refresh flag by returning it rather than throwing, or the transaction rolls it back.

**Chipply Checks rules (user-specified 2026-12-04):** notes are the primary payee source; a verified prior check is the only fallback; deduct verified org fees but NEVER card fees; per-stage explicit approval pinned to a draft hash; stop if the approved draft changes; uncertain writes are reconciled by reading, never retried. The candidate source is a synthetic fixture until an authorized Chipply source exists — do not swap in real customer data without Tyler's approval.

**Source scope (Tyler, 2026-12-04):** QuickBooks is the only new connection. Reuse the existing Missive mirror read-only for close-email intake and source links; never change the Printavo connection or claim a Chipply integration. A close-email amount is never a payout. Sales → Chipply Stores is the future home for payee, status and check history; link to it only by the exact store id (never by name) and never create a competing store registry.

## Production connection (go-live approved 2026-12-05)
Update: Tyler approved go-live. The code gate is on and the routes are mounted everywhere, but the connection only enables in the published Hub, so development can never touch the real books. Production scope is READ-ONLY (connect, verify, disconnect). OAuth endpoints come from Intuit's discovery document, and failed calls keep the intuit_tid. The Intuit questionnaire answers depend on these: on-demand calls only, no webhooks, CDC or AI, and QuickBooks data shown only to admins.
**How to apply:** any production write (checks/vendors) or any scheduled call needs a new review, and would contradict the submitted Intuit answers until they're updated.
Earlier state (history):
Production lives beside the sandbox, never inside it: separate routes, cookie, storage prefix, env vars, token key (no SESSION_SECRET fallback) and HKDF context. It is locked by a code constant that only a reviewed change may flip, plus published-only enablement, while the routes are mounted dev-only.
**Why:** Tyler wanted reviewable Intuit production readiness without anything live, and approval must come first.
**How to apply:** do not flip the code gate or mount it in production without Tyler's explicit approval after review. Keep the first live step to GET CompanyInfo + Account metadata, and keep policy/terms/region "unknown" until he confirms them.

## Legal drafts (EULA/privacy, 2026-12-05)
Public legal text may state only code-verified practices. Unverified items (region, provider retention, backups, whole-Hub scope, legal terms) stay in the admin checklist. Contact is it@; batch summaries stay info@. Drafts are dev/admin-only and compiled out of the published bundle.
**Why:** Tyler forbade invented compliance facts and placeholder policies.
**How to apply:** re-run the production-bundle marker check after touching the preview, and never add /terms or /privacy public routes without approval.
Update 2026-12-05: Tyler approved the pages. Scope is QuickBooks ONLY (no Browserbase/Chipply pilot or other Hub services). "We do not sell or share data" is an approved statement. The public text lives in the hub front end; the review checklist stays dev/admin-only. Legal terms are still undecided; the effective date is December 5, 2026.

## Chipply Checks on the real file (approved 2026-12-05)
Tyler authorized real-file Chipply checks (admins only, $2,500 per-check ceiling, batches off, accounts chosen from the live list) behind a separate published-only writes switch, but did NOT authorize turning that switch on. Writes are limited to vendor create + Print Later check create, each with a second, expiring confirmation; unclear results are reconciled by reading only. Unknown money data (missing fees, malformed QuickBooks reads) must hold, never default to zero/absent.
**Why:** the submitted Intuit answers describe a read-only integration, and a wrong check is real money.
**How to apply:** never set the writes switch yourself; revise the Intuit answers first. Link stores by exact id only; a close-email amount is never a payout.

**Intended accounts (Tyler, 2026-12-11):** bank = "Operating" (the checking account); expense = "Fundraising" (a Cost of Goods Sold account). Still chosen once from the live list in settings, never auto-picked.
**Dev real-store testing:** the dev workspace uses only the synthetic fixture; testing a real store (e.g. Reeds Ferry School Winter, Sales ID 707925) in dev needs Tyler's explicit approval to use real data there.

**Update 2026-12-11:** Tyler said to consider the Intuit app answers corrected for check writes. The production writes switch and the batch switch remain his to flip; never set them yourself.

**Weekly cycle decisions (Tyler, 2026-12-11):** the batch runs Wednesdays at 8 AM Eastern, and stores are finalized the following Wednesday. "Final" means ready for his approval; checks are never created automatically. Each run emails info@ with Store, Organization, Date Closed, Payee and Amount, in three sections: Held for error, Pending 1-week pause, Final. Payee source is the Account Summary's "PROFIT CHECK:" notes, otherwise an earlier QuickBooks check.

## Weekly Chipply check cycle (Dec 11, 2026)
- Runs only in the published Hub (Wed 8 AM Eastern, no catch-up, once per day); real email needs CHIPPLY_CHECKS_WEEKLY_EMAIL=true — Tyler flips it, never the agent.
- Final requires an unchanged fingerprint (amount + payee + print-on name + address + latest close-email id) across a full 7-day pause; any change restarts the pause. "accounts_missing" is a run-level notice, not a per-store hold.
- **Why:** Tyler: "Final means ready for approval"; reopened stores must never slip through on old figures.
- **How to apply:** any new field that affects payout or payee must be added to the fingerprint, or a change to it won't restart the pause.

**Update 2026-12-13 (Tyler asked):** the production writes switch is now an admin toggle in Settings → QuickBooks (app_settings, audited); env CHIPPLY_CHECKS_PRODUCTION_WRITES=false forces off, =true still forces on. The agent still never flips it.
