---
name: Chipply Checks report source (DE + Account Summary)
description: Which Chipply files feed check amounts/payee and the fail-closed rules between them.
---
Checks use the Account Summary PDF (org fee, net, PROFIT CHECK payee) cross-checked against the Data Export fundraising total; SalesReport is only a fallback for older stores.
**Why:** Tyler approved (2026-12-13); the DE lacks org fees and payee, and FR/SOS add nothing needed. FR's "Fundraising Less Fees" deducts Chipply/card fees and must never be the check amount.
**How to apply:** PDF text via `mutool` (mupdf is a declared nix package; pdftotext may not exist in deploys). Notes vs AS payee/address disagreement holds — never pick one silently. AS Sales Order must equal store event_id.

Ready + Complete are automatic for Account-Summary stores (all DE rows Status and Production Status "Complete", AS printed on/after close); Notes "Check status: <not ready>" can only stop, never force.
**Why:** Tyler asked (2026-12-13) to drop those Notes lines unless automatable; admin approval in Chipply Checks remains the human gate.

**PROFIT CHECK label wording varies** (2026-12-14): stores write "Profit checks made to:" etc. Consume the whole label; a payee that still looks like a label fragment must become a hold, never the payee. A parser-flagged `problem` means the Account Summary payee/address is not used at all.

**Unlabeled Notes (2026-12-16):** Tyler confirms a standalone organization and mailing address in the Account Summary Notes is payee information even without PROFIT CHECK.
**Why:** “payee info is the only time this type of address info is recorded in that spot.” Keep this specific to Account Summary Notes, not arbitrary addresses elsewhere.
