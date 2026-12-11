# Isolated AutoPrint correction browser harness

Verifies the production `AutoPrintFollowupPanel` (MERCH status/category
correction) and its generated API hooks with an authorized admin session,
without Clerk, live APIs, a database, Printavo, or printers.

```sh
pnpm --filter @workspace/hub run test:followup
```

The config starts the isolated Vite server on port 5181 and uses the system
Chromium (`CHROMIUM_EXECUTABLE_PATH` or `chromium` on PATH) when Playwright's
own browser is not installed. Screenshots go to `/tmp/autoprint-followup`.

## Safety boundaries

- `identity.ts` replaces staff identity and the Clerk hook; the Clerk SDK never
  loads, so no sign-in or OTP email is possible. Identity comes from
  `test-admin` / `test-role` in localStorage, set per browser context.
- `mock-server.ts` runs in the Playwright process and answers only the four
  correction endpoints from synthetic in-memory state shared by all contexts
  (so two "admins" see one history). Every other API path returns 501 and is
  recorded; all non-localhost traffic is aborted (web fonts are expected).
- The mock emulates the server contract (actor-bound one-shot previews,
  per-invoice holds, unknown category outcomes, status-job reconciliation on
  history reload, recovery reviews). Real atomicity, locking, and restart
  behavior are verified against PostgreSQL by
  `pnpm --filter @workspace/api-server run test:auto-print-followup-db`.

## Journeys

1. Select three invoices, preview (2 ready, 1 blocked), confirm: queued,
   review-required, and blocked outcomes; history survives a reload.
2. Two admins preview the same invoice; the second confirmation is blocked by
   the first admin's hold, and a stale preview cannot apply after it finishes.
3. A confirmation applied server-side whose response is lost shows "outcome
   unknown, do not retry", sends exactly one confirm, and the history refresh
   shows the real result; an expired preview shows the stale (409) message.
4. Another admin reloads, cannot re-preview the held invoice, and resolves it
   through Review & Resolve; the original entry shows "continued in recovery".
5. Staff and managers see no panel and make no correction requests.
