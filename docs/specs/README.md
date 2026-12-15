# Design Specs

Specs are the artifact of the **design / architecture** session path defined in
[`AGENTS.md`](../../AGENTS.md). A spec captures a design decision _before_
implementation starts, so humans review the design — not a 3,000-line PR that
already committed to one.

Specs differ from ADRs (`docs/adr/`): a spec is a **proposal under review**; an
ADR is the **record of a decision already made and lived with**. A spec whose
decision proves durable and hard to reverse graduates to an ADR (usually by
condensing it after implementation has settled).

## Lifecycle

| Status          | Meaning                                                      |
| --------------- | ------------------------------------------------------------ |
| **Draft**       | Being written or under review in its spec-only PR            |
| **Accepted**    | Spec PR merged after human review; implementation may start  |
| **Implemented** | All implementation issues closed; links to the landed PRs    |
| **Superseded**  | Replaced by a later spec/ADR — header links to the successor |
| **Rejected**    | Reviewed and declined; kept for the record                   |

Flow:

1. Copy `TEMPLATE.md` to `spec-NNN-short-slug.md` (next free number), fill it
   in, status **Draft**.
2. Create a `design`-labeled issue and open a **spec-only PR** on a
   `design/<issue>-slug` branch. PR body: `Spec: docs/specs/spec-NNN-....md` and
   `Closes #<issue>`.
3. Review happens in the PR. Merging it flips the status to **Accepted** (update
   the header in the merge or a follow-up commit).
4. Cut implementation issues that link back to the spec; implementation PRs
   reference those issues as usual.
5. When implementation lands, set status **Implemented** and add links to the
   PRs. Graduate durable decisions to `docs/adr/`.

## Index

| Spec                                                       | Title                                                                    | Status      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ | ----------- |
| [SPEC-002](spec-002-proto-contracts-in-codegen-package.md) | Proto Contract Ownership Moves to `fsm-proto-codegen`                    | Accepted    |
| [SPEC-003](spec-003-pgcron-fsm-scheduler.md)               | Replace the fsmscheduler TS Process with pg_cron                         | Accepted    |
| [SPEC-004](spec-004-pgfsm-cli-create-add.md)               | `@pgfsm/cli` — npx `create` / `add` for FSM Worker Projects              | Accepted    |
| [SPEC-005](spec-005-cli-consolidation-pgfsmctl.md)         | CLI Consolidation — `@pgfsm/ctl` (`pgfsmctl`), Library-Only Sync Worker  | Accepted    |
| [SPEC-006](spec-006-fsm-definition-load-and-check.md)      | FSM Definition Loading as a Deploy Step, Checked at fsmlet Startup       | Accepted    |
| [SPEC-007](spec-007-gateway-tcp-independent-scaling.md)    | Activity Gateway as an Independently Scalable Deployment                 | Implemented |
| [SPEC-008](spec-008-async-actor-coverage-and-liveness.md)  | Async Actor Coverage and Liveness                                        | Draft       |
| [SPEC-009](spec-009-cli-surface-and-access-model.md)       | CLI Surface and Access Model — `pgfsmctl` via URL + Role-Scoped API Keys | Accepted    |
| [SPEC-010](spec-010-done-state-internal-event-queue.md)    | `done.state` Events Through a Per-Instance Internal Event Queue          | Implemented |
| [SPEC-011](spec-011-stop-invokes-on-state-exit.md)         | Stop Invokes and Child FSMs When Their State Exits                       | Implemented |
| [SPEC-012](spec-012-cancel-inflight-actor-invoke.md)       | Cancel an In-Flight Actor Invoke in Its Worker                           | Implemented |
| [SPEC-013](spec-013-invoke-input.md)                       | Per-Instance Input for Invoked Actors and Child FSMs                     | Implemented |
| [SPEC-014](spec-014-sync-operation-error-policy.md)        | Error Policy for Sync Operations                                         | Accepted    |
| [SPEC-015](spec-015-deterministic-simulation-testing.md)   | Deterministic Simulation Testing                                         | Accepted    |
| [SPEC-016](spec-016-installation-and-distribution.md)      | Installation and Distribution                                            | Accepted    |
| [SPEC-017](spec-017-licensing-agpl-core-apache-sdks.md)    | Licensing — AGPL-3.0-only Engine, Apache-2.0 SDKs                        | Accepted    |
| [SPEC-018](spec-018-sync-operation-executors.md)           | Sync Operations Run in Separate Per-Language Executors                   | Accepted    |
| [SPEC-019](spec-019-action-effects.md)                     | Named Actions Return Effects (`raise` and `cancel` as Data)              | Implemented |
| [SPEC-020](spec-020-instance-ownership-lease.md)           | Instance Ownership Lease with Fencing and Orphan Recovery                | Draft       |

SPEC-001 (Polyglot Actor Workers for Compiled Languages via Local IPC) graduated
directly to
[ADR-003](../adr/adr-003-fsm-async-operation-polyglot-actor-execution-model.md)
— see that ADR's "Supersedes" field.
