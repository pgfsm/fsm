// The macrostep lives in @pgfsm/fsm-engine (#748). These keep this package's
// exported signatures: they take registrations and run them in-process.
import type { DBDeps } from "@pgfsm/db";
import type { Database, Json } from "@pgfsm/db/database.types";
import * as engine from "@pgfsm/fsm-engine";
import type {
  ActionResult,
  FsmQueueMessage,
  MacrostepV2Result,
} from "@pgfsm/fsm-engine";
import type { SyncOperationRegistration } from "./type.ts";
import { registrationOperations } from "./registration-operations.ts";

export { splitByEventTypes, splitBySendEventName } from "@pgfsm/fsm-engine";

type QueueMessage = Database["pgmq"]["CompositeTypes"]["message_record"];

export function runActionImplementation(
  actionKind: "exit" | "transition" | "entry" | "initial",
  action: Json,
  syncOperationRegistrations: SyncOperationRegistration[] | null | undefined,
  current_context: Json,
  meta: { deps: DBDeps; queueName: string; msg: QueueMessage },
): Promise<ActionResult> {
  const { queueName, msg } = meta;
  const registration = syncOperationRegistrations?.[0];
  return engine.runActionImplementation(
    actionKind,
    action,
    registrationOperations(syncOperationRegistrations),
    current_context,
    {
      fsmName: registration?.fsmName ?? "",
      fsmVersion: registration?.fsmVersion ?? "",
      instanceId: queueName,
      attempt: msg?.read_ct ?? 1,
      event: ((msg?.message as unknown as FsmQueueMessage | undefined)
        ?.eventData ?? null) as Json,
      message: msg,
    },
  );
}

export function macrostepV2(
  deps: DBDeps,
  queueName: string,
  msg: QueueMessage,
  fsmInstanceRow: Database["fsm_core"]["Tables"]["fsm_instance"]["Row"],
  resolvedStateValue: Json,
  fsmName: string,
  fsmVersion: number | string,
  syncOperationRegistrations?: SyncOperationRegistration[],
): Promise<MacrostepV2Result | undefined> {
  return engine.macrostepV2(
    deps,
    queueName,
    msg,
    fsmInstanceRow,
    resolvedStateValue,
    fsmName,
    fsmVersion,
    registrationOperations(syncOperationRegistrations),
  );
}
