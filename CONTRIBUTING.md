# Contributing to FSM Framework

Thank you for your interest in contributing! This document explains how to get
involved.

## Contributor License Agreement (CLA)

Before your first Pull Request can be merged, you must sign the
[Contributor License Agreement](CLA.md).

**How it works:** When you open a PR, the cla-assistant bot will automatically
post a comment asking you to sign. Click the link, authenticate with GitHub, and
you're done. It takes about 30 seconds and only needs to happen once.

The CLA grants us the rights needed to maintain, relicense, and commercialize
the project while keeping it open source. Without it, we cannot accept your
contribution.

---

## Getting Started

### Prerequisites

This repo uses [proto](https://moonrepo.dev/docs/proto/overview) to manage
language versions. Install it first, then let it pin the correct versions
automatically.

Key runtimes:

- **Deno 2.9.7** — API server, compiler, and `packages/database-src` (including
  the pinned Supabase CLI, which runs through Deno)
- **Node 26.13.1** — npm publishing and `packages/fsm-proto-codegen`
- **npm 11.21.3** — pinned separately from Node's bundled npm: CI stages npm
  releases through trusted publishing, which needs >= 11.21.0 (#719)
- **Rust 1.99.1** — `packages/database-src-extension` only

### Pre-commit hooks

We use [prek](https://github.com/j178/prek) (`prek.toml`) to run fast local
checks on commit: **gitleaks** (secret scan), **deno fmt**, **cargo fmt**, and
**actionlint** on `.github/workflows/` changes. Install once with
`prek install`. prek builds actionlint with Go on first use. It runs shellcheck
on `run:` scripts only when `shellcheck` is on your `PATH`; CI's prek job always
has it.

The hooks assume the pinned toolchain is on your `PATH` (which `proto` handles
in your shell). **If your GUI git client reports `deno`/`cargo` not found on
commit**, it isn't inheriting your shell `PATH` — a known limitation of version
managers with desktop apps. Fix it by committing from a **terminal**, or launch
your editor from an activated shell (e.g. `code .`). Windows users installing
via proto/rustup get the shims on the user `PATH` automatically.

### Optional: automatic worktree cleanup

`AGENTS.md` has agents (and you, if you pair with one) create a git worktree per
issue under `.claude/worktrees/`. These accumulate over time as PRs merge, and
cleaning them up by hand is easy to forget. If you'd rather it happen
automatically:

```bash
.claude/scripts/install-fsm-worktree-cleanup.sh
```

This registers a job that runs every ~2 days (`launchd` on macOS, `crontab` on
Linux) and, for each worktree, checks its branch's PR: if merged, it removes the
worktree and deletes the local branch — **it never deletes the remote branch**,
matching the cleanup policy in `AGENTS.md`. Worktrees with uncommitted or
unpushed changes are left alone. Logs go to `.claude/worktree-cleanup.log`
(git-ignored).

On Windows, run the installer inside WSL (with `git`/`gh` installed and
authenticated there) — see the comment at the top of the script for the Task
Scheduler + WSL setup. This step is entirely optional; skip it if you'd rather
clean up worktrees manually.

### Running the project

```bash
# API server (port 9999)
cd packages/fsm-api-ts
deno task start

# Local database
cd packages/database-src
deno task supabase:start

# Load the example FSMs (creditCheck, carVitals, taskMachineConfig) into the
# local DB — required before running apps/fsm-core-example's DB-backed tests
deno task load

# Tests
deno test
```

The example FSM tests under `apps/fsm-core-example/fsm/*/v*/*-test.ts` compare
live DB behavior (`macrostepV2`, `resolveStateValue`, worker journeys) against
the FSM's own XState machine, so they need that FSM's `fsm.json` already loaded
into `fsm_core.fsm_states`/`fsm_transitions` — otherwise they fail with
`undefined` results rather than a useful error. `deno task load` (defined in
`apps/fsm-core-example/deno.json`) re-runs the compiler's `load` command against
every FSM in `apps/fsm-core-example/fsm/`; it's idempotent, so re-run it any
time you reset the local DB (`supabase:db:reset`) or change an example FSM's
`fsm.json`.

See [CLAUDE.md](CLAUDE.md) for the full command reference.

---

## How to Contribute

### Reporting Bugs

Open an issue with:

- A clear description of the problem
- Steps to reproduce
- Expected vs actual behavior
- Environment info (OS, Deno version, DB version)

### Suggesting Features

Open an issue describing:

- The problem you're trying to solve
- Your proposed solution
- Any alternatives you considered

We discuss features in issues before implementation work begins.

### Submitting Pull Requests

1. Fork the repository and create a branch from `main`
2. Make your changes
3. Ensure tests pass: `deno test`
4. Open a PR — the CLA bot will prompt you to sign if you haven't already
5. Address any review feedback

**PR guidelines:**

- Keep changes focused — one logical change per PR
- Write clear commit messages explaining _why_, not just _what_
- Do not add features, refactors, or abstractions beyond what the PR requires
- No new comments unless the reason is genuinely non-obvious

---

## Code Style

- **TypeScript**: Follow existing patterns in the codebase
- **Naming**: Follow the PG→TS naming conventions in [CLAUDE.md](CLAUDE.md)
- **No comments** unless the WHY is non-obvious (a hidden constraint, workaround
  for a specific bug, subtle invariant)
- Run `deno fmt` before committing

---

## Required Checks

Every PR runs two automated gates that must pass before it can be merged:

- **CLA Assistant** — verifies you've signed the [CLA](CLA.md). If not, the bot
  comments with a signing link; sign once and future PRs are cleared
  automatically.
- **REUSE Compliance** — verifies every file has declared copyright + license
  info. New files are covered automatically by the catch-all in `REUSE.toml`. If
  you add third-party code under a different license, add its text to
  `LICENSES/` and a matching `[[annotations]]` block in `REUSE.toml`.

## For Maintainers

These two checks are only enforced if `main` has a branch protection rule
requiring them. To enable it (**Settings → Branches → Add branch ruleset** for
`main`):

1. **Require a pull request before merging** — no direct pushes to `main`.
2. **Require status checks to pass**, and mark these as required:
   - `CLA Assistant`
   - `REUSE Compliance`
3. **Require branches to be up to date before merging** (recommended).

Without this rule the checks are advisory only — a red ✗ would not actually
block a merge.

## License

By contributing, you agree that your contributions will be licensed under the
licence of the path they change, and under the terms of the [CLA](CLA.md). The
engine (`packages/database-src`, `packages/database-src-extension`,
`packages/fsm-api-ts`, `packages/fsm-async-worker-gateway-ts`) is
[AGPL-3.0-only](LICENSES/AGPL-3.0-only.txt); everything else is
[Apache-2.0](LICENSES/Apache-2.0.txt), including fsm_core's contract files
(`fsm.machine.schema.*.json`, `xstate.machine.schema.json`, `generated/`) inside
`packages/database-src`. [LICENSE](LICENSE) and `REUSE.toml` give the exact
mapping (SPEC-017).

The CLA is what lets the project also offer the engine under a
[commercial licence](COMMERCIAL.md). Contributing doesn't give you rights to the
project's names; see [TRADEMARKS.md](TRADEMARKS.md).
