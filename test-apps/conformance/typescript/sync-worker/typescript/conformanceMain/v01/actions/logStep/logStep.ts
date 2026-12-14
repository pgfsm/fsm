// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: logStep — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's logStep.
export function logStep(
  context: any,
  _event: any,
  params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: {
      ...context,
      log: [...(context?.log ?? []), params?.tag ?? null],
    },
    effects: [],
  };
}
