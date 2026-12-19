import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
} from "@std/assert";
import {
  clearInterval,
  clearTimeout,
  currentClock,
  install,
  ManualClock,
  monotonicNow,
  now,
  nowDate,
  random,
  randomUUID,
  realClock,
  setInterval,
  setTimeout,
  sleep,
} from "../src/index.ts";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Runs `fn` with `clock` installed, putting the previous one back after. */
async function withClock<T>(clock: ManualClock, fn: () => T | Promise<T>) {
  const restore = install(clock);
  try {
    return await fn();
  } finally {
    restore();
  }
}

Deno.test("the real clock is the default and behaves like the runtime's", async () => {
  assertEquals(currentClock(), realClock);
  const before = Date.now();
  const t = now();
  assert(t >= before && t <= Date.now() + 1);
  assert(Math.abs(nowDate().getTime() - Date.now()) < 1000);
  assert(monotonicNow() >= 0);
  assertMatch(randomUUID(), UUID_V4);
  const r = random();
  assert(r >= 0 && r < 1);

  let fired = false;
  await new Promise<void>((resolve) =>
    setTimeout(() => {
      fired = true;
      resolve();
    }, 5)
  );
  assert(fired);
  const cleared = setTimeout(() => {
    throw new Error("cleared timers don't fire");
  }, 1);
  clearTimeout(cleared);
  await sleep(10);
});

Deno.test("install swaps the clock, and the returned function puts it back", async () => {
  const clock = new ManualClock({ startMs: 1_000_000 });
  await withClock(clock, () => {
    assertEquals(currentClock(), clock);
    assertEquals(now(), 1_000_000);
    assertEquals(nowDate().getTime(), 1_000_000);
    assertEquals(monotonicNow(), 0);
  });
  assertEquals(currentClock(), realClock);
});

Deno.test("ManualClock: time only moves when told to, and timers fire in due order", async () => {
  const clock = new ManualClock({ startMs: 5_000 });
  const fired: string[] = [];
  await withClock(clock, () => {
    setTimeout(() => fired.push("b@20"), 20);
    setTimeout(() => fired.push("a@10"), 10);
    setTimeout(() => fired.push("c@20"), 20);
    const gone = setTimeout(() => fired.push("cleared"), 15);
    clearTimeout(gone);
    assertEquals(clock.pendingTimers, 3);
    assertEquals(clock.nextDue(), 10);

    clock.advance(9);
    assertEquals(fired, []);
    clock.advance(11);
    // Same due time: in the order they were set.
    assertEquals(fired, ["a@10", "b@20", "c@20"]);
    assertEquals(now(), 5_020);
    assertEquals(monotonicNow(), 20);
  });
});

Deno.test("ManualClock: intervals repeat until cleared; runNext jumps to the next timer", async () => {
  const clock = new ManualClock();
  const ticks: number[] = [];
  await withClock(clock, () => {
    const every = setInterval(() => {
      ticks.push(monotonicNow());
      if (ticks.length === 3) clearInterval(every);
    }, 100);
    while (clock.runNext()) { /* until nothing is waiting */ }
    assertEquals(ticks, [100, 200, 300]);
    assertEquals(clock.pendingTimers, 0);
  });
});

Deno.test("ManualClock: sleep resolves when time is advanced past it, or at once on abort", async () => {
  const clock = new ManualClock();
  await withClock(clock, async () => {
    let woke = false;
    const sleeping = sleep(1_000).then(() => (woke = true));
    await Promise.resolve();
    assertEquals(woke, false);
    clock.advance(1_000);
    await sleeping;
    assert(woke);

    const controller = new AbortController();
    const aborted = sleep(60_000, controller.signal);
    controller.abort();
    await aborted;
    assertEquals(
      clock.pendingTimers,
      0,
      "the aborted sleep's timer is cleared",
    );
  });
});

Deno.test("ManualClock: the same seed gives the same numbers and UUIDs; another seed doesn't", () => {
  const draw = (seed: number) => {
    const c = new ManualClock({ seed });
    return [c.random(), c.random(), c.randomUUID(), c.randomUUID()];
  };
  assertEquals(draw(42), draw(42));
  assertNotEquals(draw(42), draw(43));
  const c = new ManualClock({ seed: 7 });
  for (let i = 0; i < 100; i++) {
    const r = c.random();
    assert(r >= 0 && r < 1);
    assertMatch(c.randomUUID(), UUID_V4);
  }
});

Deno.test("a timer is cleared by the clock that set it, even after another is installed", async () => {
  const first = new ManualClock();
  let fired = false;
  const timer = await withClock(
    first,
    () => setTimeout(() => fired = true, 10),
  );
  await withClock(new ManualClock(), () => clearTimeout(timer));
  first.advance(10);
  assertEquals(fired, false);
});
