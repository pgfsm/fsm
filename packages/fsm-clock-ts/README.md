# @pgfsm/clock

The clock, timers and random numbers pgfsm's workers use, in one place that a
deterministic simulator can replace (SPEC-015, #644). A leaf package with no
dependencies, Apache-2.0.

```ts
import { now, randomUUID, setTimeout, sleep } from "@pgfsm/clock";

const started = now(); // instead of Date.now()
const id = randomUUID(); // instead of crypto.randomUUID()
const timer = setTimeout(() => {/* … */}, 1_000);
await sleep(500, signal); // resolves early when `signal` aborts
```

## What it has

- `now()`, `nowDate()` (instead of `new Date()`), `monotonicNow()` (instead of
  `performance.now()`)
- `setTimeout` / `clearTimeout`, `setInterval` / `clearInterval`, returning a
  `Timer`; `sleep(ms, signal?)`
- `random()`, `randomUUID()`
- `install(clock)`: replaces the clock for the whole process, and returns a
  function that puts the previous one back. For the simulator and tests.
- `ManualClock`: time that only moves when told to (`advance(ms)`, `runNext()`),
  timers that fire in due-time order, and seeded random numbers and UUIDs. The
  same calls with the same seed always give the same run.

## The golden rule

Like `@pgfsm/logging`: **a clock is installed at most once, at the composition
root**, and only by the simulator or a test. Libraries only call the functions
above. Production code never installs anything and gets the real clock.

The worker, gateway and SDK packages may not touch the real clock any other way:
`scripts/check-clock-seams.ts` (CI and prek) rejects `Date.now()`, `new Date()`,
`performance.now()`, `Math.random()`, `crypto.randomUUID()` and timers not
imported from here. A line that really needs the real clock says why with
`// clock-seam: allow <reason>`.

## Release

1. Bump `version` in `deno.json` in an issue-linked PR.
2. After it merges, tag `clock-v<version>` on `main` and push the tag (at most
   three tags per push). `npm-publish.yml` stages it; a maintainer approves it
   with 2FA.

Release it before any package that depends on it: `@pgfsm/fsm-engine`,
`@pgfsm/sync-worker`, `@pgfsm/sync-worker-gateway`,
`@pgfsm/async-worker-gateway` and `@pgfsm/async-worker-sdk` map it to
`^<its version>`, and their builds fail while that version isn't on npm.
