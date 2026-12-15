---
name: Chipply close-email store auto-import
description: Rules for auto-creating Chipply Stores from "Web Store Closed" emails in Missive (Merch Payouts label).
---

The rule: create stores only from ONE exact Sales ID in an https chipply.com link inside an email sent from chipply.com, delivered Oct 1, 2026 or later; skip 0-order stores; never match by name; the email fundraising figure is never a payout.

Chipply often sends several close emails per store (reopened stores, rising totals). A store this feature created is refreshed from a NEWER email only while untouched: updated_at not later than its last auto import, no Sales Report (order_total null), not archived. Anything staff entered/edited is never changed; the differing figures go on the audit row only. Emails are applied oldest-delivered-first across ALL conversations.

**Why:** Tyler (2026-12-11) asked to automate run-sheet step 2; the live dry run showed repeated close emails per store. The mirrored correspondence tables hold only one close email and no HTML, so Missive is read directly (GET only).

**How to apply:** scheduler runs only in production/deployment (every 30 min); dev uses "Check now". The first production run after publishing creates ~50 stores from Oct 1 onward. Unreadable bodies are not recorded so they retry.

Per-store "Fetch close email" (Tyler, 2026-12-15): on-demand, any date, exact Sales ID; fills EMPTY fields only, differing values go to chipply_store_pending_updates; audit outcome 'manual_fetch'. List columns come only from close email/Sales Report — Account Summary/Data Export never fill them.

All-inbox search (Tyler, 2026-12-15): close emails are often untagged (40 of 128 since Oct 1), so runs also page Missive `all=true`; watermark in app_settings `chipply_close_email_all_scan` (2-day overlap). First scan ~135 pages ≈ 3 min at the 1.1 s pacing — HTTP callers must not await it past ~35 s.
