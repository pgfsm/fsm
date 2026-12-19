// An instance worker's lease (SPEC-020 §4, §7). The worker holds its instance
// while it keeps renewing, and it renews only at checkpoints (each loop
// iteration, each retry wait, each archive), never on a timer: a renewal has
// to prove the worker is moving. A worker that can't renew gives up at
// lease - 10 s, before anyone else may take over; one that hasn't renewed for
// a whole lease is stuck, and its fsmlet stops counting it.
import { getLogger } from "@logtape/logtape";
import {
  clearTimeout,
  monotonicNow,
  setTimeout,
  type Timer,
} from "@pgfsm/clock";
import type { DBDeps } from "@pgfsm/db";
import { renewFsmInstanceLease } from "@pgfsm/db";

const logger = getLogger(["@pgfsm/worker", "lease"]);

/** The lease length when an fsmlet sets none (SPEC-020 §7). */
export const DEFAULT_INSTANCE_LEASE_SECONDS = 60;

/** How long before the lease ends a worker that can't renew gives up. */
export const LEASE_GIVE_UP_MARGIN_S = 10;

/** Why a worker's lease signal aborted. */
export type LeaseEndReason = "lease_lost" | "lease_expiring";

export class InstanceLease {
  /** The epoch lockFsmInstance returned; null until the instance is locked. */
  epoch: number | null = null;
  readonly #controller = new AbortController();
  readonly #clock: () => number;
  #deps?: DBDeps;
  #instanceId?: string;
  #lastRenewedAt: number;
  #giveUpTimer?: Timer;
  #renewing?: Promise<void>;

  constructor(
    /** The lease length, in seconds. */
    readonly seconds: number = DEFAULT_INSTANCE_LEASE_SECONDS,
    /** Monotonic milliseconds; injected by tests. */
    clock: () => number = monotonicNow,
  ) {
    if (!(seconds > 0)) {
      throw new Error(`instance lease must be positive, got ${seconds}`);
    }
    this.#clock = clock;
    this.#lastRenewedAt = clock();
  }

  /** Aborts when the lease is lost (taken over, stopped) or about to end. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get held(): boolean {
    return this.epoch !== null && !this.#controller.signal.aborted;
  }

  /** Renew once this much has passed since the last renewal: lease / 3. */
  get renewAfterMs(): number {
    return (this.seconds * 1000) / 3;
  }

  /**
   * Give up after this long without a renewal: lease - 10 s, or half the
   * lease when it's too short for that margin.
   */
  get giveUpAfterMs(): number {
    return Math.max(
      (this.seconds - LEASE_GIVE_UP_MARGIN_S) * 1000,
      (this.seconds * 1000) / 2,
    );
  }

  /** Milliseconds since the last lock or renewal. */
  sinceRenewalMs(): number {
    return this.#clock() - this.#lastRenewedAt;
  }

  /** No renewal for a whole lease: the worker is stuck (SPEC-020 §7). */
  isStuck(): boolean {
    return this.sinceRenewalMs() >= this.seconds * 1000;
  }

  /** Records the lock: the epoch, and the lease's start. */
  acquired(deps: DBDeps, instanceId: string, epoch: number, at: number): void {
    this.#deps = deps;
    this.#instanceId = instanceId;
    this.epoch = epoch;
    this.renewed(at);
  }

  /** The time a lock, renewal or archive was sent: a reading of the clock. */
  now(): number {
    return this.#clock();
  }

  /**
   * A renewal that was sent at `at` succeeded (a renew call, or an archive
   * that committed with this epoch). The lease runs from when it was sent,
   * not when it returned, so the worker never thinks it has longer than the
   * database gave it.
   */
  renewed(at: number): void {
    if (this.#controller.signal.aborted) return;
    this.#lastRenewedAt = Math.max(this.#lastRenewedAt, at);
    clearTimeout(this.#giveUpTimer);
    const remaining = this.giveUpAfterMs -
      (this.#clock() - this.#lastRenewedAt);
    this.#giveUpTimer = setTimeout(
      () => this.end("lease_expiring"),
      Math.max(0, remaining),
    );
  }

  /** The lease is over: the worker stops (SPEC-020 §4). */
  end(reason: LeaseEndReason): void {
    clearTimeout(this.#giveUpTimer);
    if (this.#controller.signal.aborted) return;
    logger.warning(
      "Lease on FSM instance {instanceId} ended ({reason}); its worker stops",
      { instanceId: this.#instanceId, reason },
    );
    this.#controller.abort(reason);
  }

  /** Stops the give-up timer once the worker has finished. */
  release(): void {
    clearTimeout(this.#giveUpTimer);
  }

  /**
   * A checkpoint: renews when more than a third of the lease has passed since
   * the last renewal. A refused renewal ends the lease; a failed one (a
   * database error) is logged, and the give-up timer decides. Never throws.
   */
  async checkpoint(): Promise<void> {
    if (!this.held || this.sinceRenewalMs() < this.renewAfterMs) return;
    // Two checkpoints at once (a retry wait and the loop) share one renewal.
    this.#renewing ??= this.#renew().finally(() => {
      this.#renewing = undefined;
    });
    await this.#renewing;
  }

  async #renew(): Promise<void> {
    if (!this.#deps || !this.#instanceId || this.epoch === null) return;
    const sentAt = this.#clock();
    try {
      const ok = await renewFsmInstanceLease(
        this.#deps,
        this.#instanceId,
        this.epoch,
        this.seconds,
      );
      if (ok) this.renewed(sentAt);
      else this.end("lease_lost");
    } catch (error) {
      logger.warning(
        "Renewing the lease on FSM instance {instanceId} failed: {error}",
        { instanceId: this.#instanceId, error },
      );
    }
  }
}
