# FSM Definition Format

An FSM definition is a JSON file (`fsm.json`) placed in a versioned folder
inside a plugin root. It describes the state machine's states, transitions,
guards, actions, delays, and actor invocations. The compiler validates it and
generates TypeScript stubs from it.

The format is derived from XState 5's internal JSON representation. An
`xstate-fsm.json` (XState 5-compatible) is generated alongside `fsm.json` for
tooling.

## Top-level structure

```json
{
  "id": "(machine)",
  "key": "(machine)",
  "type": "compound",
  "version": "v01",
  "context": {},
  "initial": { ... },
  "states": { ... },
  "on": { ... }
}
```

| Field     | Type                         | Description                                                                                                                                                                               |
| --------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`      | string                       | Machine identifier — typically `"(machine)"`                                                                                                                                              |
| `key`     | string                       | Same as `id`                                                                                                                                                                              |
| `type`    | `"compound"` \| `"parallel"` | Root must be `compound` or `parallel`                                                                                                                                                     |
| `version` | string                       | Version string matching the folder name (e.g. `"v01"`)                                                                                                                                    |
| `context` | object                       | Static initial context (SPEC-013): every new instance starts from it, shallow-merged with the context it's created with (that one wins). A context function in `machine.ts` isn't carried |
| `initial` | InitialTransition            | Which state to enter on creation                                                                                                                                                          |
| `states`  | object                       | Map of state key → State node                                                                                                                                                             |

## State node types

### Atomic state

A leaf state with no children.

```json
{
  "id": "(machine).idle",
  "key": "idle",
  "type": "atomic",
  "on": {
    "Start": [
      {
        "target": ["#(machine).running"],
        "source": "#(machine).idle",
        "eventType": "Start",
        "actions": [{ "type": "logStart" }]
      }
    ]
  },
  "entry": [],
  "exit": [],
  "invoke": []
}
```

### Compound state

A state with sub-states and an initial sub-state.

```json
{
  "type": "compound",
  "initial": {
    "target": ["#(machine).parent.child"],
    "source": "#(machine).parent",
    "actions": []
  },
  "states": { ... }
}
```

### Parallel state

All child states are active simultaneously.

```json
{
  "type": "parallel",
  "states": {
    "regionA": { ... },
    "regionB": { ... }
  }
}
```

### Final state

Terminal — reaching it sets `fsm_instance_status` to `"done"` and triggers
parent notification if a parent queue is present.

```json
{
  "type": "final"
}
```

#### Output (#781)

A final state, and the machine itself (the root), can have an output, in one of
two mutually exclusive fields:

```json
{ "type": "final", "output": { "step": "finished" } }
{ "type": "final", "outputName": "Steps_Finished" }
```

| Field        | From `machine.ts`                             | At runtime                                                                                                                        |
| ------------ | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `output`     | a static `output` value (any JSON)            | used unchanged                                                                                                                    |
| `outputName` | an `output` function (`({ context, event })`) | the sync worker calls the output stub of that name (sync operation type `output`) with the instance's context and the event below |

A final state's output is the data of the `xstate.done.state.<parent>` event it
raises: the parent's `onDone` reads it as `event.eventPayload`. It's computed
after the entry actions of the states entered up to that final state, with the
event being processed. The root's output is the machine's output: computed when
the instance reaches a top-level final state, with that state's
`xstate.done.state.<machine id>` event (its `eventPayload` is the top-level
final state's output), and saved as the instance's output. An invoked child FSM
sends its output to its parent as the `xstate.done.actor` event's data (a child
with no output sends its context). An output stub that's missing or returns
something that isn't JSON is logged, and there's no output; one that throws
fails the step (SPEC-014).

`outputName` is the final state's `id`, or else its state path joined with `_`
(`Steps_Finished`); the root's is `root`.

## Transitions

```json
{
  "eventType": "Submit",
  "source": "#(machine).idle",
  "target": ["#(machine).running"],
  "actions": [{ "type": "logSubmit" }],
  "cond": { "type": "isValid" }
}
```

| Field       | Description                                                              |
| ----------- | ------------------------------------------------------------------------ |
| `eventType` | The event name that triggers this transition                             |
| `source`    | Fully-qualified source state ID                                          |
| `target`    | Array of target state IDs (usually one)                                  |
| `actions`   | Side effects to run on this transition                                   |
| `cond`      | Optional guard — if present, must return true for the transition to fire |

## Actions

Actions are referenced by name in `entry`, `exit`, and transition `actions`
arrays. The compiler resolves each name against
`{cwd}/sync-worker/typescript/<fsmName>/<fsmVersion>/actions/<name>/<name>.ts`.

```json
{ "type": "myActionName" }
```

Only named actions: the compiler refuses inline built-ins (`raise`, `cancel`,
`assign`, ...) and inline functions (#786). An action's implementation returns
`{ context, effects }` (SPEC-019): the context after it, and its effects, `[]`
for none:

- `{ "type": "raise", "event": { "type": "CHECK" } }` raises an internal event
  now;
- with `"delay": <ms>` (and optionally `"id": "<sendId>"`) it's scheduled; a
  later raise under the same `id` replaces it;
- `{ "type": "cancel", "sendId": "<sendId>" }` cancels a pending one.

The only `xstate.raise` / `xstate.cancel` actions in an fsm.json are the pair
XState generates for an `after` delay; they aren't resolved against user code.

**In Stately or under XState's `createActor`, an action's effects never
happen:** XState ignores what an action returns. A simulation there won't raise
or schedule anything an action asks for. For a timer that belongs to a state,
prefer `after`: XState runs it in a simulation and here alike.

## Guards

```json
{ "type": "myGuardName" }
```

Referenced in `cond` on transitions. Resolved against
`{cwd}/sync-worker/typescript/<fsmName>/<fsmVersion>/guards/<name>/<name>.ts`.

## Delays

Delays schedule an event after a duration. Reference them by name; the compiler
generates a delay function in
`{cwd}/sync-worker/typescript/<fsmName>/<fsmVersion>/delays/<name>/<name>.ts`.

```json
{ "type": "delayMyDelay" }
```

The function must return the delay in milliseconds.

## Invocations (actors)

Invocations spawn actors when a state is entered. Each invocation has a `src`
(the actor name), a `asyncOperationType`, and optionally a
`asyncOperationVersion`.

```json
{
  "invoke": [
    {
      "type": "xstate.invoke",
      "id": "myActor",
      "src": "myActorName",
      "asyncOperationType": "internalAsyncOperation",
      "asyncOperationVersion": "v01"
    }
  ]
}
```

| `asyncOperationType`     | Meaning                                         |
| ------------------------ | ----------------------------------------------- |
| `internalAsyncOperation` | A new async function — one queue per invocation |
| `sharedAsyncOperation`   | An async function shared across FSM instances   |
| `fsm`                    | A child FSM — gets its own instance and queue   |

When the actor completes, XState sends `xstate.done.actor.<id>` back to the
parent FSM. On error: `xstate.error.actor.<id>`.

### Input (SPEC-013)

An invocation passes per-invoke data to its actor (or child FSM) in one of two
mutually exclusive fields:

```json
{ "src": "checkReportsTable", "input": { "bureauName": "GavUnion" } }
{ "src": "checkReportsTable", "inputName": "equiGavinDBActor" }
```

| Field       | From `machine.ts`                            | At runtime                                                                                                                                            |
| ----------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`     | a static `input` value (any JSON)            | passed unchanged. A string is a value, not a reference                                                                                                |
| `inputName` | an `input` function (`({ context, event })`) | the sync worker calls the TypeScript input stub of that name with the instance's context and the event that entered the state, when the invoke starts |

The actor receives the value as its input. An invoked child FSM (`fsm`) receives
it as its context, merged over the child's own static `context`, so it must be
an object. The value is computed once and stored in the actor's queue message
(and event log), so a redelivery reuses it. A stub that's missing, throws or
returns something that isn't JSON is logged, and the actor gets `null`.

`inputName` is the invoke's `id`, or else `<state path>_<src>` (with `_2`… for
the same `src` invoked again in one state). Renaming or moving an id-less
invoke's state renames its stub, and the old one is left unused; giving the
invoke an `id` avoids that.

**Migrating a loaded FSM version.** Adding input to a version that's already
loaded changes its fsm.json, and a loaded version can't change (SPEC-006): add
the machine again as a new version (e.g. `creditCheck` `v03`) and create new
instances from it. Instances of the old version keep running without input.

## InitialTransition

```json
{
  "target": ["#(machine).idle"],
  "source": "#(machine)",
  "actions": []
}
```

## Versioning

FSM definitions live in versioned sub-folders (`v01`, `v02`, …). Version folders
are immutable once deployed — create a new folder for each revision. Existing
FSM instances continue running against the version they were created on.
