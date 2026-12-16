# Isolated Chipply Checks "Approve & queue" browser harness

Verifies the production Finance → Chipply Checks page (`FinanceChipplyChecks`,
This week card, one-click approval dialog, inline results, Batch history) with
an authorized admin session at desktop (1366px) and phone (390px) widths,
without Clerk, a live API, a database, QuickBooks or email.

```sh
pnpm --filter @workspace/hub run test:chipply-approve
```

The config starts the isolated Vite server on port 5182 and uses the system
Chromium when Playwright's own browser is not installed. Screenshots go to
`/tmp/chipply-approve`.

## Safety boundaries

- `identity.ts` replaces staff identity and the Clerk hook; the Clerk SDK never
  loads, so no sign-in or OTP email is possible.
- `shell.tsx` replaces AppShell (navigation/notifications) and the Browserbase
  pilot panel, which call unrelated APIs.
- `mock-server.ts` answers only the Chipply Checks endpoints from synthetic
  in-memory stores in the **sandbox** environment. Every other API path returns
  501 and fails the test; all non-localhost traffic is aborted. Response shapes
  and messages mirror `api-server/src/lib/finance/chipplyChecks/service.ts`;
  the real write path is covered by the api-server Chipply Checks service tests.

## Journeys

1. Desktop: six selectable rows start ticked; held (missing payee), over-limit
   and already-queued rows have no checkbox. The dialog shows exactly the fresh
   server summary (company, bank/expense accounts, new-vendor badges, printed
   name, skipped store and reason, expiry). Cancel sends no confirmation and
   writes nothing. Confirming shows Queued / Held / Failed / Needs
   reconciliation per store, the page refetches (queued and reconcile rows lose
   their checkbox, reconcile banner appears), Batch history shows the same
   counts, and the used confirmation cannot be replayed.
2. Phone: an unticked row is left out of the request; the dialog fits the
   screen with a reachable confirm button; results and history do not scroll
   horizontally; the unticked store stays ready.
3. A manager sees "not available" and makes no Chipply Checks requests.
