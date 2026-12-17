---
name: Chipply payee pick from QuickBooks check history
description: Rules for the admin-triggered payee suggestion when Chipply lists no payee.
---
- Payee order: Chipply notes / Account Summary → verified prior Hub check → admin pick from QuickBooks check history. Normally a pick is only allowed when the first two name nobody. A lone compatible street fragment or a name without an address can be compared to a prior vendor, with a separate explicit admin confirmation.
**Why:** The ASD and Allegro cases showed that incomplete instructions can corroborate a prior vendor without supplying enough evidence to pay automatically. Never treat a partial name match as approval.
- A later source payee that differs from the pick HOLDS (never silently replaces it); a deactivated/renamed picked vendor holds too.
- A pick pays the existing vendor exactly as QuickBooks has it and can never create a vendor (single or batch).
- Keep a literal-name miss distinct from a missing vendor. **Why:** QuickBooks can retain repeated spaces that a draft collapses; that difference reproduced Allegro’s contradictory holds. **How to apply:** verify the selected ID without substituting an address match or ignoring conflicting name hits.
- Lookup is on-demand only (no scheduled QuickBooks reads), read-only, admin-only, works with writes switched off; 3-year lookback; reason note required.
- Common words (school, club, boosters, soccer, PTO…) cannot produce a suggestion on their own.
**Why:** Tyler (2026-12-14) asked for a button that suggests previous check payees for selection; review is not approval, and sources must never be silently overridden.
**How to apply:** any new payee source must slot into this order and be part of the draft/weekly fingerprint.
