---
name: Chipply Checks draft edits
description: Rules for reviewer edits, internal notes and permissions on Chipply payout check review drafts.
---
Staff edits are an overlay on the source-built draft, never a mutation of the source, vendor master, store data or posted checks. Each override pins the source value it replaced; if that source value later changes, the draft is held until the edit is re-saved or reverted.

**Why:** Tyler required preserved originals with before/after evidence, reasons for payee/address/amount edits, and that every material change (memo included) invalidates approval. Approval/writes re-evaluate source + overrides and compare hashes, so evaluation must always layer the overrides.

**How to apply:**
- An unedited draft must hash exactly like before (no new keys) so existing reviews stay valid.
- Edited drafts embed the source draft hash, so source changes still break approval.
- Conflicting edits use an edit revision number (optimistic check), not last-write-wins.
- An edited payee with no exact vendor may plan "create", but creation remains its own explicit approval; ambiguous/mismatched vendors hold, never substitute.
- Edits are refused once a check exists or a write is uncertain; posted checks are never corrected in place. Editing after a vendor was created drops the link and re-matches.

## Permissions and internal notes (Tyler clarification, 2026-12-04)
- Anyone with the existing check-REVIEW permission can edit and add internal notes — no stricter edit-only role. Review stays admin-only until a separate role decision; never grant review to anyone new.
- REVIEW (stage/edit/notes) and APPROVAL (approve/vendor/check/reconcile) are separate permissions; widening review must never widen approval or writes.
- SUPERSEDED same day: EVERY manual check-detail change (payee, printed name, address, amount, printed memo, and restoring an original) needs a nonblank internal reason note, linked to an immutable audit entry (who, when, before/after). Notes and audit are append-only; corrections are new notes referencing the original.
- Internal notes must never appear in the printed memo, draft hash, QuickBooks payloads, events/log messages, mail or exports. The memo stays separately editable.
- Changed check details (memo included) need reapproval; a notes-only entry does not.

## Batch summary email (Tyler, 2026-12-04)
- One email per approved batch, after results are known, to info@mintprintworks.com ONLY (shared Mint inbox; superseded tyler@ the same day; no cc/bcc). Claim-before-send; an unconfirmed send is recorded and never auto-resent; a repeated request id returns the existing batch.
- Statuses stay distinct: queued = QuickBooks read-back confirmed (Print Later; never "paid"/"printed"), held, failed (definite rejection), unconfirmed = reconciliation needed, purchase never retried.
- Shared inbox ⇒ aggregate-only email: batch reference, when, verified queued count + total, held/failed/uncertain counts, Hub link. No per-item lines (no store/payee names, event ids, addresses, notes, banking, credentials). The link carries only the batch id and must never confer access.
- Development uses a preview mailer (message stored on the batch, nothing sent). A live sender and the Hub base URL for the link are not approved yet.

## Money-safety holds (2026-12-05)
- Safety lookups validate EACH record: an open bill/payment whose balance, amount, vendor or payee can't be read confidently holds the draft; it is never skipped as "probably unrelated".
- The duplicate-check marker search spans ALL payees, so an earlier check to a different payee still blocks after Hub state loss.
- The uncertain lock is persisted BEFORE the request is sent (attempt counted); it blocks edit/stage/approve/confirm/create across restarts. Only a read-only reconcile that finds the record clears it; not finding it keeps the lock.
**Why:** Tyler required that an uncertain write is a stop for reconciliation, never permission to send a duplicate.

## Existing vendor under a different name (Tyler approved, 2026-12-13)
- Suggestions require an ACTIVE vendor at the payee's exact mailing address; name evidence (Company field, initials, name in Chipply/Printavo names) is shown but never decides. The Hub never auto-picks and never edits the vendor.
- An admin choice (link or "create new anyway") needs a reason, is bound to the payee name + address, and goes stale on any change. "Create new" only dismisses the candidates listed at the time; a new candidate re-holds.
- **Why:** GCCSA case — exact-name reuse would have created a duplicate of an existing school vendor.
- **How to apply:** a linked vendor prints its OWN print-on-check name; every confirmation, batch item and weekly-cycle snapshot must carry that printed name, not the draft's. Summaries omit `linkedVendor` when not linked so old confirmations compare equal.
- Strict field-by-field address equality found NO candidate for GCCSA in production: QuickBooks vendor addresses often put the name on Line1 or spell "Drive". Candidate matching uses a tolerant all-lines match (street, city, state, ZIP5 all required); name-only vendors at other addresses are shown as non-selectable near misses.
- Real QuickBooks has >1000 Purchases in the payment-history window, so single-page "fail closed at 1000" reads blocked every existing-vendor link. All provider list reads page through (STARTPOSITION, dedupe by Id, fail closed only past 50 pages).
- Earlier-payout lookback is 30 days (Tyler, 2026-12-14: stores pay out only after close, so no need to look further). Old company-file history contains records that fail strict validation (502), so long lookbacks are both slow and brittle. **Why:** Tyler decided. **How to apply:** don't widen the window without asking him.
- Production second-confirmation summaries are stored in JSONB (keys reordered), so they MUST be compared with canonical key-sorted JSON; plain JSON.stringify made every live confirmation "stale". The production test store now simulates JSONB key order — keep it that way.
- Default memo is "Merch Sales Proceeds - Nice Work!" (Tyler, 2026-12-14).
- QuickBooks read-backs (check RemitToAddr, vendor BillAddr) often carry the payee name on Line1 with the street shifted down; strict field-by-field address equality caused a false readback_mismatch on the first live check. Use the tolerant all-lines address comparison and record WHICH field differed in the uncertain event.
- QuickBooks TxnDate is the company-local (Eastern) date; Hub timestamps are UTC. Never use approvedAt.slice(0,10) as a TxnDate lower bound — evening approvals land on the next UTC day and the search misses the check. Use the 30-day marker lookback, and prefer the resultId logged at creation.
