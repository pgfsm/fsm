# @pgfsm/sync-worker-sdk

Runs a pgfsm project's TypeScript sync operations (actions, guards, delays,
invoke input mappers and output functions) in their own process, for an fsmlet
started as [`@pgfsm/sync-worker-gateway`](../fsm-sync-worker-gateway-ts)
(SPEC-018).

The executor dials the gateway's Unix socket, registers the FSM versions of a
compiler-generated registry, and answers each call the gateway sends. It holds
no database connection: a handler gets everything it needs as arguments.

## Usage

```ts
import { SyncExecutor } from "@pgfsm/sync-worker-sdk";
import {
  FSM_DEFINITIONS,
  SYNC_OPERATION_REGISTRATIONS,
} from "./sync-operation-registry-aggregate.generated.ts";

const executor = new SyncExecutor(
  {
    executorId: "typescript-1", // keep it stable across restarts
    socketPath: "/tmp/pgfsm/fsmlet.sock", // the gateway's --socket
  },
  SYNC_OPERATION_REGISTRATIONS,
  FSM_DEFINITIONS,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  Deno.addSignalListener(signal, () => executor.stop());
}
await executor.run();
```

`run()` reconnects with backoff when the gateway isn't up yet or restarts. It
rejects only when the gateway rejects the registration (for example, the
fsm.json the registry was generated from differs from the loaded definition).
`stop()` lets in-flight calls finish, then unregisters.

## Handlers

Every operation type is called with the same arguments:

```ts
((context, event, params, meta) => value | Promise<value>);
// meta: { fsmName, fsmVersion, instanceId, operationType, operationName, attempt }
```

| Type     | Return                                                                  |
| -------- | ----------------------------------------------------------------------- |
| `action` | `{ context, effects }`, both required (see below)                       |
| `guard`  | a boolean                                                               |
| `delay`  | milliseconds, or `undefined` for no delay                               |
| `input`  | the invoked actor's or child FSM's input (JSON)                         |
| `output` | a final state's or the machine's output (JSON), or `undefined` for none |

Values must be JSON. A throw fails the step and is retried under SPEC-014;
`meta.attempt` is the attempt number, from 1. A handler that runs past the
gateway's deadline (10 s by default) fails that attempt.

### Actions return `{ context, effects }` (SPEC-019, protocol 2.0)

An action returns the context after it (the same one to keep it) and its
effects, `[]` for none. Anything else, `undefined` or a bare context included,
fails the step (retried under SPEC-014). The types are exported as
`ActionResult` and `Effect`:

```ts
import type { ActionResult } from "@pgfsm/sync-worker-sdk";

export function check(context, event, params, meta): ActionResult {
  return {
    context: { ...context, checking: true },
    effects: [
      { type: "raise", event: { type: "CHECK", n: 1 } }, // next, before external events
      { type: "raise", event: { type: "TIMEOUT" }, delay: 5000, id: "timeout" },
      { type: "cancel", sendId: "retry" }, // a pending delayed raise
    ],
  };
}
```

A delayed raise is scheduled in whole seconds; a raise reusing a pending `id`
replaces it. **Breaking in 2.0:** an action returning a context (`return ctx`)
becomes `return { context: ctx, effects: [] }`, and this SDK speaks protocol
2.0, so it needs a `@pgfsm/sync-worker-gateway` that speaks 2.0 too.

Unlike `@pgfsm/sync-worker`'s in-process handlers, there's no `meta.deps`
(database access) and no pgmq message: do I/O in invoked actors.

## Options

| Option                    | Default   | Meaning                                                    |
| ------------------------- | --------- | ---------------------------------------------------------- |
| `executorId`              | required  | This executor's id, stable across restarts                 |
| `socketPath`              | required  | The gateway's executor socket                              |
| `maxConcurrency`          | unlimited | Handlers run at once                                       |
| `shutdownGraceMs`         | 30 000    | How long `stop()` waits for in-flight calls                |
| `heartbeatMs`             | 5 000     | Heartbeat interval                                         |
| `reconnectInitialDelayMs` | 250       | First reconnect backoff step                               |
| `reconnectMaxDelayMs`     | 30 000    | Backoff cap                                                |
| `reconnectMaxAttempts`    | 0         | Give up after this many failed attempts (0: never give up) |

## Release

1. Bump `version` in `deno.json` and `SDK_VERSION` in `src/executor.ts`.
2. Open a PR; after it merges, tag `sync-worker-sdk-v<version>` on `main` and
   push the tag (at most three tags per push).
3. `npm-publish.yml` stages the release; a maintainer approves it with 2FA.

## License

Apache-2.0.
