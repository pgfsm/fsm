# ADR-003: Deno Only, with the Supabase CLI Pinned in `scripts/supabase-cli.ts`, for `database-src`

**Status:** Accepted **Date:** 2026-12-19 **Supersedes:**
[ADR-002](adr-002-nodejs-npm-pinned-supabase-cli.md) **Issue:**
[#827](https://github.com/pgfsm/fsm/issues/827)

---

## Context

ADR-002 (2026-07) kept `packages/database-src` on Node + npm for one reason: the
Supabase CLI ships as an npm package, and npm's `node_modules/.bin` +
`package-lock.json` was the only way to get one pinned CLI binary for every
contributor and CI. Deno's npm support, it found, was for importing modules, not
for running a pinned native CLI.

Two things changed:

1. **The `supabase` npm package changed shape.** Since about 2.10x it is a small
   JS launcher (`dist/supabase.js`) plus one binary package per platform
   (`@supabase/cli-darwin-arm64`, `@supabase/cli-linux-x64`, …), declared as
   optionalDependencies at exactly the launcher's version, with no install
   script. The launcher uses only Node APIs Deno implements, so
   `deno run -A npm:supabase@2.114.0 --version` prints `2.114.0`: Deno fetches
   the launcher and the matching platform binary into its cache and runs it.
2. **Most of the package's tooling moved to Deno anyway**: the version flow
   (`supabase-restart-with-diff.ts`), the dump, the compare, the version check,
   the sim build and the stress harness. npm was left installing the CLI and
   starting `tsx` for a few scripts, which run unchanged under Deno.

Keeping npm meant two package managers in one package, two pins that drifted
(`package.json` said `^2.114.0`, `deno.json` a stale `npm:supabase@2.19`), and a
`package.json` that also switched Deno into `node_modules` mode, so the Deno
scripts failed with "Could not find … in a node_modules folder" until someone
ran `npm install`.

The CLI version still has to be exact. It picks the local Postgres image
(2.114.0 → `supabase/postgres:15.8.1.085`, hence pgmq 1.4.4, which
`install-test/Dockerfile` and the sim build test rely on), and it shapes the
`db diff`, `db dump` and `gen types` output we commit (the 2.19 → 2.109 bump
rewrote about 1,000 lines of `generated/database.types.ts`). `config.toml` also
sets a minimum (the 1.131.5 incident in ADR-002).

One Deno detail decides where the pin lives. This repo doesn't commit
`deno.lock` (#479), and an unversioned `npm:supabase`, or one taken from
`deno.json`'s import map, resolves through whatever the local `deno.lock` holds
(tried: with the import map at 2.113.0, `deno run npm:supabase` still ran the
locked 2.114.0). Without a lockfile, as in CI, it would take the newest release.
Only a fully versioned specifier, `npm:supabase@2.114.0`, is a pin.

---

## Decision

1. `packages/database-src` runs on **Deno only**: no `package.json`, no
   `package-lock.json`, no `node_modules`. Every former npm script is a deno
   task in `deno.json`, with `--env-file` in place of `dotenv-cli` and Deno in
   place of `tsx`.
2. The Supabase CLI is pinned to **one exact version, in one place**:
   `SUPABASE_CLI_VERSION` in `scripts/supabase-cli.ts`, run as
   `deno run --allow-all npm:supabase@<version>`. Nothing pins it in `deno.json`
   or calls an unversioned `npm:supabase`.
3. **Every caller goes through `scripts/supabase-cli.ts`**: the `supabase:*`
   deno tasks run it as a command line (`deno task supabase <args…>` for
   anything else), and the scripts that call the CLI
   (`supabase-restart-with-diff.ts`, `supabase-dump-for-full-version.ts`) import
   its `SUPABASE_CMD` / `supabaseArgs()`. ADR-002's rule stands: never a bare
   `supabase` from `PATH`.
4. The package metadata the release scripts read from `package.json` (name,
   description, author) moves to `scripts/package-meta.ts`; the licence moves to
   `deno.json`, where `scripts/check-licenses.ts` already looks.
5. Renovate keeps ignoring Supabase packages (`renovate.json`): the CLI is
   bumped by hand, with `generated/database.types.ts` regenerated in the same
   change.

---

## Consequences

### Positive

- One runtime and one pin. CI's database jobs and the release build drop
  `npm install`.
- The Deno scripts no longer depend on a `node_modules` folder being present and
  up to date.
- The CLI version is visible and greppable in one TypeScript constant, next to
  the reason it must be exact.

### Negative / Trade-offs

- No integrity hashes for the CLI: with `deno.lock` uncommitted, the exact
  version string is the pin, where `package-lock.json` also recorded a hash. The
  platform binary is still pinned exactly, by the launcher's own
  optionalDependencies. Committing a lockfile for this package alone isn't
  possible while it is a member of the root Deno workspace (one lockfile, at the
  root).
- The first run on a machine (or a CI runner) downloads the CLI into Deno's
  cache, as `npm install` did.
- Every CLI call starts a Deno process that starts the binary:
  `supabase --version` takes 0.4–0.9 s in all, once cached.
- The repo still needs Node, for npm publishing and
  `packages/fsm-proto-codegen`; only this package stops using it.

---

## Alternatives Considered

| Option                                                        | Why Not Selected                                                                                                                                                      |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep Node + npm (ADR-002)                                     | Two package managers and two drifting pins in one package, and `package.json` forcing Deno into `node_modules` mode, for a CLI Deno now runs directly.                |
| Pin through `deno.json`'s import map (`npm:supabase@2.114.0`) | `deno run npm:supabase` / `deno x supabase` don't take the import map's version; they resolve through `deno.lock`, which isn't committed, so CI would get the newest. |
| `deno x supabase@2.114.0` in each task                        | Works, but repeats the version in every task and script instead of one constant.                                                                                      |
| Install the CLI with Homebrew or Supabase's install script    | Global installs with no per-repo pin: the failure ADR-002 documents.                                                                                                  |

---

## Sources

- Supabase CLI npm package: https://www.npmjs.com/package/supabase (launcher
  `dist/supabase.js`, platform packages `@supabase/cli-*`)
- `packages/database-src/scripts/supabase-cli.ts` — `SUPABASE_CLI_VERSION`
- Issue #827 and its PR
