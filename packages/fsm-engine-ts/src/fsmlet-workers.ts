// What both fsmlets (@pgfsm/sync-worker, @pgfsm/sync-worker-gateway) need to
// run instance workers under SPEC-020: a slot per running worker, each
// worker's lease, stuck-worker detection and the drain threshold.
import {
  DEFAULT_INSTANCE_LEASE_SECONDS,
  InstanceLease,
  LEASE_GIVE_UP_MARGIN_S,
} from "./lease.ts";

/**
 * The pg pool's query time limit when the fsmlet's config sets none
 * (`query_timeout`, SPEC-020 §5): a stuck query becomes an error the step
 * retries, so a worker that stops renewing really is stuck.
 */
export const DEFAULT_QUERY_TIMEOUT_MS = 15_000;

/**
 * The lease length to use, checked before connecting (SPEC-020 §7). It must
 * outlast the longest a healthy step can wait on one call: a sync operation's
 * deadline (none for in-process operations), a query's time limit, and the
 * 10 s a worker gives up before its lease ends. Throws a TypeError otherwise.
 */
export function validateInstanceLease(
  instanceLeaseSeconds: number | undefined,
  limits: { queryTimeoutMs: number; syncOperationDeadlineMs?: number },
): number {
  const seconds = instanceLeaseSeconds ?? DEFAULT_INSTANCE_LEASE_SECONDS;
  if (!Number.isInteger(seconds) || seconds <= 0) {
    throw new TypeError(
      `instanceLeaseSeconds must be a whole number of seconds above 0, got ${instanceLeaseSeconds}`,
    );
  }
  const minMs = (limits.syncOperationDeadlineMs ?? 0) + limits.queryTimeoutMs +
    LEASE_GIVE_UP_MARGIN_S * 1000;
  if (seconds * 1000 <= minMs) {
    throw new TypeError(
      `instanceLeaseSeconds (${seconds}) must be greater than the sync operation deadline (${
        limits.syncOperationDeadlineMs ?? 0
      } ms) + the query time limit (${limits.queryTimeoutMs} ms) + ${LEASE_GIVE_UP_MARGIN_S} s = ${
        minMs / 1000
      } s`,
    );
  }
  return seconds;
}

/** The pool's query time limit: the config's, or the default. */
export function queryTimeoutMsOf(config: { query_timeout?: number }): number {
  return config.query_timeout ?? DEFAULT_QUERY_TIMEOUT_MS;
}

/** One running instance worker. */
export type FsmletWorker<Info> = {
  controller: AbortController;
  lease: InstanceLease;
  info: Info;
};

/**
 * An fsmlet's running workers, at most `maxConcurrency` at once. A worker
 * that hasn't renewed its lease for a whole lease is stuck (SPEC-020 §7): it
 * is aborted, its slot is freed and it is no longer counted as active, so the
 * scheduler sees the real free capacity. A stuck JavaScript await can't be
 * cancelled from outside, so once `stuckThreshold` workers are stuck the
 * fsmlet should drain and exit (`overStuckThreshold`).
 */
export class FsmletWorkers<Info = Record<string, never>> {
  readonly stuckThreshold: number;
  #free: number;
  #waiting: Array<() => void> = [];
  #healthy = new Map<string, FsmletWorker<Info>>();
  #stuck = new Map<string, FsmletWorker<Info>>();

  constructor(
    readonly maxConcurrency: number,
    readonly leaseSeconds: number = DEFAULT_INSTANCE_LEASE_SECONDS,
    stuckThreshold?: number,
    /** Monotonic milliseconds for each lease; injected by tests. */
    private readonly clock?: () => number,
  ) {
    this.#free = maxConcurrency;
    this.stuckThreshold = stuckThreshold ??
      Math.max(1, Math.ceil(maxConcurrency / 2));
  }

  /** Waits for a free slot. Give it back with `release` if no worker starts. */
  acquire(): Promise<void> {
    if (this.#free > 0) {
      this.#free--;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  release(): void {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#free++;
  }

  /** The healthy worker running this instance here, if any. */
  get(instanceId: string): FsmletWorker<Info> | undefined {
    return this.#healthy.get(instanceId);
  }

  /** A healthy worker runs this instance here. */
  has(instanceId: string): boolean {
    return this.#healthy.has(instanceId);
  }

  /** Records a worker started in an acquired slot; returns its controller and lease. */
  add(instanceId: string, info: Info): FsmletWorker<Info> {
    const worker = {
      controller: new AbortController(),
      lease: new InstanceLease(this.leaseSeconds, this.clock),
      info,
    };
    this.#healthy.set(instanceId, worker);
    return worker;
  }

  /**
   * The worker ended. A healthy one gives its slot back; a stuck one already
   * did, and just stops being counted.
   */
  finished(instanceId: string, worker: FsmletWorker<Info>): void {
    if (this.#stuck.get(instanceId) === worker) {
      this.#stuck.delete(instanceId);
      return;
    }
    if (this.#healthy.get(instanceId) === worker) {
      this.#healthy.delete(instanceId);
      this.release();
    }
  }

  /**
   * Moves every healthy worker that hasn't renewed for a whole lease to the
   * stuck set: aborted, its slot freed. Returns the instance ids it moved.
   */
  checkStuck(): string[] {
    const moved: string[] = [];
    for (const [instanceId, worker] of this.#healthy) {
      // A worker that gave up (lease_expiring) but is still running counts:
      // it's the one hanging. One that never locked doesn't.
      if (worker.lease.epoch === null || !worker.lease.isStuck()) continue;
      this.#healthy.delete(instanceId);
      this.#stuck.set(instanceId, worker);
      worker.lease.end("lease_expiring");
      worker.controller.abort("stuck");
      this.release();
      moved.push(instanceId);
    }
    return moved;
  }

  get healthyCount(): number {
    return this.#healthy.size;
  }

  get stuckCount(): number {
    return this.#stuck.size;
  }

  /** Enough workers are stuck that the fsmlet should drain and exit. */
  get overStuckThreshold(): boolean {
    return this.#stuck.size >= this.stuckThreshold;
  }

  /** The healthy workers, by instance id. */
  healthy(): IterableIterator<[string, FsmletWorker<Info>]> {
    return this.#healthy.entries();
  }

  healthyIds(): string[] {
    return [...this.#healthy.keys()];
  }

  /** Aborts every healthy worker: each stops after its current step. */
  abortAll(): void {
    for (const { controller } of this.#healthy.values()) controller.abort();
  }

  /** Resolves once no healthy worker runs. Stuck ones are not waited for. */
  async drained(pollMs = 100): Promise<void> {
    while (this.#healthy.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

/**
 * Why an fsmlet stopped by itself (SPEC-020 §7): too many of its workers got
 * stuck. Its daemon rejects with it after draining, so the process exits
 * with an error and its supervisor starts it again.
 */
export class FsmletStuckError extends Error {
  constructor(readonly stuck: number, readonly threshold: number) {
    super(
      `${stuck} instance workers stopped renewing their leases (threshold ${threshold}); the fsmlet drained and exits so it can be restarted`,
    );
    this.name = "FsmletStuckError";
  }
}
