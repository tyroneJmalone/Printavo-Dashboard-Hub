# AutoPrint cover sheets — real Printavo workorder check (read-only)

Date: 2026-12-11. Scope: visual check only, not an operational rollout.

## What was done

- Ran the production cover renderer (the same Chromium path AutoPrint uses: fresh
  browser context per page, normal Chrome user agent, compact presentation CSS)
  against the live public workorder pages for invoices **23260**, **22724** and
  **22838**.
- Each invoice was rendered twice: once **without** a cover (the original workorder)
  and once **with** a cover. 23260 was also rendered with the status it would have at
  print time (MERCH - Ordered).
- Read the upstream attachment markup separately to count the images the cover
  script can see.
- No PrintNode jobs were sent. No statuses, categories or other Printavo data were
  changed. Rendering only reads public workorder pages.

## Results

| Invoice | Type | Upstream attachment images | Cover shows | Dates on cover vs workorder | Original pages after cover |
|---|---|---|---|---|---|
| 23260 | MERCH mixed (EMB + HEAT) | 7 different (5 garment mockups, 2 artwork files) | all 7 on a single page | Production 10/20/2026, Customer 10/20/2026 — match | text identical to original (2 pages) |
| 22724 | Mixed (non-MERCH) | 3 different mockups | first mockup only (standard non-MERCH layout) | Production 10/8/2026, Customer 10/12/2026 — match | text identical to original (2 pages) |
| 22838 | Mixed, subset personalization | 4 copies of the same mockup | that mockup once (standard layout) | Production 10/7/2026, Customer 10/12/2026 — match | text identical to original (2 pages) |

- In all three invoices, the attachment images use the expected markup (images from
  cdn.filepicker.io inside Printavo's attachment section). None were inside the
  production-file preview wrappers, so the production-file filter removed nothing and
  hid no product images.
- Every cover is exactly one letter page (cover PDFs are 3 pages = 1 cover + the same
  2 workorder pages). The earlier plan included continuation pages, but they were later
  replaced by the one-page rule. A cover with 7 images stays readable on one page.
- Total QTY on the 23260 cover is 11, which matches the sum of its line items.
- To compare the original workorders, text was extracted from the uncovered render and
  from pages 2+ of the covered render. The diffs were empty for all three invoices.

Cover images: `docs/autoprint-cover-live-verification/`.

## Findings worth attention (not changed by this check)

1. **The 23260 label at print time reads only "MERCH".** The nickname does not start with
   "MERCH - PRINT/HEAT/EMB/MIXED", and MERCH covers take their label from the current
   (source) status. At print time that status is "MERCH - Ordered", so the black label
   reads "MERCH", not "MERCH - Mixed Deco". The planned destination is not used for
   MERCH covers. See `23260-cover-at-print-time.png`.
2. **White-on-transparent artwork is nearly invisible.** On 23260, the white
   "CRITICAL CARE" sleeve artwork is in the cover and decoded correctly, but it is
   almost invisible on white paper. The red/white chest logo is only partly visible.
3. **Subset personalization is not shown on the cover.** The 22838 cover (non-MERCH)
   shows one mockup. The "12 don't get name" distinction is only in the nickname and
   on the workorder pages behind the cover, which is the intended behavior.
