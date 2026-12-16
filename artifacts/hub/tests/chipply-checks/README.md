# Isolated Finance → Chipply Checks browser harness

Verifies the production `FinanceChipplyChecks` page (AppShell, This week,
Needs attention, Recently queued, store drawer, confirmation dialogs, draft
editor, Admin & setup) as a signed-in admin, without Clerk, a live API, a
database or QuickBooks.

```sh
pnpm --filter @workspace/hub run test:chipply-checks
```

The config starts the isolated Vite server on port 5182 and uses the system
Chromium (`CHROMIUM_EXECUTABLE_PATH` or `chromium` on PATH). Screenshots go to
`/tmp/chipply-checks`.

## Safety boundaries

- `identity.ts` replaces staff identity and the Clerk hook; the Clerk SDK never
  loads, so no sign-in or verification-code email is possible.
- `mock-api.ts` replaces `fetch` before React renders and never calls the real
  one. It serves the synthetic development stores (`fixtures.ts`, invented
  organizations and "Example" addresses) in each review state and emulates the
  stage / approve / vendor / check / reconcile / edit transitions in memory.
  Unmocked reads return 501, unknown writes 403; the spec also aborts every
  non-localhost request.
- Server-side permission checks, hashing and QuickBooks behavior are covered by
  the API server's own tests, not here.

## Journeys (desktop 1440×900 and phone 400×860)

1. No horizontal scrolling on the page, with the drawer open, with the edit
   form open, and with Admin & setup expanded.
2. Clicking a This week row (table on desktop, stacked card on phone) opens the
   side drawer fully inside the viewport.
3. Approve → Create vendor → Create check each open a dialog that is the top
   element over the drawer; Cancel and Escape close only the dialog; the
   requests carry the same draft hashes as before.
4. Edit draft saves inline and returns the store to "Approve"; Reconcile and
   Stage behave as before (Stage on a held store shows its hold).
5. Recently queued opens the same drawer.
6. Admin & setup stays open across a reload, and stays closed after closing it.

7. Production mode (`localStorage["test-env"] = "production"`, synthetic data
   only: environment "production", `requireWriteConfirmation` true, live
   company "SYNTHETIC Live Test Co."): Create vendor / Create check → Continue
   asks `/confirm`, then a second "Write to QuickBooks" dialog (company, payee,
   printed name, amount, accounts) sits over the drawer with no horizontal
   scrolling. Cancel and Escape close only that dialog and write nothing;
   Write sends the issued `confirmationId` exactly once (the mock treats
   confirmations as single-use). The production-only Check settings panel under
   Admin & setup shows the chosen accounts and per-check limit.

## Findings fixed while running this

Clicking Cancel (or any button) in a confirmation dialog also closed the store
drawer a moment later: the dialogs render outside the drawer, so the drawer
treated the click as an outside click. The shared `SheetContent`
(`src/components/ui/sheet.tsx`) now ignores outside interactions that land
inside any dialog or alert dialog, so every Hub drawer gets the same guard.

The first confirmation dialog briefly switched to "Reconcile by reading
QuickBooks?" (and the live dialog lost its values) while animating closed,
because the page cleared its state before the fade-out finished. Both dialogs
now keep their last wording until they are gone.
