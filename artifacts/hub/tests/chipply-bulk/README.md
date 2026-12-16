# Bulk fetch and Payee Review browser check

From `artifacts/hub`, run:

```sh
pnpm exec vite build --config tests/chipply-bulk/vite.config.ts --outDir /tmp/hub-bulk-fixture
pnpm exec vite preview --config tests/chipply-bulk/vite.config.ts --outDir /tmp/hub-bulk-fixture --host 127.0.0.1 --port 5193
```

Open the preview root in a clean browser at 1366×800 and again at 390×844. Start at `/` each time; navigation changes the path. The test runs automatically and displays PASS or FAIL at the bottom. It uses DOM clicks with hit testing, not touch-device emulation. The mock advances from one finished store to two while away from Stores; this checks refetch on navigation, not elapsed polling intervals.

Only use the isolated build. It aliases the admin identity, replaces fetch with in-memory responses and blocks network connections and external fonts via CSP. An external font warning is expected. No Hub server, sign-in or provider connection is required.
