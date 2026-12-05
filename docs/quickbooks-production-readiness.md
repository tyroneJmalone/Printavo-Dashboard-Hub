# QuickBooks production connection: readiness handoff (DEV-ONLY)

> **DEV-ONLY. Prepared 2026-12-05 for review.** This code is not published, not pushed and not enabled anywhere.
> No Intuit credentials exist for it, no OAuth call has been made, no company is connected, and nothing has been
> submitted to Intuit. The proposed URLs below do **not** work today. Every item marked *Unknown* stays unknown
> until Tyler confirms it.

## 1. What exists now (development workspace only)

| Piece | Where | State |
|---|---|---|
| Production connection logic | `artifacts/api-server/src/lib/quickbooks/production.ts` | Built; off |
| Admin-only routes | `artifacts/api-server/src/routes/quickbooksProduction.ts` | Mounted **only in development**; every action answers "disabled" |
| Settings screen | Settings → Connections → "QuickBooks (production · review)" | Development preview only; buttons disabled |
| Synthetic tests | `artifacts/api-server/test-quickbooks-production.mjs` (16 tests) | Passing |

The existing sandbox connection, the Chipply Checks sandbox workflow and the Fuel Summer no-click diagnostic have
not changed in behavior (sandbox 13/13, Chipply Checks 42/42 and report-browser 55/55 tests still pass).

### Why it cannot turn on (four separate locks, all must open)
1. **Code gate:** `PRODUCTION_CONNECTION_REVIEWED = false` in `production.ts`. No setting can override it. Only a
   reviewed code change after Tyler's approval can flip it.
2. **Published-only:** the connection enables only when `REPLIT_DEPLOYMENT=1` (the published Hub).
3. **Mounted dev-only:** the routes are currently mounted only when `REPLIT_DEPLOYMENT !== "1"`. Because 2 and 3
   contradict each other, the connection cannot enable anywhere until the mount guard is changed in a reviewed change.
4. **Own settings:** `QUICKBOOKS_PRODUCTION_ENABLED=true`, production client ID and secret (must differ from the
   sandbox ID), a dedicated `QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY` (32+ characters, no fallback, must not reuse
   the sandbox or session key) and an explicit `QUICKBOOKS_PRODUCTION_REDIRECT_URI` on the published host. Dev
   (`*.replit.dev`), local and IP hosts are refused. None of these settings exist today.

When disabled: connect, callback and verify refuse, no cookie is set, no pending authorization is consumed and no
outbound request is made (each of these is covered by a test).

## 2. Proposed public URLs (proposed only, not live)

Published host, confirmed via Replit's deployment service on 2026-12-05: **https://MintHub.replit.app**
(public, VM deployment, no custom domain). If a custom domain is added later, these URLs must change to match it.

| Purpose | Proposed URL | Method | Notes |
|---|---|---|---|
| Launch | `https://MintHub.replit.app/` | Browser | The Hub home page (sign-in required). No separate launch page exists. |
| Connect / settings screen | `https://MintHub.replit.app/settings?group=connections&section=quickbooks` | Browser | Admin only |
| Connect (starts Intuit) | `https://MintHub.replit.app/api/auth/quickbooks/connect` | POST | Admin only; returns the Intuit authorize link |
| Reconnect | Same as Connect | POST | Shown as "Reconnect QuickBooks" when connected or when Intuit rejected the saved authorization |
| **Redirect URI (callback)** | `https://MintHub.replit.app/api/auth/quickbooks/callback` | GET | Register this exact value at Intuit (production keys) |
| Disconnect | `https://MintHub.replit.app/api/auth/quickbooks/disconnect` | POST | Admin only; revokes at Intuit, always removes locally |
| Status | `https://MintHub.replit.app/api/auth/quickbooks/status` | GET | Admin only |
| First verification | `https://MintHub.replit.app/api/auth/quickbooks/verify` | POST | Admin only; read-only (section 5) |

Intuit's "Disconnect URL" field generally expects a page a user can open in a browser. The disconnect route is a
POST from the settings screen, so the settings screen URL above is the proposed page for that field. This is
unconfirmed against Intuit's current form and should be checked when filling it in.

Development sandbox routes (unchanged, never published): `/api/auth/quickbooks-sandbox/{status,connect,callback,verify,disconnect}`.

## 3. What must be deployed to make those URLs real

All of the following, in order, each only after Tyler's explicit approval:
1. Close the gaps in section 6 (policy and terms URLs, hosting region, compliance answers).
2. Create Intuit **production** app keys and register the exact redirect URI from section 2.
3. A reviewed code change that (a) sets `PRODUCTION_CONNECTION_REVIEWED = true` and (b) mounts the production router
   in the published Hub (currently dev-only in `routes/index.ts`). The sandbox mount guard stays as it is.
4. Production secrets set only in the published environment: `QUICKBOOKS_PRODUCTION_ENABLED`,
   `QUICKBOOKS_PRODUCTION_CLIENT_ID`, `QUICKBOOKS_PRODUCTION_CLIENT_SECRET`, `QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY`,
   `QUICKBOOKS_PRODUCTION_REDIRECT_URI`.
5. Show the settings section in the published Hub (it is currently development-only in `settingsNavigation.ts`).
6. Publish. No database schema change is needed: it uses the existing `app_settings` table under its own keys.
7. First live connection and the read-only verification, done by Tyler as admin.

## 4. How production and sandbox stay separate

| | Sandbox (dev) | Production (proposed) |
|---|---|---|
| Routes | `/api/auth/quickbooks-sandbox/*` | `/api/auth/quickbooks/*` |
| Browser-binding cookie | `hub_qb_sandbox_bind` | `hub_qb_prod_bind` (scoped to its own callback path) |
| Storage keys (`app_settings`) | `quickbooks_sandbox_development_*` | `quickbooks_production_*` |
| App keys | `QUICKBOOKS_SANDBOX_*` | `QUICKBOOKS_PRODUCTION_*` (same client ID refused) |
| Token encryption key | `QUICKBOOKS_TOKEN_ENCRYPTION_KEY` or `SESSION_SECRET` | `QUICKBOOKS_PRODUCTION_TOKEN_ENCRYPTION_KEY` only |
| Key-derivation context | `hub-quickbooks-sandbox` | `hub-quickbooks-production` |
| Accounting host | `sandbox-quickbooks.api.intuit.com` | `quickbooks.api.intuit.com` |
| Where it can run | Development only | Published only (after review) |
| Writes | Sandbox Chipply Checks allowlist | **None** |

Tests show that a sandbox-sealed token cannot be opened as production, that a sandbox record placed in the
production store is refused as "not connected", that each side's callback address is rejected by the other's
settings, and that disconnecting production leaves the sandbox untouched.

## 5. Credentials, tokens and logs

- Tokens are sealed with AES-256-GCM, bound to the company ID, before storage. Raw tokens are never stored.
- The OAuth `state` and browser binding are stored only as hashes. They are single-use and expire after 10 minutes.
  The callback must come from the same admin in the same browser.
- Status responses never contain tokens. The company ID is masked to its last 4 digits.
- Logs record only fixed messages and error codes. A test runs a full synthetic connect → callback → verify →
  disconnect and confirms that no token, authorization code, client value, encryption key, company ID or state value
  appears in any log line.
- Responses are `no-store` and the callback sends `Referrer-Policy: no-referrer`.

### First live verification (read-only)
Exactly two GET requests, both enforced by an allowlist that refuses everything else (POST, other entities, the
sandbox host, another company ID):
1. `CompanyInfo` returns the company name, legal name and country.
2. `select * from Account` returns ID, name, type, subtype, classification and active flag. Balances and account
   numbers are dropped before the response.

Nothing from this check is stored. The production service has no write or generic request method (a test confirms
its exposed methods). Note: Intuit's `com.intuit.quickbooks.accounting` scope itself allows writes, so read-only is
enforced by this code, not by Intuit. Any future write path (checks, vendors) needs its own separate review.

## 6. Gaps: unknown until confirmed

| Item | State |
|---|---|
| Privacy policy URL | Built at `/privacy` (approved 2026-12-05); live only after publishing. |
| End-user license agreement / terms URL | Built at `/terms` (approved 2026-12-05); live only after publishing. |
| Hosting / data region | **Unknown.** Not visible to the agent. Check the Publishing tool (Advanced). The region is fixed at first publish. |
| Intuit compliance questionnaire answers | **Unknown.** Not drafted or submitted. |
| Intuit production app keys | **Unknown.** Not set anywhere. |
| Redirect URI registered at Intuit | **Unknown.** Not confirmed. |
| Custom domain plans | **Unknown.** If one is added, every URL in section 2 changes. |

## 7. Explicitly not done
No live credentials, no OAuth calls, no company connection, no check or vendor writes, no publish, no push, no
Intuit questionnaire submission, no legal or policy text. The Fuel Summer no-click result-row diagnostic is untouched
and still loaded in development.

## 8. Draft EULA and privacy policy (DEV-ONLY preview, added 2026-12-05)

- **Status:** clearly marked drafts for Mint Printworks LLC, contact it@mintprintworks.com. Not published.
  Check batch summaries still go to info@mintprintworks.com (unchanged).
- **Where the text lives:** `artifacts/api-server/src/lib/legal/drafts.ts`, along with the admin review checklist of
  unverified items. Legal terms (governing law, warranties, liability, effective date) are intentionally absent.
- **How Tyler opens it:** sign in to the development Hub preview as an admin, then go to Settings → General →
  "Legal drafts (preview)" (`/settings?group=general&section=legal-drafts`). It has three tabs: EULA, privacy policy
  and the admin checklist.
- **Why it can't be viewed signed out or ship:**
  - The API route `/api/legal-drafts` sits behind sign-in (signed-out requests get 401) and is admin-only (403 for
    other staff).
  - The route is mounted only when not published and not in production mode.
  - The front end holds none of the text. The preview screen and its menu entry are compiled out of the production
    build.
  - `node artifacts/api-server/test-legal-drafts.mjs` builds the Hub in production mode and confirms 0 draft markers
    in the bundle. It also runs 8 synthetic tests (draft marking, admin-only access, no mount in production, and no
    unverified claims in the public text).
  - The draft text does exist in the server's compiled code, but no route serves it in production.
- **Planned final URLs:** `/terms` and `/privacy` on the published Hub domain. Neither route exists. Making them real
  needs approval, public (signed-out) pages, an effective date and publishing.

## 9. Public pages approved and built (2026-12-05, not published)

Tyler approved the pages and made two decisions:
- The public policy covers **QuickBooks only**. The Browserbase/Chipply pilot and other Hub services are left out.
- Mint Printworks **does not sell or share data**. The privacy page states this for QuickBooks data.

- **Text:** `artifacts/hub/src/legal/publicPolicies.ts` is the single source for both the public pages and the admin
  review screen.
- **Public pages:** `/terms` and `/privacy` in the Hub front end. They sit outside the sign-in gate, make no API
  calls, and show no draft marking. The effective date is not set, so no date is shown.
- **Live URLs once published:** https://MintHub.replit.app/terms and https://MintHub.replit.app/privacy. They are
  **not live yet**, because the Hub hasn't been published since the change.
- **Admin review screen:** Settings → General → "Legal pages (review)", development only. The admin checklist comes
  from a dev-only admin API, and none of it is in the published bundle.
- **Check:** `node artifacts/api-server/test-legal-drafts.mjs` runs 11 synthetic tests, then builds the Hub in
  production mode. It confirms the public pages ship and the review screen and checklist do not.
- **Still open** (in the checklist):
  - effective date;
  - governing law, warranties and liability;
  - hosting region;
  - provider retention and backups;
  - retention period;
  - publishing;
  - Intuit forms.

## 10. OAuth discovery document (added 2026-12-05)

Tyler chose to add discovery support so the Intuit questionnaire answer "Yes, we use the discovery document" is true.
- **What it does:** the **production** connection now reads Intuit's public discovery document,
  `https://developer.api.intuit.com/.well-known/openid_configuration`. It takes the sign-in, token and revoke addresses
  from that document instead of from addresses typed into the code.
- **When it runs:** only when the connection is enabled. The current disabled state never fetches it. It runs before
  any sign-in state is stored.
- **Caching:** the document is cached for 24 hours.
- **Fails closed:**
  - If the document can't be read, connect stops with "discovery_failed".
  - If any address isn't plain HTTPS on intuit.com, connect stops the same way and nothing is sent.
  - Disconnect still removes the local connection; revocation is then reported as not confirmed.
- **Unchanged:** the sandbox (test) connection still uses its fixed addresses.
- **Tests:** 21/21 production tests pass, using fake responses only. No request went to Intuit.

## 11. intuit_tid capture and in-app support contact (added 2026-12-05)

Tyler chose both so the Intuit questionnaire answers "Yes" are true once the Hub is published.
- **intuit_tid:** when any production Intuit request fails (discovery, token, revoke, company info, accounts), the
  Hub saves the response's `intuit_tid` with the time, the step and the HTTP status.
  - The newest 10 are kept, under their own `app_settings` key. No schema change is needed.
  - Response bodies, tokens, company data and URLs are never stored.
  - Odd-looking ID values are dropped, and a failure to save never breaks the QuickBooks action.
  - Admins see the list under "Recent Intuit errors" on the QuickBooks production settings card.
- **Support contact:** the same card shows "Need help with the QuickBooks connection? Contact it@mintprintworks.com",
  with links to /terms and /privacy.
- **Tests:** 24/24 production tests pass, using fake responses only.

## 12. Go-live approved (2026-12-05)

Tyler finished Intuit's questionnaire, received the production keys and approved go-live. The changes:
- **Keys:** the production Client ID, Client Secret and token encryption key were saved by Tyler as secrets through
  the secure form. The agent checked their shape only, never their values.
- **Settings for the published app only:** `QUICKBOOKS_PRODUCTION_ENABLED=true` and
  `QUICKBOOKS_PRODUCTION_REDIRECT_URI=https://minthub.replit.app/api/auth/quickbooks/callback`.
- **Code gate:** `PRODUCTION_CONNECTION_REVIEWED = true`. The production routes are now mounted everywhere.
- **Settings screen:** Settings → Connections → "QuickBooks" now ships in the published build, admins only.
- **Development stays off:** the development workspace always reports "Runs only in the published Hub", so it
  cannot connect to the real books.
- **Legal pages:** effective date set to December 5, 2026 on /terms and /privacy.
- **Scope:** still read-only (connect, verify company and accounts, disconnect). Production check or vendor writes
  need their own review.
- **Remaining for Tyler:**
  1. Confirm the redirect URI is saved under Intuit's Production settings.
  2. Publish.
  3. Connect and verify as an admin on the live Hub.

Sections 1–3 and 6 above describe the earlier "off" state and are kept as history.

## 13. Chipply Checks on the real QuickBooks file (built 2026-12-05, writes OFF)

Tyler approved making Finance → Chipply Checks work against the real company with these defaults: admins only, a
$2,500 per-check limit, batches off, accounts picked from the live list, and a list of the Intuit answers this changes.

**What is live after publishing (read-only until the switch is turned on):**
- Finance → Chipply Checks appears in the published Hub for admins only.
- Candidates come from Sales → Chipply Stores, linked by exact store id. A close-email amount is never a payout.
  Missing information is a hold. The synthetic test stores stay in the development workspace only.
- Each store's Notes field supplies the check details, one labeled line each:
  `Check status: ready`, `Check payee:`, `Print on check:` (optional), `Mail check to: street, [unit,] city, ST ZIP`,
  `Report finalized: <date>`, `Org fee verified: <amount>`. Two different values for the same label count as missing.
  The only fallback is a verified prior Hub check for the same Printavo customer.
- Organization fees are deducted only when the "Org fee verified" amount matches the store's fee exactly. Card fees
  are never deducted. A missing, unreadable or negative organization fee holds the draft (no amount is shown); only an
  explicit 0 means "no fee".
- If QuickBooks answers a safety lookup (vendor, open bills, checks, bill payments) with a damaged or incomplete
  response, the Hub treats it as a failed read and writes nothing.
- **Record-level checks (added 2026-12-05):** a single open bill or payment record whose balance, amount, vendor or
  payee cannot be read with confidence holds the draft ("cannot verify") instead of being skipped. Records that are
  clearly about other vendors still pass. The duplicate-check search for this store's Hub marker now looks across all
  payees, so a check written earlier to a different payee still blocks a new one even if Hub records were lost.

**What a write needs (all of these, every time):**
1. The published Hub (`REPLIT_DEPLOYMENT=1`) **and** `CHIPPLY_CHECKS_PRODUCTION_WRITES=true`. This is a separate
   switch from the read-only connection, and it is **OFF**. Development can never write to the real books.
2. A bank and expense account chosen on the page from the company's live account list. The Hub stores both by
   QuickBooks id; if either later resolves to a different account, the draft is held.
3. An amount at or under the limit (`CHIPPLY_CHECKS_PRODUCTION_MAX_CHECK`, default 2500.00). Larger payouts are held.
4. An admin approval tied to the exact draft, then a **second confirmation** for each write (vendor, then check).
   The confirmation names the company, payee, amount and accounts, works once, and expires after 2 minutes.
5. A fresh read of QuickBooks just before the check is written. If a check carrying this store's Hub marker already
   exists, nothing is written.

**What the Hub can send to QuickBooks:** create a vendor, and create a Print Later check. Nothing else: no updates,
voids, deletes, bill payments, printing or sending. Every other request is refused before it leaves the Hub. Any
result the Hub cannot confirm (timeout, server error) locks that store; it is cleared only by reading QuickBooks
("Reconcile"), never by sending again. The lock is saved **before** each request leaves the Hub, so a crash or
restart mid-write still leaves the store locked; while locked, draft edits, re-staging, approval, confirmation and
both writes are refused. Reconcile adopts a record it finds; if it finds nothing, the store stays locked, because
absence is not proof the request failed. Each write records who approved, who confirmed, the company, the result id and
Intuit's intuit_tid. Batches stay off (`CHIPPLY_CHECKS_PRODUCTION_BATCHES` unset).

**Tests:** fake QuickBooks only (`pnpm --filter @workspace/api-server run test:chipply-checks-production`, 47 tests, including damaged
records and a restart plus draft edit after an unconfirmed write),
plus the existing Chipply Checks (42) and QuickBooks production (25) suites.

### First live check (checklist for Tyler)
1. Publish. Sign in as an admin, open Finance → Chipply Checks and confirm the page shows the real company name and
   "QuickBooks writes: off".
2. Under Check settings, choose the checking account and the fundraiser-payout expense account. Save.
3. Pick one small, already-closed store. In Sales → Chipply Stores, add the labeled Notes lines above. Confirm the
   draft shows the expected amount with no holds.
4. Only then set `CHIPPLY_CHECKS_PRODUCTION_WRITES=true` in the **published** app's settings and republish/restart.
5. Approve the draft, create the vendor (second confirmation), then create the check (second confirmation).
6. In QuickBooks, open the check from the Hub link. Confirm the payee, amount, accounts, address and "Print later",
   then print it from QuickBooks as you normally would.
7. Set `CHIPPLY_CHECKS_PRODUCTION_WRITES` back to off (or remove it) until you are ready for regular use.

### Intuit questionnaire answers this may change
These answers were given when the integration was read-only. They should be reviewed with Intuit before writes are
switched on:
- **What the app does / scopes used:** it now creates vendors and checks (write access in the Accounting scope), not
  only reads company and account information.
- **Data written to QuickBooks:** payee name, mailing address, amount, the two chosen accounts, and a memo/private note
  with the Chipply store reference.
- **Other platforms:** unchanged in direction (Chipply totals feed the drafts; QuickBooks data goes nowhere else), but
  the Chipply data now comes from the Hub's Chipply Stores records.
- **On-demand calls only / no webhooks / no CDC / no AI:** still true. Every write is started by an admin click.
- **Who sees QuickBooks data:** still admins only.
