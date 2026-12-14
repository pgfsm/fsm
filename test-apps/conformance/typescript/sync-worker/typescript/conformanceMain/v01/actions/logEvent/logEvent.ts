// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: logEvent — SPEC-019's conformance scenario (#795). Appends
// params.tag, with ":<n>" when the event's eventPayload.n is a number, to
// context.log. Must behave exactly like test-apps/conformance/python's
// logEvent.
export function logEvent(
  context: any,
  event: any,
  params: any,
  _meta: SyncOperationMeta,
): any {
  const n = event?.eventPayload?.n;
  const entry = typeof n === "number" ? `${params?.tag}:${n}` : params?.tag;
  return {
    context: { ...context, log: [...(context?.log ?? []), entry ?? null] },
    effects: [],
  };
}
