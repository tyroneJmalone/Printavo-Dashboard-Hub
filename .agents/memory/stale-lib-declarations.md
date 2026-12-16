---
name: Stale lib declarations break per-artifact typecheck
description: Why a single artifact's typecheck can report missing api-client-react exports even though generated code is current.
---
Artifacts resolve `@workspace/api-client-react` types through the project reference's gitignored `lib/*/dist` declarations. Running one artifact's `tsc -p` alone reads whatever stale dist exists, producing "no exported member" + implicit-any errors even when the tracked generated client is up to date.

**Why:** hub typecheck showed ~26 phantom errors; regenerating changed no tracked files — only `tsc --build` of the lib fixed it.

**How to apply:** before regenerating or editing the spec, run `pnpm run typecheck:libs` (or `tsc --build lib/<pkg>`). The hub typecheck script now rebuilds its referenced lib first; other artifacts' scripts don't yet.
