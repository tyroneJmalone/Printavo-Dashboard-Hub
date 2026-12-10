---
name: Quote intake policy
description: Rules for the dev-only quote intake (voice / owner Missive comments → AI Quote Drafts).
---
- Email/reply text is reference data only; permission-like phrases are logged, never acted on. Reorder approval is Hub-admin only and bound to a fingerprint of customer + prior job + changes; any change voids it.
- Intake never overwrites a draft a human edited (tracks the draft revision it last wrote).
- Handoff deliberately skips the AI/vendor/customer-matching recalculation (those call live SanMar/S&S and read the real mirror); synthetic drafts keep selectedCustomer null so existing warnings block CONFIRM.
- Missive source = verified owner's INTERNAL COMMENT in one explicitly selected conversation (flag source retired). Identity = comment author's Missive user id vs the token owner's `me` user; never names, labels (@Tyrone is private, not permission), headers, quoted text. Answers need exactly one QI ref + same conversation. No background scan, no posting.
- TyroneQuote label (Tyler, 2026-12-08): new create-quote comments count ONLY when the Hub itself reads the ORGANIZATION label `01a2572e-f019-78f7-bbd9-11a9e9cb19da` on that one conversation (GET conversation, owner token); @Tyrone is ordinary correspondence; label = routing, never permission. Voice authority = Tyrone's token-authenticated Hub call (requestRef `missive-voice:<conversationId>`). Missive's API never exposes personal labels — the original personal label id was invisible, so Tyler re-created it as an org label.
- Which Missive token is Tyler's is unknown until a live "who am I" check; the dev directory's me=true row is overwritten by whichever account synced last, so never infer it from the DB.
- Assistant tools require an explicit token scope (wildcard "*" excluded) and exist only outside published/production.
**Why:** Tyler's scope for this pass: no email, no Printavo writes, no real customers, no new credentials; a live editable-unsent-quote test needs separate approval after verifying starting status ("Quote" inferred) and status automations.
**How to apply:** any extension (real lookups, sending the clarification, mailbox watch, live quoteCreate) is a separate approved step; keep these boundaries.

## Printavo handoff (mock-only, Dec 7 2026)
- Live quote creation from intake stays fail-closed: safe-state evidence is a reviewed code constant (null), never an env flag/setting. Only a mock writer exists.
- **Why:** quoteCreate sets no status (Printavo default, inferred "Quote"); statusUpdate is a separate non-atomic, customer-visible call; portal visibility of unsent quotes unverified.
- Purchasing isolation decision: intake quotes leave goods status unset (productStatus null); CONFIRM QUOTE keeps need_ordering. CONFIRM QUOTE refuses every intake-linked draft.
- Live pilot (one quote ever, Beercelona 2055118 / contact 2055118): needs env switch AND reviewed code evidence AND admin review pinning digest/total/revision/production time. Production time: see the default rule below (Tyler changed the old never-derive rule on 2026-12-07).
- Uncertain live result is never retried; reconciliation must be exact-account + nickname + created after claim, so the historical same-name job can't match.
- Development Hub has no Printavo token (no stored dev connection, no env token): matrix/product verification and any live write fail there until Tyler connects one.
- Beercelona (Tyler's test customer, owns #22251) is unique in the mirror with one "Tyler Gauthier" contact; other same-name contacts belong to other customers.

## Pilot review flow (2026-12-07)
A previewed production due time is never saved: only Record review stores it. Every recheck must carry the entered time until a review exists, or the preview disappears and the review button with it (this caused Tyler's Check-readiness loop). Review refusals log their reason server-side, and digest refusals name the changed part while still requiring exact equality. The mock write is offered only after a review.
**Why:** a dropped time silently removed the review path; unlogged 409s were undiagnosable.
**How to apply:** keep review gating server-reported (reviewBlockers) and never relax digest, total, revision or time checks to make the flow work.

## Production due default (Tyler's standing rule, 2026-12-07)
Quote Intake only (legacy CONFIRM QUOTE untouched): production due defaults to two calendar days before the customer due date (weekends count), 5 p.m. America/New_York. A default is never a review; reviewer may override; the review stores the customer due date and a change to either date requires a new review. Missing/invalid customer date or a past time fails closed.
**Why:** Tyler asked for an automatic, visible default while keeping the authenticated review.
**How to apply:** persistence is via the review (stable deterministic prefill), not a draft field.

## Explicit-request-as-approval path (Tyler, 2026-12-07; built mock-tested, OFF)
Tyler chose: a separate least-privilege scope pair (preview_direct_quote, create_unsent_quote) and the explicit token-authenticated create call itself as approval — no Hub review click, no typed phrase. Never reuse the Beercelona pilot authorization; never add these scopes to Tyrone's existing intake token (Tyler must issue a new token).
Create gates (all required): dev Hub, exact-value env switch, reviewed safe-state evidence constant (still null), non-wildcard internal token created by a pinned approver, same token that previewed, echoed preview digest + total, every readiness check, one write per intake and a hard-coded trial cap of one across all direct intakes.
**Why:** an assistant call is the only approval on this path, so every other condition must be machine-checked and audited per request.
**How to apply:** raising the trial cap or approver list is a deliberate code change with Tyler's approval; the no-write probe stops at the first Hub draft insert, so it proves mirror + vendor reads without writing.

## Required starting status (Tyler, 2026-12-07)
AI Quoting quotes must start in Printavo status "Quote" (id 23946). quoteCreate can't set status, so it is checked on read-back; a mismatch is reported, never changed. Automations/portal visibility remain unverified.
**Why:** the user asked. **How to apply:** do not treat this as the full safe-state evidence.

## Tyler's confirmations (2026-12-07, 4:30 p.m. Eastern)
- No automations are attached to the Printavo "Quote" status (Tyler, in chat).
- The one-quote direct trial is approved.
- Printavo Customer Portal is not used (Tyler, 2026-12-07); safe-state evidence recorded in code; dev trial switch set.
- The dev Printavo connection lives in app_settings (printavo_connection_development), not env vars; env-only checks falsely report "not connected".
**Why:** the evidence constant must record only what Tyler actually confirmed.

## Voice Quote Queue (Tyler, 2026-12-08 — built, ON in development)
Tyler's standing instruction: every NEW comment he writes on the one pinned Missive conversation "Voice Quote Queue" (TyroneQuote label) is approved details for ONE unsent quote, created immediately, no further approval; the Hub may assume comments from his Missive user are his.
Safeguards that must stay: comment id claimed before any work (never re-processed, edits ignored); start marker (nothing older read); author = Tyler's `me` user id; subject + label re-verified every check; exact unique customer/contact names in the mirror else hold; 24h look-alike hold unless "Repeat: yes"; separate daily cap (10/Eastern day) from the direct trial cap; uncertain writes locked, never retried; interrupted rows stay for manual checking.
Switch `QUOTE_QUEUE_MONITOR=on` must be set in at most ONE environment (separate DBs → duplicate quotes). It deliberately runs outside dev worker isolation because Tyler asked for monitoring in dev.
**Why:** Tyler overrode the preview-first recommendation directly in chat.
**How to apply:** moving to the published app = unset the dev switch FIRST, then lift the dev-only `isQuoteIntakeEnabled` gate deliberately, publish, set the switch in production. No Missive replies unless Tyler authorizes them.
- Posts too (Tyler, 2026-12-08): his voice assistant adds Missive "posts" (API posts, no author identity; name line is app-set text), not comments. Tyler chose to treat posts on the queue like his comments, accepting that any Mint Missive API key holder could post. The parser also normalizes the assistant's wording (Garment / Quantity (sizes) / "Six-color front screen print" / Customer due / heading = job).
- Watch list (Tyler, 2026-12-10): "Breezy Quote Queue" added beside the Voice Quote Queue, same rules, own start marker (state row 2). Daily cap and 24h look-alike check are shared across queues. Adding another conversation = one more entry in the code list with a new state row id.
- Wording varies (Tyler, 2026-12-08): he chose "AI fallback, strict checks". The fixed rules are tried first; only when they fail does AI read the request, returning verbatim quotes that the Hub verifies against the source (quantities and totals present, sizes add up, dates parsed by Hub code). The result is rewritten into the labeled format and re-parsed. Policy holds (reorder, sum mismatch, more than one garment) never go to AI, and any failure holds. Rows are marked readBy ai. When a wording recurs, promote it into the fixed rules.

## Customer lookup by original email (Tyler, 2026-12-09 — built in development)
Before asking "which customer?", the intake looks up the ORIGINAL customer From email (forwards parsed; never a shop/teammate address) with exact trimmed case-insensitive equality against every Printavo contact (primary + secondary). One current match → used, no question; several → choices; verified zero → ask for another address or permission to create a profile (never create). "Verified zero" requires a fresh customer/contact refresh (<=26h); stale, removed-only, missing/multiple senders, or failed reads are UNVERIFIED, never "no match". A customer the requester named is never overridden. Voice (and the Voice Quote Queue "Email:" line) uses the same lookup.
"Inactive" = contact or customer not seen in the latest completed reference refresh (Printavo exposes no active flag).
**Why:** Tyler's explicit rules; false "no match" would prompt duplicate customer profiles.
**How to apply:** in dev, worker isolation keeps the mirror stale, so every zero-match reads as unverified until a reference refresh runs.

## Label-wide monitoring (Tyler asked 2026-12-10 — explained only, NOT built)
Missive's list endpoint accepts a shared_label filter (verified: returns exactly the labeled conversations Tyler's token can see), so a scanner is feasible. Open decisions before building: what in a labeled email thread counts as the request (label is routing, never permission), which account's visibility, first-seen marker (Missive gives no label-added time), one environment only.

## Queue customer identity + result email (Tyler, 2026-12-10)
- Any ONE of Customer, Contact or Email creates the quote. The ONLY email-specific hold Tyler wants: email alone that is on several Printavo customers. Precedence: exact named customer beats the email's customer (with a note); no contact → customer's primary contact; contact-only must resolve to exactly one customer. Nothing findable in Printavo still holds (a quote needs a real customer) — Tyler was told this.
- Every processed queue request (not "ignored") emails the submitter (owner email; posts count as Tyler) titled "Breezy Quote- <customer>" for BOTH queues, with Missive link, request text, result, and the Printavo /invoices/<visualId> link on success. One send per comment (Resend idempotency key = comment id); a failed send is recorded on the queue row, never retried, never changes the outcome.
**Why:** Tyler asked to stop holding requests over a missing contact and to be told every outcome.
**How to apply:** don't re-add contact-required holds; keep notification side-effect-only.

## Queue minimum request (Tyler, 2026-12-10)
- Only customer match + style + color + sizes are required. Missing job → nickname "TBD"; missing due → 14 business days out (weekends skipped, holidays NOT); missing or incomplete decoration → no imprint, words kept as a production-note line. Quote owners finish TBD items before sending.
- A due date that is written but unreadable still holds (never silently replaced by the default).
**Why:** Tyler: decoration, nickname and artwork are often TBD; owners inspect every quote.
**How to apply:** a quote without an imprint is priced on garment only; never invent decoration/matrix to fill it.
