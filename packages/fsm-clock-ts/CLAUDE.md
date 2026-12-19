# CLAUDE.md — `@pgfsm/clock` (`packages/fsm-clock-ts/`)

SPEC-015's TypeScript clock seam (#644): the one place worker, gateway and SDK
code gets the time, timers and random numbers, so the deterministic simulator
can install a virtual clock with seeded randomness. Apache-2.0, no dependencies.
`README.md` is the npm-facing document.

- `src/clock.ts`: the `Clock` interface, `realClock`, `install()` /
  `currentClock()`, and the functions code calls (`now`, `nowDate`,
  `monotonicNow`, `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`,
  `sleep`, `random`, `randomUUID`). A `Timer` remembers the clock that made it,
  so clearing it works after another clock is installed. This file is the only
  one in scope allowed to use the real clock.
- `src/manual-clock.ts`: `ManualClock`, virtual time with timers fired in
  due-time order (then the order they were set) and sfc32 random numbers from a
  seed. The base the simulator (`@pgfsm/sim`, #646) builds on.
- Libraries never call `install()`; only the simulator and tests do (the
  `@pgfsm/logging` rule).
- Enforced by `scripts/check-clock-seams.ts` (CI and prek) over the source of
  `@pgfsm/db`, the engine, both fsmlets, the async gateway and the TypeScript
  async SDK. Add a package there when its code starts running in a simulated
  process.

```bash
deno task check
deno task test
deno task build:npm <version>
```
