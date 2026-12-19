// The clock, timers and random numbers pgfsm's workers use (SPEC-015 §1, #644).
//
// Production code calls the functions below instead of Date.now, setTimeout,
// setInterval, performance.now, Math.random or crypto.randomUUID. They use
// the real clock unless a process installs another one: the deterministic
// simulator installs a virtual clock with a seeded random number generator,
// so a run can be replayed from its seed. Like @pgfsm/logging, a clock is
// installed once, at the composition root; libraries only call these.
//
// This file is the one place in the workers allowed to touch the real clock
// (scripts/check-clock-seams.ts).

/** A source of time, timers and randomness. */
export interface Clock {
  /** Wall-clock milliseconds since the Unix epoch, like `Date.now()`. */
  now(): number;
  /**
   * Monotonic milliseconds, like `performance.now()`: for measuring
   * durations, never affected by wall-clock changes.
   */
  monotonicNow(): number;
  /** Calls `fn` once after `ms`. Returns a handle for `clearTimeout`. */
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Calls `fn` every `ms`. Returns a handle for `clearInterval`. */
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  /** A random v4 UUID, like `crypto.randomUUID()`. */
  randomUUID(): string;
  /** A random number in [0, 1), like `Math.random()`. */
  random(): number;
}

/** The real clock: the runtime's own time, timers and randomness. */
export const realClock: Clock = {
  now: () => Date.now(),
  monotonicNow: () => performance.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) =>
    globalThis.clearInterval(
      handle as ReturnType<typeof globalThis.setInterval>,
    ),
  randomUUID: () => crypto.randomUUID(),
  random: () => Math.random(),
};

let current: Clock = realClock;

/**
 * Makes `clock` the one every function below uses, and returns a function
 * that puts the previous one back. For the simulator and for tests; a
 * production process never calls it.
 */
export function install(clock: Clock): () => void {
  const previous = current;
  current = clock;
  return () => {
    current = previous;
  };
}

/** The clock in use. */
export function currentClock(): Clock {
  return current;
}

/**
 * A timer from {@linkcode setTimeout} or {@linkcode setInterval}. It remembers
 * the clock that made it, so clearing it still works after another clock is
 * installed.
 */
export type Timer = {
  readonly clock: Clock;
  readonly handle: unknown;
  readonly kind: "timeout" | "interval";
};

/** Wall-clock milliseconds since the Unix epoch, like `Date.now()`. */
export function now(): number {
  return current.now();
}

/** The current wall-clock time as a `Date`, like `new Date()`. */
export function nowDate(): Date {
  return new Date(current.now());
}

/** Monotonic milliseconds, like `performance.now()`. */
export function monotonicNow(): number {
  return current.monotonicNow();
}

/** Calls `fn` once after `ms`, like `setTimeout`. */
export function setTimeout(fn: () => void, ms: number): Timer {
  return {
    clock: current,
    handle: current.setTimeout(fn, ms),
    kind: "timeout",
  };
}

/** Cancels a {@linkcode setTimeout} timer. `undefined` is ignored. */
export function clearTimeout(timer: Timer | undefined): void {
  if (timer) timer.clock.clearTimeout(timer.handle);
}

/** Calls `fn` every `ms`, like `setInterval`. */
export function setInterval(fn: () => void, ms: number): Timer {
  return {
    clock: current,
    handle: current.setInterval(fn, ms),
    kind: "interval",
  };
}

/** Cancels a {@linkcode setInterval} timer. `undefined` is ignored. */
export function clearInterval(timer: Timer | undefined): void {
  if (timer) timer.clock.clearInterval(timer.handle);
}

/**
 * Waits `ms`, or less if `signal` aborts first; never rejects. Resolves at
 * once when `signal` has already aborted.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A random v4 UUID, like `crypto.randomUUID()`. */
export function randomUUID(): string {
  return current.randomUUID();
}

/** A random number in [0, 1), like `Math.random()`. */
export function random(): number {
  return current.random();
}
