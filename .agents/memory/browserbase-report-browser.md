---
name: Browserbase report-browser pilot
description: Rules for the dev-only Browserbase pilot under Finance → Chipply Checks (free plan, confidentiality, consented Chipply sign-in).
---

The rule: every Browserbase session must explicitly send recordSession:false, logSession:false and solveCaptchas:false (all three DEFAULT TO TRUE in the API), proxies:false, keepAlive:false, no stealth/verified, no projectId (inferred from key). Confirm the free plan (project concurrency 3, usage readable and under the cap) before creating any browser.

**Why:** Tyler authorized a free-plan-only pilot with recording/logs off and no captcha/stealth/proxies; omitting a field silently turns recording/logging on. Free plan = 1 browser hour/month, 15-minute sessions, and keep-alive is paid-only.

**Non-keep-alive sessions end when the CDP connection drops**, so the consented Chipply sign-in holds the websocket open in the API process; an API restart ends it, and a persisted id-only record lets the next request release the session and delete its context.

**How to apply:** Tyler consented (2026-12-04) to signing in to Chipply via Browserbase at manage.chipply.com only. The Hub opens the sign-in page and then sends nothing else — no typing, clicking, page reading, cookie access or report retrieval without a new, explicit approval. Never return or log connectUrl, signingKey, or live-view URLs except the takeover link returned to the admin who started it. Never collect passwords; stop at 2FA/access challenges.

**Saved-session report test (approved 2026-12-04; live dev path wired 2026-12-04, never run by the agent):** Browserbase contexts are encrypted at rest but NEVER expire on their own, so the Hub enforces expiry lazily on each request (no background timer — say so honestly) and deletes the context on expiry/disconnect/turn-off, then verifies deletion (GET → 404); unconfirmed deletes stay pending and are retried. Two sessions: sign-in (persist:true, held socket) then a new headless read (persist:false, no live view). Consent = one admin + one store + exact Sales ID.

Live navigation rule (Tyler): start at manage.chipply.com and follow only site-provided links whose eventid equals the Sales ID (store → Reports → /ng/fundraising.html). Never construct a report URL or invent the site's `v` param; never store `v`. Name-only matches are never followed; multiple candidates = stop. First live read must be a read-only inspection the admin approves (including a dealer/account text that must appear on every later read). Browserbase has no autofill setting — the Hub simply never types.

Store search step (Tyler verified the real UI 2026-12-04; replaces the earlier "All Stores" directory guess): Chipply's dashboard field is labeled exactly "Find a store or batch". The only allowed input is typing the consented Sales ID digits into that one visible, empty field (no Enter, submit, clicks or other text), then opening only a single result link carrying that exact Sales ID. It needs a separate search-step permission from the consenting admin, tied to the current consent, before any live inspection. Approved reads may repeat it only if the approved inspection used it. Stop if the field is missing or duplicated, results are ambiguous or name-only, the browser leaves the allowlist, or a challenge appears.

**Agent boundary:** the agent must not launch a real browser, touch Chipply, or use installed secrets to test; only mocks. Only Tyler starts live runs in the private dev preview. Live mode is dev-only and requires BROWSERBASE_API_KEY; synthetic mode stays for tests. Keep the older consented sign-in feature separate.
