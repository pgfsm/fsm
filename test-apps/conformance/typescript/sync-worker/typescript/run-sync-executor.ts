// Scaffolded by fsm-compiler-ts, yours to edit: `--overwrite generated-only`
// (what @pgfsm/cli uses) never rewrites it once it exists.
//
// Runs this project's TypeScript sync operations (actions, guards, delays and
// input mappers) as a sync executor (SPEC-018): it dials the fsmlet started
// as @pgfsm/sync-worker-gateway (`pgfsm-sync-worker-gateway --socket <path>
// --languages typescript`) and answers its calls. No database connection.
//
//   deno task executor
//
// PGFSM_SYNC_EXECUTOR_SOCKET is the gateway's --socket; keep
// PGFSM_SYNC_EXECUTOR_ID stable across restarts.
import dotenv from "dotenv";
import { getLogger } from "@logtape/logtape";
import { CATEGORY, configureLogging, isTerminal } from "@pgfsm/logging";
import { SyncExecutor } from "@pgfsm/sync-worker-sdk";
import {
  FSM_DEFINITIONS,
  SYNC_OPERATION_REGISTRATIONS,
} from "./sync-operation-registry-aggregate.generated.ts";

dotenv.config({ path: ".env" });

await configureLogging({
  levels: { [CATEGORY.worker]: isTerminal ? "debug" : "info" },
});
const logger = getLogger([CATEGORY.worker]);

const executor = new SyncExecutor(
  {
    executorId: Deno.env.get("PGFSM_SYNC_EXECUTOR_ID") || "typescript",
    socketPath: Deno.env.get("PGFSM_SYNC_EXECUTOR_SOCKET") ||
      "/tmp/pgfsm-sync-worker-gateway.sock",
  },
  SYNC_OPERATION_REGISTRATIONS,
  FSM_DEFINITIONS,
);

let shutdownRequested = false;
const onSignal = () => {
  if (shutdownRequested) {
    logger.info("Force exit.");
    Deno.exit(0);
  }
  shutdownRequested = true;
  logger.info(
    "Shutdown requested — finishing in-flight calls. Ctrl+C again to force exit...",
  );
  executor.stop();
};
Deno.addSignalListener("SIGINT", onSignal);
Deno.addSignalListener("SIGTERM", onSignal);

// Reconnects while the gateway is down or restarting; rejects only if the
// gateway rejects the registration (e.g. an fsm.json that differs from the
// loaded definition: regenerate and reload).
await executor.run();
