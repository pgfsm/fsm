# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with
code in this repository.

## What This Is

distributed FSM platform where:

1. A single `fsm.json` can have **actors/actions/guards implemented in different
   languages** (TS, Python, Rust, Go…).
2. **Many instances of the same FSM** run concurrently; each instance has its
   own durable queue and is driven forward independently.
3. A worker **starts when an instance is created**, **out-of-band from the API**
   (the HTTP tier never blocks on or owns worker lifecycle).
4. **Database connections (pg Pool objects) are minimized**, even as instance
   count and the number of polyglot actor processes grow.

## Session Workflow

The session protocol — the session-type gate (explore / design-arch /
feature-bug-chore), the spec-driven design path, the issue-driven work path, and
the multi-agent coordination rules — is defined in `AGENTS.md` and applies to
every coding agent, Claude Code included. Follow it exactly; the full text is
imported below. For design/architecture sessions, use the `/design-spec` skill.

@AGENTS.md

## Language & Runtime Management

This repo uses [proto](https://moonrepo.dev/docs/proto/overview) to pin language
versions — root `.prototools` (Deno, Node), root `rust-toolchain.toml` (Rust,
via rustup). Those files are the source of truth; CI installs from them. Never
hardcode toolchain versions here or in workflows.

**Importing `pg`:** put `// @ts-types="@types/pg"` on the line above every
`import … from "pg"` and `await import("pg")`. `pg` ships no types, and Deno
attaches `@types/pg` only when the npm resolution already includes it, which
depends on a gitignored `deno.lock` that CI never has. Without the directive
`pg` silently becomes `any` there (#479). CI and a prek hook enforce it
(`scripts/check-pg-types-directive.ts`), and
`packages/fsm-core-db-ts/test/pg-types.check.ts` fails CI if the directive ever
stops working.

## Architecture

```
apps/
  fsm-core-example/        # Example FSM definitions (sources for test-apps/debug-only) — see CLAUDE.md
test-apps/
  debug-only/              # @pgfsm/cli-generated worker project (sync + TS/Python/Rust/Go async), for debugging — see README.md
  e2e/                     # @pgfsm/cli-generated load project + tools/load.ts for SPEC-007's acceptance suite (#458) — see README.md
  conformance/             # SPEC-018 conformance suite's sync logic, once in TypeScript and once in Python (#744) — see README.md
packages/
  fsm-api-ts/             # REST API (Hono + Deno), @pgfsm/api, bin pgfsm-api, GHCR image + k8s manifests (SPEC-016) — see CLAUDE.md
  database-src/           # PostgreSQL migrations + Supabase config — see CLAUDE.md
  database-src-extension/ # Rust PostgreSQL extension (pgrx) using ltree + pgmq
  fsm-compiler-ts/        # JSON → database object compiler (TypeScript) — see CLAUDE.md
  fsm-core-db-ts/         # Raw pg client helpers (TypeScript) — see CLAUDE.md
  fsm-engine-ts/          # Runs one FSM instance (macrostep, retries; SPEC-006 check) for both fsmlets below, @pgfsm/fsm-engine — see CLAUDE.md
  fsm-sync-worker-ts/     # fsmlet worker runtime library (no bins), sync operations in-process, @pgfsm/sync-worker — see CLAUDE.md
  fsm-sync-worker-gateway-ts/ # fsmlet whose sync operations run in per-language executors over a Unix socket (SPEC-018), @pgfsm/sync-worker-gateway, bin pgfsm-sync-worker-gateway (a project's npm run sync-gateway), AGPL-3.0-only — see README.md
  fsm-sync-worker-sdk-ts/ # TypeScript sync-operation executor for the gateway above (SPEC-018), @pgfsm/sync-worker-sdk — see CLAUDE.md
  fsm-ctl-ts/             # pgfsmctl ops CLI, an API client only (SPEC-016): fsm load|list|get, instance …, key …, scheduler status|register, config profiles (SPEC-005, SPEC-009), @pgfsm/ctl — see CLAUDE.md
  fsm-async-worker-gateway-ts/ # Activity Gateway: async-op worker-registration/dispatch CLIs (@pgfsm/async-worker-gateway) — see CLAUDE.md
  fsm-async-worker-sdk-ts/ # Async actor worker SDK (TypeScript) — connects to the Activity Gateway, @pgfsm/async-worker-sdk; not the deprecated fsm-async-worker-ts — see CLAUDE.md
  fsm-sync-worker-sdk-python/ # Sync executor SDK (Python, uv) — PyPI pgfsm-sync-worker-sdk, imports pgfsm.sync_worker_sdk; runs Python sync operations for @pgfsm/sync-worker-gateway (SPEC-018) — see CLAUDE.md
  fsm-async-worker-sdk-python/ # Async actor worker SDK (Python, uv) — PyPI pgfsm-async-worker-sdk, imports pgfsm.async_worker_sdk — see CLAUDE.md
  fsm-async-worker-sdk-rust/ # Async actor worker SDK (Rust) — crates.io pgfsm-async-worker-sdk, `use pgfsm_async_worker_sdk` — see CLAUDE.md
  fsm-async-worker-sdk-go/ # Async actor worker SDK (Go) — module github.com/pgfsm/fsm/packages/fsm-async-worker-sdk-go, package asyncworkersdk — see CLAUDE.md
  fsm-async-worker-ts/    # Deprecated v1 async-op worker fleet (@pgfsm/async-worker-old); superseded by fsm-async-worker-gateway-ts — see CLAUDE.md
  fsm-cli-ts/             # pgfsm CLI: npx create/add for FSM worker projects (SPEC-004), @pgfsm/cli — see CLAUDE.md
  fsm-logging-ts/         # Shared LogTape logging config, @pgfsm/logging — see CLAUDE.md
  fsm-clock-ts/           # Clock, timers and RNG for workers, replaceable by the SPEC-015 simulator, @pgfsm/clock — see CLAUDE.md
  fsm-proto-codegen/      # Buf-driven multi-language proto stub generation — see CLAUDE.md
```

Each linked subdirectory has its own `CLAUDE.md` with commands, file structure,
dependencies, and naming conventions scoped to that area — consult it when
working there instead of duplicating detail here.

## Licensing (SPEC-017)

The engine (`packages/database-src`, `packages/database-src-extension`,
`packages/fsm-api-ts`, `packages/fsm-async-worker-gateway-ts`,
`packages/fsm-sync-worker-gateway-ts`) is AGPL-3.0-only; everything else is
Apache-2.0, including fsm_core's contract files
(`database-src/fsm.machine.schema.*.json`, `xstate.machine.schema.json`,
`generated/`). `REUSE.toml` is the source of truth. `scripts/check-licenses.ts`
(CI + prek) fails when a manifest, `build-npm.ts` or `LICENSE` file disagrees
with it, or when shipped Apache-2.0 code (`src/`, `gen/`) imports AGPL-3.0-only
code. A new package needs a `LICENSE` file and a matching `license` field;
Apache-2.0 code must never depend on the engine.

## Schema Change Propagation

`packages/database-src/` is the source of truth for both the FSM JSON schema and
the PostgreSQL schema; most other packages consume generated types derived from
one or the other. Editing either fans out through a specific chain of regenerate
→ review → verify steps across `fsm-compiler-ts`, `fsm-core-db-ts`,
`fsm-sync-worker-ts`, and (selectively — see the doc for why it's usually out of
scope there) `fsm-async-worker-gateway-ts`. Follow
[`docs/schema-change-propagation.md`](docs/schema-change-propagation.md)
whenever a session touches `fsm.machine.schema.v3.json` or a SQL file under
`packages/database-src/supabase/schemas/`.

## Releasing

Each package's README has its own release steps (bump → PR → tag). npm releases
are **staged** (#719): CI authenticates through npm trusted publishing (no
`NPM_TOKEN`) and runs `npm stage publish`, and a maintainer approves each staged
version with 2FA before it's installable — see
[`docs/tooling.md`](docs/tooling.md#npm-releases-trusted-publishing--staged-approval-719).
When releasing several packages together, push **at most three tags per
`git push`**: GitHub skips `push` events entirely when more than three tags
arrive at once, so the publish workflows silently never run (#400).
