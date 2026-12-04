---
name: Browserbase report-browser pilot
description: Rules for the dev-only Browserbase pilot under Finance → Chipply Checks (free plan, confidentiality, Chipply sign-in gating).
---

The rule: every Browserbase session must explicitly send recordSession:false, logSession:false and solveCaptchas:false (all three DEFAULT TO TRUE in the API), proxies:false, keepAlive:false, no stealth/verified, no projectId (inferred from key). Confirm the free plan (project concurrency 3, usage readable and under the cap) before creating any browser.

**Why:** Tyler authorized a free-plan-only pilot with recording/logs off and no captcha/stealth/proxies; omitting a field silently turns recording/logging on. The free plan is 1 browser hour/month and 15-minute sessions.

**How to apply:** Never return or log connectUrl, signingKey, or /debug live-view URLs. The Chipply consented sign-in is prepared only; it needs Tyler's explicit consent, confirmed Chipply domains, and separate approval before any context/live-view code is added. Stop at login/2FA/access challenges; never collect passwords.
