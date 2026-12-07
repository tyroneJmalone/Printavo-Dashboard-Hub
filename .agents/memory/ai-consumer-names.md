---
name: AI consumer token names
description: Why a revoked token's name can be reused and why the create route reported a generic error.
---
Consumer names are unique only among non-revoked tokens (partial unique index), so a revoked token can be replaced under the same name. Drizzle wraps Postgres errors, so the constraint name is on `err.cause.constraint`, not the message.
**Why:** Tyler revoked Tyrone's token and got "Couldn't create consumer" (an unhandled 500) when recreating it; there is no regenerate option.
**How to apply:** drizzle push will not change an existing index predicate; production still has the old full unique index until recreated by hand.
