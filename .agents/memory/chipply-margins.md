---
name: Chipply margins from the Data Export
description: Margin formula and caveats for Chipply store margins; why the Margin Report step was removed.
---
Margins come from the Data Export, not Chipply's Margin Report (Tyler, 2026-12-14: step 8 removed from Guided Setup; the optional Margin Report upload stays on the store page).
Verified identity on real exports: Item Price = Product + Process + Options price + Oversize + Fundraising; Combined = Item − Fundraising − Oversize. Mint revenue = Item − Fundraising; known cost = Product + Process + Options cost (Process Cost has been 0 in every export — decoration labor isn't in Chipply).
Promo Total is negative and Order Total EXCLUDES it (Payment Type Total = what buyers paid); who absorbs promos is unknown, so promos are shown, never deducted.
**Why:** Tyler asked whether the DE covers margin needs; no store had a Margin Report imported.
**How to apply:** Guided Setup was renumbered 9→8 steps; server maps saved confirmation 9→8 (old step 8 had no confirmation). Keep marginRowCount in the setup evidence hash or every store's confirmations reset.
