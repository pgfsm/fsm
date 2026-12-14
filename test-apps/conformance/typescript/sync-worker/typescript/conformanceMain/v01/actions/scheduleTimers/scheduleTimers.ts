// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: scheduleTimers — SPEC-019's conformance scenario (#795). Appends its name to
// context.log and schedules PING (n 1) and PONG in 5 s, and DUP (n 1) and LOST in
// 2.5 s, each under its own id.
// Must behave exactly like test-apps/conformance/python's scheduleTimers.
export function scheduleTimers(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, log: [...(context?.log ?? []), "scheduleTimers"] },
    effects: [{
      type: "raise",
      event: { type: "PING", n: 1 },
      delay: 5000,
      id: "ping",
    }, {
      type: "raise",
      event: { type: "PONG" },
      delay: 5000,
      id: "pong",
    }, {
      type: "raise",
      event: { type: "DUP", n: 1 },
      delay: 2500,
      id: "dup",
    }, {
      type: "raise",
      event: { type: "LOST" },
      delay: 2500,
      id: "lost",
    }],
  };
}
