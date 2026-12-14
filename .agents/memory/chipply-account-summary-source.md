---
name: Chipply Checks report source (DE + Account Summary)
description: Which Chipply files feed check amounts/payee and the fail-closed rules between them.
---
Checks use the Account Summary PDF (org fee, net, PROFIT CHECK payee) cross-checked against the Data Export fundraising total; SalesReport is only a fallback for older stores.
**Why:** Tyler approved (2026-12-13); the DE lacks org fees and payee, and FR/SOS add nothing needed. FR's "Fundraising Less Fees" deducts Chipply/card fees and must never be the check amount.
**How to apply:** PDF text via `mutool` (mupdf is a declared nix package; pdftotext may not exist in deploys). Notes vs AS payee/address disagreement holds — never pick one silently. AS Sales Order must equal store event_id.
