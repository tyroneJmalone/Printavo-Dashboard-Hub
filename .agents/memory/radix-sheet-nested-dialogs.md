---
name: Radix Sheet + sibling AlertDialog dismissal
description: Why a drawer (Sheet) closes when its confirmation dialog's buttons are clicked, and the fix pattern.
---

A Radix Sheet/Dialog closes when the user clicks a button in an AlertDialog that is rendered as a React *sibling* (not inside the SheetContent), even though the AlertDialog is the top layer. Observed in Hub (Chipply Checks drawer): Cancel closed both the dialog and the drawer.

**Why:** the Sheet receives a pointerDownOutside for clicks in the sibling dialog; layer stacking did not suppress it in practice.

**How to apply:** the guard now lives in the shared Hub SheetContent (ignores outside interactions inside any `[role="dialog"]`/`[role="alertdialog"]`, after the caller's own handler). Don't re-add per-drawer guards; if a non-shared Radix Dialog/Sheet is introduced, apply the same pattern, and browser-test that Cancel/Escape leave the drawer open. Note Radix toasts are dismissable layers too: Escape closes an open toast before the drawer.

**Related:** a dialog whose title/body derives from state that is cleared on close (`open={!!pending}`) shows fallback wording during the ~200ms fade-out (Chipply Checks flashed "Reconcile…" when handing off to the live-QuickBooks dialog). Keep the last value in a ref for display; screenshot only after `document.getAnimations()` settle.
