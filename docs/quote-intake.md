# Quote intake — development-only first pass

Status: **built and tested in development only, with synthetic data.** Not
published, not connected to a real mailbox, not used with real customers.
Nothing in this pass sends email, contacts a customer, or writes to Printavo.

## What it does

Tyler asks for a quote in one of two ways:

1. **By voice.** An approved assistant turns the spoken request into a small
   structured hand-in with a stable request reference.
2. **By an internal comment in a Missive work conversation**, for example
   "Tyrone, please create a quote" followed by labeled lines
   (`Customer:`, `Contact:`, `Style:`, `Color:`, `Qty:`, `Sizes: S 8, M 14`,
   `Decoration: Front, Screen print, 2 colors`, `Due: 2026-12-30`,
   `Reorder of:`, `Changes:`, `Same as before: yes`). See
   "Missive handoff" below.

The Hub then:

- keeps **one open request per source** (the same voice reference or Missive
  conversation never creates a second request);
- lists **exactly what is missing**: customer, contact, garment, quantity, size
  breakdown, decoration, an ambiguous or unknown prior job, what is changing on
  a reorder, or a Hub approval;
- shows a **preview** (never sent) of one clarification email to
  `tyler@mintprintworks.com`, with the subject `New quote request | <short job name>`
  and the request reference (for example `QI-A1B2C3`) in the body;
- applies a later answer to the **same request and the same draft**. A replayed
  answer, or a duplicate hand-in, is ignored. An answer from a different
  conversation is refused;
- when everything is known, **hands off to the existing AI Quote Drafts
  review** as a normal draft. The usual review, pricing, customer verification
  and the typed `CONFIRM QUOTE` step stay exactly as they are.

Email and reply text is **reference data only**. Phrases such as "approved",
"go ahead" or "send the quote" are logged as reference-only notices and change
nothing.

## Missive handoff (December 7, 2026)

The earlier "flagged email" source was retired. The only Missive source is now
an **internal comment by the verified account owner** (Tyler) in one
**explicitly selected** work conversation.

What counts:

- **A new request**: Tyler's own comment with a line addressed to Tyrone asking
  for a quote ("Tyrone, create a quote", "@Tyrone please make a quote", "Hi
  Tyrone: draft a new quote"). A mention such as "did Tyrone create a quote?" or
  "Tyrone, don't create a quote" does not count.
- **An answer**: Tyler's own later comment in the **same conversation** that
  includes **exactly one** request reference (`QI-XXXXXX`).

What never counts: labels (including the private @Tyrone label, which the Hub
cannot see and does not use), other teammates' or customers' comments, quoted
lines (`>`), email messages and headers, display names, comments older than 7
days or written before December 7, 2026, comments from another conversation,
and comments with two different references.

Identity is the comment author's **Missive user id** as returned by the
connection, compared with the owner's own user id. Names and email text are
never used.

Comment text is **quote information only**: labeled lines fill in fields, the
rest is kept as reference text, and anything it asks for (send, approve, go
ahead) is ignored and logged. Parsing is fixed rules, with no AI; a label the
Hub cannot read (for example `Sizes: a few smalls`) is listed as "could not
read" instead of guessed.

Two paths, and which one works:

- **Direct path (works in development, needs one live check):** on the Quote
  Intake page an admin pastes one Missive conversation link or ID and presses
  **Check comments**. The Hub confirms the conversation is already in Hub
  correspondence and that this admin is allowed to read it, then reads only
  that conversation's recent comments through the **existing** Missive
  connection (read-only). It finds which existing connection belongs to Tyler
  by asking Missive "who am I" for each one. If none of them is Tyler's, it
  stops with a clear message and reads nothing. Each check is one manual
  action; nothing scans in the background and the hourly automation is not
  involved.
- **Assistant path (fallback):** the existing scoped assistant tools accept a
  `missiveComment` evidence block (conversation id, comment id, author user id,
  created time, text) from an authorized reader such as Dot. The Hub checks the
  author id against Tyler's Missive id in its own directory copy, checks the
  wording and age, and compares with its own copy of the comment if it has one
  (a mismatch is refused). The history shows whether the comment was
  "matched against the Hub's own copy" or only "author id matched".

Duplicates: one request per conversation. Re-checking the same conversation,
two checks at the same time, or a replayed assistant hand-in change nothing. A
second request comment in the same conversation points back to the open
request. Manual draft edits, exact customer and prior-job matching and Hub-only
reorder approval are unchanged.

## Reorders

A reorder needs all of the following before a draft is made:

- an **exact** customer match (a partial or ambiguous name is listed as missing);
- **one** prior job. A generic phrase like "the futsal shirts from last time"
  matches both synthetic ISC Futsal jobs (SYN-9101 training shirt and SYN-9102
  game jersey), so both are listed and the request waits;
- **what is changing**, computed from the prior job (for example
  `Color: True Navy → True Royal`, `Size M: 10 → 16`), or an explicit
  "identical to before";
- an **approval in the Hub by an admin**. The approval is tied to that exact
  customer, prior job and list of changes. If a later answer changes any of
  them, the approval is cleared and the draft is not touched until someone
  approves again. Email or assistant input can never approve.

## Protection of human edits

The intake remembers which draft revision it last wrote. If someone edits the
draft in the Hub, or Printavo creation has started, a later answer is kept on
the intake only and logged as "answer kept on intake (draft not changed)". It
never overwrites a human edit.

## How the assistant authenticates

- The assistant uses the **existing Hub context-layer consumer token**
  (`Authorization: Bearer hubctx_…`). The Hub stores only a hash of the token.
  Tokens are created, rotated and revoked by an admin in
  **Settings → AI Connections**.
- The two tools, `submit_quote_intake` and `answer_quote_intake`, are
  **internal-tier only** and need an **explicit scope**. A wildcard (`*`)
  token does **not** get them. They also refuse any call that is not from a
  token-authenticated consumer.
- The tools only exist when the server is **not** a published deployment and
  not a production build. The review pages and API routes return "not found"
  in a published deployment.
- The assistant never receives Printavo, Missive, QuickBooks or email
  credentials. It can only hand in facts and read back the gaps, the preview
  text and a review link.
- **No token was created in this pass, and no secrets or settings were
  changed.** To try it with a real assistant later, an admin would create a
  development consumer whose scopes list exactly `submit_quote_intake` and
  `answer_quote_intake`.

## Synthetic-only safeguards

- Every hand-in must say `synthetic: true`. Customers, contacts and prior jobs
  come from a fixed synthetic list (ids start with `syn-` / `SYN-`, emails use
  the reserved `.invalid` domain). No real customer lookup, vendor catalog or
  AI call is made.
- Drafts created from the intake carry a production note
  "SYNTHETIC TEST DATA — do not confirm", leave the customer unselected and
  have no pricing matrix, so the existing review warnings keep
  `CONFIRM QUOTE` blocked. On top of that, the `CONFIRM QUOTE` route refuses
  any draft linked to a synthetic or unfinished intake (development only).

## Where to see it

Development Hub, admin only: **Quoting → Quote Intake (dev)**
(`/ai-quotes/intake`). "Run synthetic demo" replays the scripted voice
hand-ins and synthetic Missive conversations (shaped like what the connection
returns). Running it twice shows every repeat being ignored. "Check one
Missive conversation" is the direct path described above.

## Tests

- `pnpm --filter @workspace/api-server run test:quote-intake` — 35 tests (including 12 for the mock Printavo handoff) with
  in-memory storage; the database, Missive client and mailbox permission
  modules are blocked, and the Missive reader is tested with a stubbed
  transport.
- `pnpm --filter @workspace/api-server run test:quote-intake-db` — the real
  Postgres store, unique indexes and locks, inside a transaction that is always
  rolled back.

## Simulated voice test (Dec 7, 2026)

`pnpm --filter @workspace/api-server run harness:quote-intake-voice` runs the
Soccer Palooza voice payload against the **development** database. It first
proves unauthorized callers are refused, then hands the exact payload in
through the tool's own checks, replays it, and reads everything back. It is
labeled a simulated hand-in because no assistant token exists in development.
Re-running it only adds "duplicate" results; it never creates a second request.

### Giving an assistant access for a real end-to-end test

1. An admin signs in to the **development** Hub and creates a consumer in
   **Settings → AI Connections**: internal tier, scopes exactly
   `submit_quote_intake` and `answer_quote_intake` (no `*`), and a low rate limit.
2. The token is shown once. The admin pastes it directly into the assistant's
   own secret store or connector settings. It is never pasted into chat, email,
   documents or code.
3. The assistant reaches the development Hub through its URL at
   `/api/context/mcp`. The development URL is private and only works while the
   API server is running. If the assistant runs outside Replit, use a
   development external access token rather than making the development URL
   public.
4. After the test, revoke the consumer in Settings → AI Connections. A published
   deployment never exposes these tools, even with a valid token.

## Printavo handoff with a mock write (Dec 7, 2026)

On an intake's page, **Printavo handoff (development, mock write only)** has
**Check readiness** and, when every check passes, a typed `CONFIRM QUOTE` field
with **Run mock write**. It reuses the AI Quote Drafts preparation unchanged
(recalculation, readiness, trusted-snapshot comparison, current Printavo
matrix columns and products, the exact `quoteCreate` request). Checks, in
order, cheapest first:

1. development Hub only; 2. not synthetic; 3. nothing missing and handed off;
4. the draft is still open (not already created through AI Quote Drafts);
5. the draft still matches the request (nickname, due date, style, color,
sizes, decorations, contact); 6. the selected customer is the **only**
Printavo customer with that name, matches the requested name, and the
contact is the only one with the requested name on that customer; 7. exact
product and Hub pricing (the existing rules); 8. safe starting state in
Printavo; 9. live writer; 10. no earlier handoff.

Checks 6–7 make the same read-only lookups as CONFIRM QUOTE (Printavo copy,
vendor pricing, Printavo matrices and products) and run only after 1–5 pass.
Checks 8–9 always fail in this pass: the mock is the only writer.

Duplicates and uncertain results: one handoff record per intake, claimed
before the write. A replay returns the same record. A definitive rejection
releases the claim; any other failure stays locked as "uncertain". The mock
writer refuses any request that is not exactly one `quoteCreate`. Mock writes
never change the AI Quote Draft. CONFIRM QUOTE still refuses intake drafts
that are synthetic or not handed off.

Current blockers for a real quote:

- **Intake is synthetic-only.** A real Beercelona request cannot enter intake
  yet; real customer lookup is a separate decision.
- **No safe starting state.** The Hub's `quoteCreate` request sets no status,
  so Printavo applies its default quote status (inferred as `Quote`); setting
  a status needs a second call (`statusUpdate`), which is not atomic and is
  itself a customer-visible change. Printavo's public reference confirms
  `QuoteCreateInput` has no status field (Dec 7). Automations are not exposed
  by the API at all; they need an admin's review in Printavo settings.
- **Purchasing would list it.** `quoteCreate` marks every line
  `need_ordering`, and Hub Purchasing's needs-ordering scan does **not**
  filter out quotes (5 quotes are on it today). A test quote would appear as
  something to order. Fix options (needs a decision, since CONFIRM QUOTE uses
  the same builder): create quote lines with no goods status, or exclude
  quotes from the needs-ordering scan.
- **Portal visibility.** Every Printavo quote has a public link. Tyler
  accepted visibility for the Beercelona test account only (Dec 7); the
  default `Quote` status and zero notifications are still required. The Hub's
  own Reorder Portal lists invoices only.

Smallest controlled proof (nothing created): a read-only schema
introspection of `QuoteCreateInput` for a status field; a manual review of
Printavo automations on `Quote` and of customer-portal quote visibility; then
one approved test quote for the Beercelona test customer, archived after.

## Beercelona live pilot: gated, switched off (Dec 7, 2026)

Tyler approved **one** unsent Printavo test quote for his own Beercelona
customer (Printavo customer 2055118) and his Tyler Gauthier contact (2055118).
The Hub now has the path for it. It stays switched off.

**What changed for intake drafts only**

- **Goods status unset.** Lines leave `productStatus` empty, so the quote never
  shows up in Hub Purchasing's needs-ordering list.
- **Production due time.** It comes only from an admin's review and is never
  worked out from the customer due date.
- **CONFIRM QUOTE is unchanged** for every other draft: lines are still
  `need_ordering` and the production time is still the derived 5 PM Eastern
  on the due date. A Postgres test confirms nothing else in the request
  differs.
- **CONFIRM QUOTE now refuses every intake-linked draft**, so a pilot can't
  slip out through it with need-ordering lines.

**The pilot request.** QI-667BE2 was created in the development Hub database.
It is not synthetic, has source "Hub pilot", and is unique per source.

- Draft: maroon Sport-Tek ST350, S 12 / M 12 / L 76.
- Decorations: screen print, 2-color front, 1-color back.
- Customer due date: Dec 11, 2026.
- Production note: "test quote … do not order".

Nothing was sent to Printavo. QI-09C907 stays synthetic.

**Gates for the live write.** Every one must hold, and they are re-checked at
the moment of writing:

1. Development Hub, admin only.
2. The switch `QUOTE_INTAKE_LIVE_PILOT` is set to exactly
   `create-one-beercelona-test-quote`. It is unset by default.
3. Safe-state evidence (default status, no automations) is recorded in code
   through a reviewed change, never a setting. Today it is `null`.
4. Pinned target: the pilot intake, customer 2055118, contact 2055118 and the
   job name "Soccer Palooza".
5. An admin review recorded for the exact request: digest, total, draft
   revision and production due time. Any price, revision or date change voids
   it.
6. The typed phrase `CREATE BEERCELONA TEST QUOTE`.
7. One live row across the whole Hub, enforced by a partial unique index on
   `mode = 'live'`.

Gates 2 and 3 are checked before anything is read. The request must be
exactly one `quoteCreate`, with no `status` field and every line's goods
status null.

**After the write**

- **Success:** the quote's status is read back, read-only. A status other than
  "Quote" is reported, never changed.
- **Definite refusal** (HTTP 4xx or 429): the claim is released.
- **Anything else** is marked uncertain and **never retried**. A read-only
  reconciliation scans recent quotes and invoices newest-first. It accepts
  exactly one match that is on customer 2055118, has the nickname "Soccer
  Palooza", and was created no earlier than 2 minutes before the claim.
  Earlier same-name jobs and other accounts are ignored. If it finds zero or
  several matches, or the scan is incomplete, the attempt stays locked.

**Pricing preview (read-only, Dec 7)**

The existing Hub rules priced the pilot draft at **$10.4525 each, $1,045.25
total**:

- SanMar garment cost $3.99 × the 1.75 markup = $6.98;
- decoration $3.47 from the "1stPRINTLOC 2025" (2 colors) and
  "AddnlPRINTLOC 2025" (1 color) matrices at 100 pieces.

The readiness re-check stopped at "Printavo pricing matrices could not be
verified": the development Hub has no Printavo API token, because neither a
stored development connection nor `PRINTAVO_API_TOKEN` exists. Product IDs
and matrix-column IDs therefore could not be resolved, and no exact request
was built.

**Still missing for the live write**

- The production due date and time.
- A Printavo connection in the development Hub.
- The safe-state evidence: Tyler confirms the default status and the
  automations in Printavo's settings.
- The admin review.
- The switch.

## Printavo: what must be verified before any live test

The eventual goal is an **editable, unsent Printavo quote**. That requires a
separate, approved test. Before it:

1. **Starting status.** The Hub's quote creation does not set a status, so
   Printavo applies the account's default status for new quotes. The local
   mirror suggests this is the status named `Quote` (11 quotes created in the
   last 90 days still show it). This is an inference and must be confirmed in
   Printavo's status settings.
2. **Status automations.** Check every Printavo automation attached to the
   starting status, and to `🤞 QUOTE - Sent` and `📣 QUOTE - Follow Up 1`.
   Confirm that none of them email the customer, send a payment request,
   create tasks, or notify production when a quote is created in the starting
   status. Order #19004 is banned because a status change there emailed a
   customer.
3. **Other triggers on creation.** Confirm that creating a quote does not
   email the contact (the "send quote" or approval email) and does not create
   anything in connected tools (seps.io statuses, merch store syncs).
4. **Line items.** New line items are created with goods status
   `need_ordering`. Checked Dec 7: Hub Purchasing's needs-ordering scan does
   **not** ignore quotes, so this must be changed before a live test (see
   "Current blockers" above).
5. **Test target.** Real-write testing uses only order #22251
   ("TEST DO NOT ORDER") or a test customer Tyler names. Any new test quote
   should belong to a test customer, not a real one, and should be archived
   after the check.

## Remaining approval steps

1. Tyler reviews this development version.
2. Approve the Printavo checks above, then a single test that creates one
   editable quote for a test customer and is not sent.
3. Separately decide whether to connect real customer and prior-job lookups
   (today they are synthetic).
4. Separately decide on a real assistant token (explicit scopes only).
5. Sending the clarification email, posting Missive comments, or watching a
   mailbox would each be a separate decision. None exists in this pass.
6. One controlled, signed-in development check of a single Missive
   conversation, to confirm which existing connection is Tyler's and that his
   comment author id matches.
