// The TypeScript sync executor for SPEC-018's conformance suite (#744), run as
// its own process by conformance-test.ts so it can be killed mid-call. Serves
// test-apps/conformance/typescript's sync logic on the socket given as the
// first argument; SIGTERM stops it gracefully.

import { SyncExecutor } from "@pgfsm/sync-worker-sdk";
import {
  FSM_DEFINITIONS,
  SYNC_OPERATION_REGISTRATIONS,
} from "../../../test-apps/conformance/typescript/sync-worker/typescript/sync-operation-registry-aggregate.generated.ts";

const executor = new SyncExecutor(
  {
    executorId: "conformance-typescript",
    socketPath: Deno.args[0],
    reconnectInitialDelayMs: 50,
    reconnectMaxDelayMs: 200,
  },
  SYNC_OPERATION_REGISTRATIONS,
  FSM_DEFINITIONS,
);
Deno.addSignalListener("SIGTERM", () => executor.stop());
await executor.run();
