---
name: AutoPrint manual batch policy
description: How admin-selected manual print batches interact with AutoPrint statuses, reprint rules and history.
---
- Manual batch = same durable AutoPrint pipeline (format, copies, cover sheet, Hub PO copies, categories, routing, error status).
- Status/category moves only when the invoice's LIVE status is an AutoPrint source status; otherwise print-only.
  **Why:** prevents reprinting a finished job from pulling it back into production.
- Selection bypasses the reprint gate, but pending/held/uncertain prior submissions still block. Accepted manual prints count as printed (AutoPrint won't reprint them) — user agreed.
- Refused under dryRun. Dev config is live (dryRun=false), so triggering a batch in dev really prints and changes Printavo — never test without approval; only #22251.
- User wants a later navigation review of AutoPrint history/retries/notifications/email alerts (not approved for build yet).

- Operator-cancelled jobs block automatic requeue but NOT manual batches (cancel is refused once PrintNode accepted, so cancelled = never accepted). Exhausted/held/pending/unknown still block manual. **Why:** user cancelled a failed retry expecting to reprint manually and was stuck (2026-11-30).
