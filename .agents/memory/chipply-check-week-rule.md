---
name: Chipply check one-week rule
description: When a Chipply store becomes payable in the weekly check cycle; order completion is not required.
---
A store is payable once 7 days have passed since it closed — the later of the store's closed date and its newest close email. Data Export order statuses ("Complete") must NOT hold a check.

**Why:** Tyler (2026-12-15): the week exists so a store can be reopened/extended before checks are written; order completion is irrelevant.

**How to apply:** reopen (newer close email) restarts the week from that email; changed amount/payee still restarts from the run day; approval stays a separate admin step.
