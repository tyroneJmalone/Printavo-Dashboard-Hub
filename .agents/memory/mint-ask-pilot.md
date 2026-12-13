---
name: Mint Ask pilot rules
description: Safety rules for the dev-only customer-question email pilot (one-shot sends, GET never writes, Missive sending as it@).
---
- Answers are written ONLY by the explicit POST confirm; GET (incl. prefilled query links) must never write — mail scanners/link previews follow GETs.
- Only the token hash is stored, so sending rotates the link; the raw URL exists only in the sent email / one-time admin response.
- One send per record via atomic claim; Missive 4xx = failed (nothing sent), network/5xx = unconfirmed, never retried.
- Verified Dec 2026: the primary Missive token CAN send as it@mintprintworks.com via POST /v1/drafts with send:true (delivered_at set).
- One-tap links GET a page that auto-POSTs only when visible and navigator.webdriver is false (automated scanners/screenshot tools don't save).
- Sending from the recipient's own Missive token files the email as archived 'sent by me'; a post with add_to_inbox:true fixes it.
- Reply answers apply with the reply's delivery time and never overwrite a newer answer.
**Why:** Tyler asked for a real, high-quality test with no risk to customers; the pilot is synthetic, dev-only (404 when published), recipient fixed to tyler@.
**How to apply:** any move toward real customers needs the page on the published site, real-order linking, and its own approval.
- Confirmation rounds: never round-trip Postgres timestamptz cursors through JS Date (µs→ms truncation made old answers look new; sent duplicate pairs every tick). Claim on the round number and copy the timestamp in SQL.
- Branding follows the Apr 2026 Mint Brand Book (tokens in one brand file); 15th-anniversary logo is only valid through April 2027, so swap to the primary logo after that.
- Missive "accepted" (draft send:true → 2xx) is NOT delivery. Dec 12 2026: it@ sends sat undelivered (delivered_at null) and Missive retried every ~20 min, resurfacing them as "Draft" in Tyler's inbox. Check GET /v1/messages/{draftId} delivered_at; DELETE /v1/drafts/{id} stops the retries.
