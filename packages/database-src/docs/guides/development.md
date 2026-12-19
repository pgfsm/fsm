# Development Setup

## Runtime requirements

This package runs on Deno only, pinned via
[proto](https://moonrepo.dev/docs/proto/overview) in the repo root's
`.prototools`, plus Docker for the local Supabase. To install every pinned tool:

```bash
proto install
```

There is no install step: the Supabase CLI is pinned in
`scripts/supabase-cli.ts` and fetched from npm by Deno on first use (ADR-003).
Any Supabase CLI command runs through it:

```bash
deno task supabase --version
deno task supabase status
```

## Local Supabase

```bash
# Start local Supabase (reads credentials from .env)
deno task supabase:start:env

# Stop local Supabase
deno task supabase:stop

# Reset DB and re-run all migrations from scratch
deno task supabase:db:reset

# Apply pending migrations without a full reset
deno task supabase:db:migrate

# Generate TypeScript types from the live schema — run after any PG change
deno task supabase:gen:types
```

### Test data

```bash
# Seed three fake users into Supabase Auth
deno task supabase:db:addfakeusers

# Remove those fake users
deno task supabase:db:deletefakeusers
```

## Checks before a PR

```bash
deno task verify    # type-check every script, the Deno tests, check:version
deno task test:db   # the Deno tests including the DB-backed ones (needs
                    # DATABASE_URL, read from ../../.env)
```

CI runs the same type-check (`deno task check`) and tests.

## Testing (pgTAP)

Tests live in `supabase/tests/` — the directory name the Supabase CLI's pgTAP
runner hardcodes (`supabase test db` mounts `supabase/tests` directly; it can't
be pointed at an arbitrarily named folder). One file per file in
`supabase/schemas/`, sharing the same basename, nested under the same numbered
concern directory as its schema file (e.g.
`schemas/10_ext_helper/20241218134636_fsm_advisory_lock_helper.sql` →
`tests/10_ext_helper/20241218134636_fsm_advisory_lock_helper.sql`). Schema files
not yet grouped into a concern directory keep their matching test file flat at
`tests/` top level too. `tests/000_setup.sql` bootstraps the `pgtap` extension
and always runs first (pg_prove discovers files recursively and runs them in
alphabetical order, and `000_setup.sql` sorts before every concern directory).

```bash
# Local Supabase must already be running (deno task supabase:start:env)
deno task supabase:test:db
```

Each test file wraps its assertions in `begin; ... rollback;` so behavioral
tests never leave data behind in the shared local dev database. Two tiers,
applied depending on what the schema file defines:

- **Structural** (`has_table`, `has_column`, `col_type_is`, `has_function`,
  `has_trigger`, `has_type`) — for every schema file, proving the objects it
  creates exist with the right shape.
- **Behavioral** (`results_eq`, `throws_ok`, `lives_ok`) — for files with real
  logic, exercising representative inputs/outputs.

The 5 fully-commented-out reference/changelog files in `supabase/schemas/` (no
live objects) intentionally have no matching test file.

## Making schema changes (day-to-day)

Schema source files live in `supabase/schemas/` — they are the source of truth.
Migrations in `supabase/migrations/` are generated output; never hand-edit them
to add schema logic.

1. Edit the relevant file in `supabase/schemas/`
2. Create the new fsm_core version — the upgrade script, the full scripts and
   regenerated types in one step (it restarts the local Supabase):
   ```bash
   deno task generateBothPgextAndFullsqlscript patch   # or minor / major
   ```

> Every schema change is a new version. See [release.md](./release.md) and
> [`docs/schema-change-propagation.md`](../../../../docs/schema-change-propagation.md)
> §B for what the diff misses.
