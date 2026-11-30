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

- Operator-cancelled jobs block automatic requeue but NOT manual batches.
- Manual override (user-approved 2026-11-30): a manual print supersedes retry_pending/held/exhausted/cancelled jobs (marks them cancelled) so they can't print later; only pending/leased/submission_unknown or PrintNode-accepted jobs still block — those may already be on the printer.
- Error-status invoices (user-approved 2026-11-30): manual print moves invoices in the AutoPrint error status as AutoPrint would, routing by the source status of their latest AutoPrint job; with no such job, print only.
