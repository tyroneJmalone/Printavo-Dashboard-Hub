---
name: Printavo whole-cent unit prices
description: Hub totals with sub-cent unit prices don't survive into Printavo; approved-total gates must compare the Printavo-side total.
---
Printavo stores line unit prices with 2 decimals and the request builder sends `price.toFixed(2)`, so Hub pricing like 8.4975 × 100 = $849.75 becomes 8.50 × 100 = $850.00 in Printavo.

**Why:** found on 2026-12-08 during the QI-493F1C pilot. Tyler approved $849.75, but Printavo would have shown $850.00. The Hub total, the preview and the "verified" check all said $849.75.

**How to apply:** any gate that binds a write to a user-approved total must compare the whole-cent Printavo total (`printavoLineTotal` in the direct-quote code) as well as the Hub total. Report the difference to the user instead of silently accepting the rounded total. The CONFIRM QUOTE path has the same rounding and does not surface it.
