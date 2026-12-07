# Quote intake — development-only first pass

Status: **built and tested in development only, with synthetic data.** Not
published, not connected to a real mailbox, not used with real customers.
Nothing in this pass sends email, contacts a customer, or writes to Printavo.

## What it does

Tyler asks for a quote in one of two ways:

1. **By voice.** An approved assistant turns the spoken request into a small
   structured hand-in with a stable request reference.
2. **By flagging his own work email in Missive.** The assistant hands in the
   facts plus the Missive conversation id and message id. Only
   `tyler@mintprintworks.com` flags are accepted.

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
  answer, or a duplicate hand-in, is recorded and ignored. An answer from a
  different email thread is refused;
- when everything is known, **hands off to the existing AI Quote Drafts
  review** as a normal draft. The usual review, pricing, customer verification
  and the typed `CONFIRM QUOTE` step stay exactly as they are.

Email and reply text is **reference data only**. Phrases such as "approved",
"go ahead" or "send the quote" are logged as reference-only notices and change
nothing.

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
  **Settings → AI context**.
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
(`/ai-quotes/intake`). "Run synthetic demo" replays the scripted voice and
email hand-ins. Running it twice shows every repeat being ignored.

## Tests

- `pnpm --filter @workspace/api-server run test:quote-intake` — 13 tests with
  in-memory storage; the database module is blocked.
- `pnpm --filter @workspace/api-server run test:quote-intake-db` — the real
  Postgres store, unique indexes and locks, inside a transaction that is always
  rolled back.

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
   `need_ordering`. Confirm that Hub Purchasing ignores quotes (it scans
   invoices) so a test quote cannot appear as something to order.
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
5. Sending the clarification email, or watching a mailbox, would each be a
   separate decision. Neither exists in this pass.
