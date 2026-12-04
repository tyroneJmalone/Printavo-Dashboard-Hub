---
name: Browserbase report-browser pilot
description: Rules for the dev-only Browserbase pilot under Finance → Chipply Checks (free plan, confidentiality, consented Chipply sign-in).
---

The rule: every Browserbase session must explicitly send recordSession:false, logSession:false and solveCaptchas:false (all three DEFAULT TO TRUE in the API), proxies:false, keepAlive:false, no stealth/verified, no projectId (inferred from key). Confirm the free plan (project concurrency 3, usage readable and under the cap) before creating any browser.

**Why:** Tyler authorized a free-plan-only pilot with recording/logs off and no captcha/stealth/proxies; omitting a field silently turns recording/logging on. Free plan = 1 browser hour/month, 15-minute sessions, and keep-alive is paid-only.

**Non-keep-alive sessions end when the CDP connection drops**, so the consented Chipply sign-in holds the websocket open in the API process; an API restart ends it, and a persisted id-only record lets the next request release the session and delete its context.

**How to apply:** Tyler consented (2026-12-04) to signing in to Chipply via Browserbase at manage.chipply.com only. The Hub opens the sign-in page and then sends nothing else — no typing, clicking, page reading, cookie access or report retrieval without a new, explicit approval. Never return or log connectUrl, signingKey, or live-view URLs except the takeover link returned to the admin who started it. Never collect passwords; stop at 2FA/access challenges.
