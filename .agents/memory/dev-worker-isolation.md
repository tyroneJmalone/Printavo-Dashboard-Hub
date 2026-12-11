---
name: Dev background-worker isolation
description: How development restarts avoid live sync, paid tagging and external writes; when the flag is expected on.
---

Rule: development restarts for testing must keep every API background worker off via the dev-only flag `HUB_DEV_DISABLE_BACKGROUND_WORKERS=true` (development env only). Production ignores it (NODE_ENV=production or REPLIT_DEPLOYMENT). Any NEW boot-time worker must be added to the gated starter list in the API entrypoint, or the structural test fails.

**Why:** Tyler approved (Dec 7, 2026) restarting dev only with sync, file mirror, catalog/AI tagging, swatches, task sync etc. held off; before this, every dev boot started them, and dev task sync writes to the live moMINTum DB.

**How to apply:** check the flag before any dev restart; with it on, dev mirror data goes stale (no sync) — say so if users see old data. Turning workers back on = delete the dev env var + restart. The quote-intake DB test fails while synthetic-demo intakes from Dec 7 exist in the dev DB (fixture collision, not a code regression).

Exception (Tyler, 2026-12-08): the Voice Quote Queue monitor starts outside the gated list, controlled only by its own `QUOTE_QUEUE_MONITOR=on` switch, because Tyler wants it watching in development. Unset that switch before test restarts that must not create quotes.

Catalog opt-in (Dec 11, 2026): even with workers ON, development catalog automation (boot catch-up + nightly refresh) stays off unless `CATALOG_DEV_AUTO_REFRESH=on`; paid AI tagging in those automatic runs additionally needs `CATALOG_DEV_AUTO_TAGGING=on`. Production ignores both. Manual Purchasing refresh is intentional and always tags.
**Why:** a dev catalog older than 26h made every routine restart start imports + paid tagging.
