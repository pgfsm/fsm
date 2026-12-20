# Macrostep and microstep

How one event moves an FSM instance. The SQL is in
`packages/database-src/supabase/schemas/20_fsm_core_macrostep_v2/` and follows
XState's `macrostep`/`microstep` (`packages/core/src/stateUtils.ts`); comments
in the SQL quote the XState lines each part mirrors.

## Two callers of `microstep_v2`

`microstep_v2` is the shared core. Two things drive it:

| Driver                                         | Where                                            | Guards                                            | Internal events (`done.state`)                                                        | Used by                         |
| ---------------------------------------------- | ------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------- |
| **Engine `macrostepV2`** (the production path) | `packages/fsm-engine-ts/src/fsmworker-helper.ts` | Sync operations (TS, or an executor per SPEC-018) | Saved on the row's `internal_event_queue`; each is the worker's next event (SPEC-010) | Every fsmlet                    |
| **SQL `macrostep_v2`** / `fsm_worker_v2`       | `20241222134842_fsm_macrostep_v2.sql`            | SQL functions only (`guard_passes_v2`)            | Looped in memory, at most 100 in a row                                                | pgTAP tests, `deno task stress` |

So in production one queue message runs **one microstep**, saved by
`archive_event_from_fsm_type_worker_v2`; the events it raises come back one at a
time as the worker's next events, before anything on the pgmq queue. The SQL
`macrostep_v2` runs the same algorithm to completion in one call, without any
user code, which makes it the reference the tests check against.

## Production path: one event, one microstep

```mermaid
sequenceDiagram
    autonumber
    participant W as Instance worker<br/>(fsm-engine-ts)
    participant Ops as Sync operations<br/>(guards, actions)
    participant DB as fsm_core

    W->>DB: get_fsm_data_resolve_state_value_v2(instance)
    DB-->>W: row + resolved state (all_nodes)
    Note over W: next event: head of internal_event_queue,<br/>else read_fsm_instance_message (pgmq)
    alt eventType = initialTransition_event
        Note over W: no transition: microstep enters the initial states
    else any other event
        W->>DB: select_all_transitions_v2(event, all_nodes)
        DB-->>W: candidate transitions (by source node)
        loop per active leaf, deepest first (select-transitions.ts)
            W->>Ops: guard(context, params)
            Ops-->>W: true / false
        end
        Note over W: at most one transition per region,<br/>none + xstate.error.actor.* = instance error
    end
    W->>DB: microstep_v2(selected, event, all_nodes)
    DB-->>W: exit / transition / entry / initial actions,<br/>new node set, raised_events, done
    W->>Ops: run exit, transition, entry actions in order
    Ops-->>W: new context + effects (raise, cancel, send, invoke)
    W->>DB: archive_event_from_fsm_type_worker_v2(…, epoch)
    Note over DB: saves state, context, status,<br/>appends raised_events to internal_event_queue,<br/>schedules delayed events, starts/stops invokes,<br/>archives the pgmq message
```

The archive is fenced by the worker's epoch; see
[sync worker lease loop](sync-worker-lease.md).

## Inside `microstep_v2`

```mermaid
flowchart TD
    A["microstep_v2(transitions, event, node set)"] --> B{"initialTransition_event?"}
    B -- yes --> E0["no exits"]
    B -- no --> C["remove_conflicting_transitions_v2<br/>(overlapping exit sets: the deeper source wins)"]
    C --> D["exit_states_v2"]
    D --> D1["compute_full_exit_set_v2 per transition<br/>(get_transition_domain_v2 / LCA)"]
    D1 --> D2["get_exit_actions_v2<br/>(fsm_order DESC; exit actions, then a stop per invoke)"]
    D2 --> D3["node set minus exited states"]
    E0 --> F
    D3 --> F["collect each transition's actions"]
    F --> G["enter_states_v2"]
    G --> G1["compute_entry_set_v2<br/>(targets, ancestors, default initial children)"]
    G1 --> G2["for each state, fsm_order ASC:<br/>get_entry_actions_v2, get_initial_actions_v2"]
    G2 --> G3{"entered a final state?"}
    G3 -- "parent compound" --> G4["raise xstate.done.state.&lt;parent&gt;"]
    G3 -- "parallel ancestor all final<br/>(is_in_final_state_v2)" --> G5["raise xstate.done.state.&lt;parallel&gt;, walk up"]
    G3 -- "top-level final" --> G6["done = true"]
    G3 -- no --> H
    G4 --> H
    G5 --> H
    G6 --> H{"done?"}
    H -- yes --> I["completion_exit_actions for every state left,<br/>root output (xstate.done.state.&lt;root&gt;)"]
    H -- no --> J
    I --> J["return node set, state value (build_nested_json_recursive),<br/>exit / transition / entry / initial actions, raised_events, done"]
```

History states are not supported, so `exit_states_v2` records no history.

## SQL `macrostep_v2` (reference loop)

```mermaid
flowchart TD
    S["fsm_worker_v2(event, state value json)"] --> R["resolve_state_value_v2 → all_nodes"]
    R --> M["macrostep_v2(event, nodes)"]
    M --> L{"initialTransition_event?"}
    L -- yes --> MS
    L -- no --> T["select_all_transitions_v2 → select_transitions_v2<br/>(per region, deepest first, first guard_passes_v2)"]
    T --> TE{"none selected and<br/>xstate.error.actor.*?"}
    TE -- yes --> ERR["status error"]
    TE -- no --> MS["microstep_v2"]
    MS --> LIM{"more than 100<br/>internal events?"}
    LIM -- yes --> ERR2["status error: infinite loop"]
    LIM -- no --> DN{"done?"}
    DN -- yes --> DONE["status done, root output"]
    DN -- no --> Q["append raised_events to the in-memory queue"]
    Q --> QE{"queue empty?"}
    QE -- yes --> ACT["status active"]
    QE -- no --> NX["next event = queue head"] --> L
```

## Loading a definition

`load_fsm_from_json_v2` (`20241221134651_fsm_load_v2.sql`) is what every step
above reads from: it turns the compiled `fsm.json` into rows of
`fsm_core.fsm_states` (with `computed_state_key_ltree`, `fsm_order`, `type`,
entry/exit/invoke) and `fsm_core.fsm_transitions` (with
`computed_sanitized_source_ltree`, `event_type`, `cond`, `actions`, targets).
`resolve_state_value_v2` (`20241221134661_fsm_state_values_v2.sql`) turns a
saved state value into the list of active nodes those queries take.
