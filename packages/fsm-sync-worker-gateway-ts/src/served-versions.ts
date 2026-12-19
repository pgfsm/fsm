import { clearTimeout, setTimeout, type Timer } from "@pgfsm/clock";
import type { FsmModule } from "@pgfsm/db";
import type {
  ExecutorRegistry,
  RegisteredExecutor,
} from "./executor/registry.ts";

export type ServedVersionsOptions = {
  registry: ExecutorRegistry;
  /** How long a disconnected executor's FSM versions stay served. */
  graceMs: number;
  /** Called with the full list each time it changes. */
  onModulesChanged: (modules: FsmModule[]) => void;
  /** Called when a grace period ends with these versions no longer served. */
  onVersionsLost: (modules: FsmModule[]) => void;
};

/**
 * Which FSM versions the gateway serves (SPEC-018, section 1): those of its
 * registered executors, plus, for `graceMs` after an executor disconnects,
 * that executor's too, so a restart doesn't drop them from `fsm_workerlet`.
 * An executor that registers again with the same id within the grace period
 * cancels it.
 */
export class ServedVersions {
  private known = new Map<string, RegisteredExecutor>();
  private readonly leaving = new Map<
    string,
    { executor: RegisteredExecutor; timer: Timer }
  >();
  private last = "[]";
  private readonly unsubscribe: () => void;

  constructor(private readonly options: ServedVersionsOptions) {
    this.unsubscribe = options.registry.onChange(() => this.update());
  }

  /** The served versions: registered executors' and those in a grace period. */
  modules(): FsmModule[] {
    const seen = new Set<string>();
    const modules: FsmModule[] = [];
    const executors = [
      ...this.options.registry.list(),
      ...[...this.leaving.values()].map((l) => l.executor),
    ];
    for (const executor of executors) {
      for (const v of executor.fsmVersions) {
        const key = `${v.fsmName}/${v.fsmVersion}`;
        if (seen.has(key)) continue;
        seen.add(key);
        modules.push({ fsm_name: v.fsmName, fsm_version: v.fsmVersion });
      }
    }
    return modules;
  }

  /** Stops tracking and cancels every grace period, reporting nothing. */
  stop(): void {
    this.unsubscribe();
    for (const { timer } of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
  }

  private update(): void {
    const current = new Map(
      this.options.registry.list().map((e) => [e.executorId, e]),
    );
    for (const [id, executor] of this.known) {
      if (current.has(id) || this.leaving.has(id)) continue;
      const timer = setTimeout(() => this.expire(id), this.options.graceMs);
      this.leaving.set(id, { executor, timer });
    }
    for (const id of current.keys()) {
      const leaving = this.leaving.get(id);
      if (!leaving) continue;
      clearTimeout(leaving.timer);
      this.leaving.delete(id);
    }
    this.known = current;
    this.report();
  }

  private expire(executorId: string): void {
    const leaving = this.leaving.get(executorId);
    if (!leaving) return;
    this.leaving.delete(executorId);
    const served = new Set(
      this.modules().map((m) => `${m.fsm_name}/${m.fsm_version}`),
    );
    const lost = leaving.executor.fsmVersions
      .filter((v) => !served.has(`${v.fsmName}/${v.fsmVersion}`))
      .map((v) => ({ fsm_name: v.fsmName, fsm_version: v.fsmVersion }));
    this.report();
    if (lost.length > 0) this.options.onVersionsLost(lost);
  }

  /** Reports the list only when it changed. */
  private report(): void {
    const modules = this.modules();
    const serialized = JSON.stringify(modules);
    if (serialized === this.last) return;
    this.last = serialized;
    this.options.onModulesChanged(modules);
  }
}
