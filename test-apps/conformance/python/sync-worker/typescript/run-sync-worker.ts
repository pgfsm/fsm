// Scaffolded by fsm-compiler-ts, yours to edit: `--overwrite generated-only`
// (what @pgfsm/cli uses) never rewrites it once it exists.
//
// In-process mode: an fsmlet (@pgfsm/sync-worker) that calls this project's
// TypeScript handlers directly. The same handlers also run in executor mode
// (run-sync-executor.ts with @pgfsm/sync-worker-gateway, SPEC-018): the
// generated registry marks them `signature: "spec018"`, so both call them as
// `(context, event, params, meta)`.
import dotenv from "dotenv";
import { getLogger } from "@logtape/logtape";
import { CATEGORY, configureLogging, isTerminal } from "@pgfsm/logging";
import {
  FSM_DEFINITIONS,
  SYNC_OPERATION_REGISTRATIONS,
} from "./sync-operation-registry-aggregate.generated.ts";
import { runFsmlet } from "@pgfsm/sync-worker";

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

await runFsmlet(
  { connectionString: Deno.env.get("DATABASE_URL") ?? "" },
  SYNC_OPERATION_REGISTRATIONS,
  // Refuses to start unless the database holds exactly these fsm.json
  // definitions (load them first with `pgfsmctl fsm load`: npm run db:load),
  // and every guard, delay and input mapper they call is implemented.
  FSM_DEFINITIONS,
  {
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
