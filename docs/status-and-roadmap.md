# Printavo Hub — Status & Roadmap Review

_Updated Aug 7, 2026. For current statuses, see the canonical owner status report `exports/printavo-hub-plan-status.html` (updated Dec 12, 2026). This file is an older snapshot for choosing next steps. Detailed reasoning behind each idea lives in `docs/insights-log.md`._

---

## 1. What's built and live

| Module | Status |
|---|---|
| Printavo sync engine (5-min incremental + daily deep crawl, 12-mo window + frozen historical archive) | ✅ Live |
| Full backup (all entities, file mirroring, one-click ZIP export) | ✅ Live |
| Reports / Payments / Analyze | ✅ Live (backend done; more preset reports planned) |
| Vendor Orders / Purchasing (needs-ordering scan → PO cart → electronic SanMar & S&S submission → tracking) | ✅ Live, verified end-to-end |
| Status Rules engine (suggestion-only) | ✅ Live |
| Print Queue + Queue Rules + Auto-Print (PrintNode) | ✅ Live (PQ3b packing slips/box labels remaining) |
| Price Calculator (Breezy port) | ✅ Live |
| moMINTum tasks (shared live DB with standalone app) | ✅ Live |
| Printavo ⇄ moMINTum task sync | ✅ Built (poller dormant until flag flipped) |
| Mint Bucks (full port, shared live DB) | ✅ Live (emails still in test mode — all route to Tyler) |
| Ask AI insights (guarded read-only LLM→SQL) | ✅ Live |
| Chipply web stores (CH1) | ✅ Live (CH2 confirmed as next Chipply step) |
| Shipping: Rate Estimator + Label Sorter | ✅ Live |
| Pipeline, Customer Directory, Niche Report, Customer Profiles | ✅ Live |
| Global Printavo sync bar (status + Sync now on every page) | ✅ Live (Aug 7) |

## 2. Drafted & awaiting your acceptance (tasks panel)

**Product Curation Tool** — three phases, each building on the last:

1. **Task #5 — Product Finder: cross-vendor stock checker.** Style search across SanMar + S&S at once, color pick, size × warehouse live inventory grid, cross-vendor style aliasing, multi-select, invoice line-item stock check. Mostly UI — vendor lookups already exist under the PO builder.
2. **Task #6 — Descriptive search & color families.** Local product catalog of both vendors with nightly automated refresh (prices/colors/styles; staff tag corrections survive; health panel). AI tags color families + garment attributes at import time; "forest green polos" style searches run instantly against tags. Inventory deliberately never cached — always live.
3. **Task #7 — Collections & customer curation.** Star/save styles to named collections, link to customers (visible on customer profile), fresh stock re-checks, send-to-Price-Calculator. Sell sheets + push-to-invoice flagged as future follow-ons.

## 3. Ideas backlog (assessed, not yet planned)

### Dedicated future-enhancement pages
- [Google review-request queue and delivery plan](google-review-request-plan.md) — replaces calendar/spreadsheet preparation with eligibility and staff approval; Constant Contact options, suppression/history, safe sending and future automation. Deferred.
- [Collection-based client sales sheets](collections-sales-sheets-idea.md) — full October 30 discussion: fixed Mint templates, exact supplied images/logos, product mockups, reusable placements, optional AI, batches, downloads, and eventual email. Deferred; no implementation authorized.
- [Hub user reporting](hub-user-reporting-idea.md) — deferred user-usage reporting discussion and safeguards.

Detailed September 29 discussion records: [Marketing module, including Jotform](marketing-module-brainstorm.md) and [inventory, work-order annotations, and review requests](recent-operations-ideas.md). These retain the reasoning, examples, cautions and phased options behind the summary rows. All remain deferred; logging does not approve implementation.

| Idea | Feasibility | Key dependency / note |
|---|---|---|
| **Marketing intelligence and strategy module, including Jotform** (Sep 29, 2026) | Feasible in phases — deferred; not started | [Full discussion](marketing-module-brainstorm.md). GA4, Meta Ads, Constant Contact, RB2B and Jotform connected conceptually to Hub inquiries/opportunities/quotes/orders; add Search Console early, evaluate Google Ads, Business Profile, Clarity and call tracking where useful. Read-only scorecard first, trustworthy attribution and inquiry handoff, then reviewed opportunities, experiments and approved actions. Expands the existing external-analytics backlog idea, not an additional authorized build. |
| **Google review requests from Hub** (Sep 29, 2026) | Feasible — deferred idea; not approved for implementation | Add a recently fulfilled-orders view grouped by recipient, with single/bulk selection, personalized email preview, and individual sends. Suggested progression: manual sending → staff-approved suggested batches → configurable automation after fulfillment. Maintain shared request history across orders/customer records, deduplicate recipients and concurrent sends, import prior request/known-reviewer history, and exclude known reviewers, opt-outs, complaints, and bounced addresses. Start without automatic reminders. Evaluate existing Resend/Missive sending options, a clean Mint-branded email, and Google's direct review link; optional branded pages for opt-out/already-reviewed confirmation. Later Google Business Profile review import can suggest matches for staff confirmation, but Google does not expose reviewer email; display-name matches and link clicks do not prove review completion. Avoid incentives or review gating. User requested logging only; no implementation or email sending authorized. |
| **Warehouse and ordered-date notes on auto-printed work orders** (Sep 29, 2026) | Feasible — deferred idea; not approved for implementation | Add a purchasing note beside or beneath each line item's product status showing vendor, warehouse, and actual PO vendor-submission date from saved Hub purchasing records. Keep Printavo product-status text unchanged. Requires reliable matching of PO lines to the upstream Printavo work-order rows before PDF generation; never guess for duplicate, changed, or ambiguous lines. Show split purchases separately, ideally with quantities; mark missing manual/external purchase information unavailable. Distinguish submission date from PO creation or product-status-change dates, and reflect only information available at print time. User requested logging only; no printing or purchasing changes. |
| **In-house inventory flags in Purchasing / PO Queue** (Sep 29, 2026) | Feasible — deferred idea; not approved for implementation | Connect a regularly synchronized Google Sheet of style/color/size stock and shelf locations. Flag matching PO Queue lines before vendor purchasing; show available quantity, last refresh, and stale/unavailable warnings. Suggested first phase: read-only alerts, no automatic purchase-quantity reductions. Later option: order-specific reservations → confirm physical pull → purchase remainder, preventing double allocation and defining how sheet counts are updated without double deductions. Confirm sheet structure and count-maintenance practices before planning; use conservative product matching. User requested logging only, with no module changes. |
| **CFO AI assistant** (Aug 7) | Feasible — AI layer is the easy part | Needs financial data intake (payroll/labor import) + an order cost-allocation model (stitches/colors/qty as labor proxies, tunable, not hidden in AI) first; email-ROI angle depends on the email hub. Builds on Ask AI machinery. Pattern generalizes to production/sales/purchasing analysts. |
| **Email correspondence hub** (Aug 7) | Core very feasible; read receipts weak | Gmail API read-only on CSR inboxes; customer match is exact, invoice match is heuristic + confirm. Track replies, not opens. Feeds the CFO agent's ROI data. |
| **Chipply CH2** (confirmed) | Straightforward | Customer-profile Chipply section, Chipply reporting kept separate from Printavo revenue, CSV imports, reassignment UI. |
| PQ3b: in-house packing slips / box labels | Straightforward | Renders from local data (Printavo blocks packing-slip downloads). |
| Internal customer portal (branding, popular styles, categories) | Straightforward | Hub-owned enrichment tables keyed to Printavo customer ID. |
| Color catalog/database (reusable for Breezy tweak app) | Moderate | Overlaps with curation Task #6's catalog — design once, serve both. |
| Catalog search API for Tyler's other app (key-authed, images) | Moderate | Same overlap — Task #6's catalog is the natural foundation. |
| Complete-backup scheduled resync of frozen archive | Moderate | Periodic re-verification pass. |
| External analytics hub (Fireflies, JustCall, GA, Meta, …) | Larger | Needs role-based access tiers first. |
| Sales & front-end support tools (follow-up reminders, notifications) | Moderate | Gets much smarter after the email hub exists. |
| Knowledge base / maintenance log / preset reports library | Straightforward | Independent, schedule anytime. |
| Stock checker (standalone idea, Aug 4) | — | Superseded — folded into curation Tasks #5–7. |

## 4. Suggested sequencing (for discussion)

1. **Accept curation Task #5** — highest immediate value for sales/CSR, lowest risk, foundations already exist.
2. **Task #6 catalog** next — it also unlocks the color catalog + external catalog-API roadmap items in one build.
3. **Email correspondence hub** as the next new plan after curation — it's a prerequisite for the CFO agent's ROI angle and supercharges the sales support tools.
4. **CFO assistant** staged after that: financial intake → cost model → analyst. The intake/cost-model phases can start earlier if desired — they don't need the email hub.

Loose ends worth remembering: Mint Bucks email mode still test-only (one env-var flip when ready); Printavo⇄moMINTum poller dormant; PQ3b outstanding.
