# Architecture Decision Records

ADRs are kept close to the code they govern. This index links to all ADRs across
the monorepo.

## Cross-cutting (this folder)

| ADR                                                                      | Title                                                                                                             | Status                                                                                |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [ADR-001](adr-001-logging-library.md)                                    | Logging Library — LogTape for @pgfsm/worker, @pgfsm/db, @pgfsm/compiler                                           | Accepted                                                                              |
| [ADR-002](adr-002-fsm-sync-operation-worker-execution-model.md)          | FSM Worker Execution Model Evolution (Stages 1–4) — process model, dispatch, user code out of process (SPEC-018)  | Current (Stage 3 dispatch; Stage 4 executors available)                               |
| [ADR-003](adr-003-fsm-async-operation-polyglot-actor-execution-model.md) | Polyglot Actor Execution Model — activity-tier architecture & compiled-language IPC (supersedes KB-001, SPEC-001) | Architecture: Current. IPC decision: Option B, implemented. Amended by SPEC-007 (K8s) |

## packages/database-src

| ADR                                                                                       | Title                                                                | Status                |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------- |
| [ADR-001](../../packages/database-src/docs/adr/adr-001-rls-policy.md)                     | Do Not Use PostgreSQL Row Security Policies (RLS)                    | Accepted              |
| [ADR-002](../../packages/database-src/docs/adr/adr-002-nodejs-npm-pinned-supabase-cli.md) | Node.js + npm, with a Pinned `supabase` CLI Version                  | Superseded by ADR-003 |
| [ADR-003](../../packages/database-src/docs/adr/adr-003-deno-only-pinned-supabase-cli.md)  | Deno Only, with the Supabase CLI Pinned in `scripts/supabase-cli.ts` | Accepted              |

## packages/database-src-extension

| ADR                                                                                                   | Title                                                 | Status   |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------- |
| [ADR-001](../../packages/database-src-extension/docs/adr/adr-001-language-to-use-for-pg-extension.md) | Use SQL/PL/pgSQL for PostgreSQL Extension Development | Accepted |
