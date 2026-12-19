// A clock that only moves when told to, with seeded randomness: for tests,
// and the base the SPEC-015 simulator (#646) drives. Timers fire in order of
// their due time, then of when they were set, so the same calls with the same
// seed always give the same run.
import type { Clock } from "./clock.ts";

type ManualTimer = {
  id: number;
  due: number;
  fn: () => void;
  /** Set for an interval: how far apart its calls are. */
  every?: number;
};

/** sfc32: a small, fast, seedable 32-bit generator. */
function sfc32(a: number, b: number, c: number, d: number): () => number {
  return () => {
    a |= 0;
    b |= 0;
    c |= 0;
    d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

export type ManualClockOptions = {
  /** Wall-clock milliseconds at the start. Default 0 (the Unix epoch). */
  startMs?: number;
  /** Seeds the random numbers and UUIDs. Default 1. */
  seed?: number;
};

export class ManualClock implements Clock {
  #wall: number;
  #monotonic = 0;
  #nextId = 1;
  #timers = new Map<number, ManualTimer>();
  readonly #rand: () => number;

  constructor(options: ManualClockOptions = {}) {
    this.#wall = options.startMs ?? 0;
    const seed = (options.seed ?? 1) >>> 0;
    this.#rand = sfc32(0x9e3779b9, 0x243f6a88, 0xb7e15162, seed);
    // Warm up, so nearby seeds don't start with similar numbers.
    for (let i = 0; i < 15; i++) this.#rand();
  }

  now(): number {
    return this.#wall;
  }

  monotonicNow(): number {
    return this.#monotonic;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    return this.#add(fn, ms);
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  setInterval(fn: () => void, ms: number): unknown {
    return this.#add(fn, ms, Math.max(1, ms));
  }

  clearInterval(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  random(): number {
    return this.#rand();
  }

  randomUUID(): string {
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(this.#rand() * 256);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0"));
    return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${
      hex.slice(6, 8).join("")
    }-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
  }

  /** How many timers are waiting. */
  get pendingTimers(): number {
    return this.#timers.size;
  }

  /** When the next timer is due (monotonic ms), or undefined if none. */
  nextDue(): number | undefined {
    return this.#next()?.due;
  }

  /**
   * Moves time forward by `ms`, firing every timer that falls due on the way,
   * in order, each at its own due time. A timer set while firing runs in the
   * same call if it falls due within it.
   */
  advance(ms: number): void {
    if (ms < 0) throw new RangeError(`advance: ms must be >= 0, got ${ms}`);
    const target = this.#monotonic + ms;
    for (;;) {
      const next = this.#next();
      if (!next || next.due > target) break;
      this.#moveTo(next.due);
      this.#fire(next);
    }
    this.#moveTo(target);
  }

  /**
   * Moves time to the next timer and fires it, with any others due at the
   * same moment. Returns false when no timer is waiting.
   */
  runNext(): boolean {
    const next = this.#next();
    if (!next) return false;
    this.advance(next.due - this.#monotonic);
    return true;
  }

  #add(fn: () => void, ms: number, every?: number): number {
    const id = this.#nextId++;
    this.#timers.set(id, {
      id,
      due: this.#monotonic + Math.max(0, ms),
      fn,
      every,
    });
    return id;
  }

  #next(): ManualTimer | undefined {
    let best: ManualTimer | undefined;
    for (const t of this.#timers.values()) {
      if (!best || t.due < best.due || (t.due === best.due && t.id < best.id)) {
        best = t;
      }
    }
    return best;
  }

  #moveTo(monotonic: number): void {
    this.#wall += monotonic - this.#monotonic;
    this.#monotonic = monotonic;
  }

  #fire(timer: ManualTimer): void {
    if (timer.every === undefined) {
      this.#timers.delete(timer.id);
    } else {
      // Rescheduled before it runs, so it can clear itself.
      timer.due += timer.every;
    }
    timer.fn();
  }
}
