---
name: Browserbase report-browser pilot
description: Rules for the dev-only Browserbase pilot under Finance → Chipply Checks (free plan, confidentiality, consented Chipply sign-in).
---

The rule: every Browserbase session must explicitly send recordSession:false, logSession:false and solveCaptchas:false (all three DEFAULT TO TRUE in the API), proxies:false, keepAlive:false, no stealth/verified, no projectId (inferred from key). Confirm the free plan (project concurrency 3, usage readable and under the cap) before creating any browser.

**Plan upgrade (2026-12-11):** Tyler upgraded Browserbase. The Hub now recognises the plan by project concurrency (Free 3 / Developer 25 / Startup 100) and stops before that plan's included hours run out, so a paid plan never goes into overage. Unknown concurrency still stops. If the key still reports concurrency 3, the Free 1-hour cap applies, and the message says so.

**Why:** Tyler originally authorized a free-plan-only pilot with recording/logs off and no captcha/stealth/proxies; omitting a field silently turns recording/logging on. Free plan = 1 browser hour/month, 15-minute sessions, and keep-alive is paid-only.

**Non-keep-alive sessions end when the CDP connection drops**, so the consented Chipply sign-in holds the websocket open in the API process; an API restart ends it, and a persisted id-only record lets the next request release the session and delete its context.

**How to apply:** Tyler consented (2026-12-04) to signing in to Chipply via Browserbase at manage.chipply.com only. The Hub opens the sign-in page and then sends nothing else — no typing, clicking, page reading, cookie access or report retrieval without a new, explicit approval. Never return or log connectUrl, signingKey, or live-view URLs except the takeover link returned to the admin who started it. Never collect passwords; stop at 2FA/access challenges.

**Saved-session report test (approved 2026-12-04; live dev path wired 2026-12-04, never run by the agent):** Browserbase contexts are encrypted at rest but NEVER expire on their own, so the Hub enforces expiry lazily on each request (no background timer — say so honestly) and deletes the context on expiry/disconnect/turn-off, then verifies deletion (GET → 404); unconfirmed deletes stay pending and are retried. Two sessions: sign-in (persist:true, held socket) then a new headless read (persist:false, no live view). Consent = one admin + one store + exact Sales ID.

Live navigation rule (Tyler): start at manage.chipply.com and follow only site-provided links whose eventid equals the Sales ID (store → Reports → /ng/fundraising.html). Never construct a report URL or invent the site's `v` param; never store `v`. Name-only matches are never followed; multiple candidates = stop. First live read must be a read-only inspection the admin approves (including a dealer/account text that must appear on every later read). Browserbase has no autofill setting — the Hub simply never types.

Store search step (real UI per Tyler's sanitized screenshot facts, 2026-12-04): the Account Dashboard has three cards. The middle card is headed "Find A Store Or Batch", and its field reads "Name or Sale Order Number" (dropdown-like, with a caret). It sits between "Find An Order" (field "Order Number or Name", which must NEVER be targeted) and "Edit Your Account". The first live retry stopped because the code matched the heading text as if it were the field label.
- Scope the search to the heading's own card, and reject the card if it also contains another card's heading.
- Target only a unique visible, enabled, writable text/search input labeled exactly with the field text.
- Prove the field is empty from shown placeholder text only, never by reading field values.
- Allowed input: the consented Sales ID digits only. No clicks, keys or submits.
- On a stop, report sanitized counts and fixed categories only, never markup.
- If the real widget hides its input until clicked, the step stops by design. Any click-to-open step would need new approval.
- The admin's search-step permission is separate and tied to the current consent. An approved read repeats the step only if the inspection used it.

Result selection (2026-12-05): the exact search worked, but Chipply showed the matching result as text, not as a link containing the Sales ID. The Hub now runs a no-click, structure-only check of that row: row type, list type, links to the search box, actionable control types, and whether it is uniquely actionable. Opening or selecting the row is NOT built.
- A selection step must be designed only from that real check's results.
- It needs its own admin permission and Tyler's separate approval.
- It must keep the whole-number exact-ID match, one visible row and one control. Reject off-site links, links to another store's ID, and script/hash links.

Result selection step (built 2026-12-05 from the real no-click check: one "Fuel Summer 553498" option, no competitors): separate single-use admin permission (requires the search permission; consumed when the inspection STARTS, cleared on disconnect); inspection mode only, never extract. Fresh read + same-turn re-check and click, at most one click; allowed kinds exclude no-ID/off-site/other-ID/script links and tabindex-only. Destination must be on-host, not sign-in/challenge, eventid == Sales ID, ID shown as a whole number, no other labeled Sales ID; then STOP with selection_review_required. Opening the report after a selection is NOT built — needs another approval. Off-site/sign-in destinations are never read into the record.

Report open after selection (built 2026-12-11, Tyler: "let's finish the browser automation"; never run live by the agent): the selection permission has an optional "also open the report" tick. With it, the verified destination is read in place and the walk continues only along site links carrying the exact Sales ID to /ng/fundraising.html. Approval records usedSelect; an approved read repeats search+selection only when the approved inspection reached the report through them. Sales Report CSV download is NOT built: reads only count Sales links (paths, never v) and Export/Download mentions so the download step can be designed from a real run.

Live run 2026-12-11 (Fuel Summer 553498): the selection opens /ng/store-and-catalog-batch.html (Online Stores list filtered to one store, NO eventid in the address; lines "Fuel Summer (553498)" and "553498 Complete <dates>"). Destination is now accepted only if the page path changed, shows "Name (ID)" and a row starting with the ID, and lists no other ID. If no exact-ID link exists there, the walk records a no-click row check (landedRow) and stops; clicking that row would need new approval.

Tyler's screen recording (2026-12-11) shows the staff path: search option → Online Stores list → click the store NAME in the row (hover shows Preview/Production/Copy buttons — never click those) → Group Store Settings ("Sales ID: N" label, left menu Reports: Account Summary, Sales Order Summary, Fundraising, Deposits, Data Export…) → Data Export → top-right export icon → "All Results" → file "Data-Export-All-Results" (dates prefilled by Chipply). Tyler wants the Data Export "All Results" file. Store-name click is its own consent tick; the download step is not built yet.

**Agent boundary:** the agent must not launch a real browser, touch Chipply, or use installed secrets to test; only mocks. Only Tyler starts live runs in the private dev preview. Live mode is dev-only and requires BROWSERBASE_API_KEY; synthetic mode stays for tests. Keep the older consented sign-in feature separate.

- Chipply's Online Stores table: element textContent concatenates cells with no separator ("9/21/2026"+"10/25/2026" → fake "202610"). Any number/ID check on DOM rows must tokenize per text node, never row.textContent. Account Summary notes carry "PROFIT CHECK:" + payee + address lines (Tyler, 2026-12-11); if absent, staff look up prior QuickBooks checks for the organization.

## Store-page menu is click-only (Dec 11, 2026)
- On Chipply's store page (settings.html?eventid=…) the Reports menu items are click-only elements, not links; link-following can never reach Fundraising from there.
- Tyler approved a separate one-shot "Fundraising menu" click (requires the store-open tick). Each new click kind = its own consent tick, single-use, verified destination.
- **Why:** pilot policy — every interaction step is individually approved by Tyler.

## Fundraising page layout & finality (Dec 11, 2026)
- Live fundraising.html has no title/heading tags; labels and amounts sit on separate lines; Sales ID shows as "Sale Order" / digits.
- Total trusted only if Fundraising − Org Fees − CC fees = "Fundraising less Fees".
- Tyler: "Complete" under the store's own name = final/ready to pay. No date shown → finalizedAt null (never invent). Note the production checks engine still holds when finalizedAt is null.
- **Why:** Tyler's explicit decision; fail-closed reading policy.
- Chipply's Fundraising page first renders EMPTY ($0.00 placeholders, no Sale Order number) then fills; "has a $ amount" is not a loaded signal. Wait for "Sale Order" + this exact ID.
- Tyler dropped the dealer/account-name approval check (Chipply never displays it); account trust = his saved sign-in + exact ID/store/Complete match.

## Check amount & Complete (Tyler, 2026-12-11)
- Check = Fundraising − Organization Fees (when any). NEVER deduct Chipply fees or card fees. Unreadable org-fee line = stop, never assume 0.
- Store says "Complete" = ready to run; no Complete date is needed or invented (engine no longer requires finalizedAt).
**Why:** Tyler's explicit rules after the first live draft.
**How to apply:** every check-amount path (pilot, CSV/notes source, Data Export) must follow both rules.

## Test store (Tyler, 2026-12-11)
- All Chipply check testing from here on uses GCCSA Fall '26 (Sales ID 643571), NOT Fuel Summer.
**Why:** the user asked.
**How to apply:** live-Hub check rehearsal and any further pilot reads target GCCSA; GCCSA exists only in the production Hub DB (not dev).

## Report download recordings (Tyler, 2026-12-14)
- Data Export: store page → Reports → Data Export (/ng/data-export.html?eventid=ID) → top-right "Export" icon → menu All Results / Shipping Results / Shipstation Export / Pirate Ship Export → All Results → CSV download. Order Start/End dates are prefilled by Chipply and can start AFTER the store's open date (GCCSA: Oct 5 vs Sep 21), yet the file held all orders.
- Account Summary: store page → Reports → Account Summary; one download icon at top right. The recording doesn't clearly show it being clicked; confirm with Tyler before building.
**How to apply:** an automated Data Export must cross-check order count + order total against the Online Stores row (Orders / Sales) and hold on mismatch rather than trust prefilled dates.


**Automatic report downloads (Tyler, 2026-12-14):** a separate feature from the dev-only pilot. It runs in the published Hub behind its own admin switch and keeps its own saved sign-in, which lasts 30 days. Clicks allowed: the store menu "Data Export" → Export → "All Results", and the store menu "Account Summary" → download icon. Every control must be the only match on the page, or the run stops and reports sanitized labels. Imports require the Sales ID in both files AND Data Export vs Account Summary agreement on Orders, Total and Fundraising. The weekly run is scheduler-only (published), Wednesday 7 AM Eastern, capped at 10 stores.
**Why:** Tyler asked for button + weekly automation; the recordings define the approved clicks. **How to apply:** new clicks still need new approval; never broaden the control matching without seeing the first live run's labels.


## Chipply report page layout (learned from live runs, Dec 2026)
- Both Data Export and Account Summary have ONE unlabelled download-arrow icon at the top right, level with the page title; the dark top bar above also has unlabelled icons (gear, help), so match only icons level with the title.
- The arrow never downloads directly: it opens a menu. Data Export → "All Results"; Account Summary → "Generate PDF" (never "Generate CSV").
- **Why:** each wrong guess cost Tyler a publish + live run; ask him for screenshots of the real page first instead of guessing selectors.

## Close-email watch (built 2026-12-14)
- Published Hub only: hourly 7 AM–7 PM Eastern; stores with a close email in the last 45 days are downloaded soon after the email, then retried ~daily until both reports exist and every Data Export order is Complete. Cap: 10 per day, 3 per hour.
- Identical re-imports don't bump chipply_data_current.updated_at, so "closed again" must be settled by a successful download after the email (tracked per store), not by file timestamps.
- Tyler (2026-12-14) approved the Hub signing itself in to Chipply for report fetching (password as a secret). This supersedes "never types a password" for that purpose only; still stop at any verification code/challenge unless Tyler approves otherwise.
