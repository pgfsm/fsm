// Scaffolded by fsm-compiler-ts, yours to edit: `--overwrite generated-only`
// (what @pgfsm/cli uses) never rewrites it once it exists.
//
// Executor mode (SPEC-018): the fsmlet that drives this project's instances,
// @pgfsm/sync-worker-gateway. It runs no sync operation itself: each FSM
// version's actions, guards, delays and input mappers run in that language's
// sync executor (run-sync-executor.ts here, ../python/run_sync_executor.py),
// which dials the socket below. Start this first, then the executors.
//
//   deno task gateway
//
// It serves an FSM version once that version's executor registers, and
// accepts executors of the languages in sync-executor-languages.generated.ts
// (regenerated whenever an FSM is added).
import dotenv from "dotenv";
import { getLogger } from "@logtape/logtape";
import { CATEGORY, configureLogging, isTerminal } from "@pgfsm/logging";
import { runSyncWorkerGateway } from "@pgfsm/sync-worker-gateway";
import { SYNC_EXECUTOR_LANGUAGES } from "./sync-executor-languages.generated.ts";

dotenv.config({ path: ".env" });

const level = isTerminal ? "debug" : "info";
await configureLogging({
  levels: {
    [CATEGORY.worker]: level,
    [CATEGORY.fsmlet]: level,
    [CATEGORY.db]: level,
  },
});

const logger = getLogger([CATEGORY.fsmlet]);

if (SYNC_EXECUTOR_LANGUAGES.length === 0) {
  logger.error("No FSM has sync logic yet: add one first (npm run fsm:add).");
  Deno.exit(1);
}

const controller = new AbortController();
let shutdownRequested = false;

const onSignal = () => {
  if (shutdownRequested) {
    logger.info("Force exit.");
    Deno.exit(0);
  }
  shutdownRequested = true;
  logger.info(
    "Shutdown requested — stopping gracefully. Ctrl+C again to force exit...",
  );
  controller.abort();
};

Deno.addSignalListener("SIGINT", onSignal);
Deno.addSignalListener("SIGTERM", onSignal);

await runSyncWorkerGateway(
  { connectionString: Deno.env.get("DATABASE_URL") ?? "" },
  {
    syncExecutors: {
      languages: [...SYNC_EXECUTOR_LANGUAGES],
      // The executors dial this (PGFSM_SYNC_EXECUTOR_SOCKET there too).
      socketPath: Deno.env.get("PGFSM_SYNC_EXECUTOR_SOCKET") ||
        "/tmp/pgfsm-sync-worker-gateway.sock",
    },
    signal: controller.signal,
    // A guard, action, delay or input mapper that throws is retried in place,
    // then the instance is set to status error (SPEC-014). maxAttempts is 3
    // by default; 1 is XState's behaviour (the first throw is an error).
    // syncOperationRetry: {
    //   maxAttempts: 3,
    //   fsms: { myFsm: { maxAttempts: 5 } }, // per FSM, all its versions
    // },
  },
);
