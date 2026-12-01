import { getLogger } from "@logtape/logtape";
import type { FsmDefinitionDigest, FsmModule } from "@pgfsm/db";
import type { FsmDefinitionProblem } from "@pgfsm/fsm-engine";
import type { SyncOperationIdentity } from "./protocol.ts";
import {
  isSupportedProtocolVersion,
  SYNC_EXECUTOR_PROTOCOL_VERSION,
} from "./protocol.ts";

const logger = getLogger(["@pgfsm/fsmlet", "executors"]);

/** One FSM version an executor serves, as it registered it (SPEC-018). */
export type ExecutorFsmVersion = {
  fsmName: string;
  fsmVersion: string;
  fsmJsonDigest: string;
  operations: {
    type: SyncOperationIdentity["syncOperationType"];
    name: string;
  }[];
};

/** An executor's `Register` message, decoded. */
export type ExecutorRegistration = {
  executorId: string;
  language: string;
  protocolVersion: string;
  sdkVersion: string;
  fsmVersions: ExecutorFsmVersion[];
};

/** Why a registration was rejected: the SPEC-006 reasons, plus three of its own. */
export type RegistrationProblem = {
  kind:
    | FsmDefinitionProblem["reason"]
    | "duplicate"
    | "unexpected_language"
    | "protocol_version";
  /** Empty for problems that aren't about one FSM version. */
  fsmName: string;
  fsmVersion: string;
  message: string;
};

/** An accepted executor, for as long as its Session stream lasts. */
export type RegisteredExecutor = ExecutorRegistration & {
  /** Unique per accepted registration; tells a replaced session from its successor. */
  readonly token: string;
};

export type RegistrationResult =
  | { accepted: true; executor: RegisteredExecutor }
  | { accepted: false; problems: RegistrationProblem[] };

/**
 * The SPEC-006 check, given an executor's FSM versions: the problems with
 * them, or none. `startFsmlet` binds it to one read of `fsm_core.fsm_json`.
 */
export type CheckDefinitions = (
  modules: FsmModule[],
  digests: FsmDefinitionDigest[],
  operations: SyncOperationIdentity[],
) => Promise<FsmDefinitionProblem[]>;

export type ExecutorRegistryOptions = {
  expectedLanguages: string[];
  checkDefinitions: CheckDefinitions;
};

/**
 * Which executor serves which FSM version (SPEC-018). Holds no sockets, so
 * it's unit-testable; `SyncExecutorServer` feeds it registrations.
 *
 * A registration is accepted or rejected as a whole. It's rejected when its
 * language isn't expected, its protocol's major version isn't this engine's,
 * an FSM version it names is served by another live executor, or the
 * SPEC-006 check finds a problem with one of its FSM versions. Registrations
 * are handled one at a time, so two executors can't both claim a version.
 *
 * An executor that registers again with the same `executorId` (a restart
 * before its old stream closed) replaces its earlier registration.
 */
export class ExecutorRegistry {
  private readonly executors = new Map<string, RegisteredExecutor>();
  private readonly listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private nextToken = 0;

  constructor(private readonly options: ExecutorRegistryOptions) {}

  /** Handles one `Register`, after any registration already in progress. */
  register(registration: ExecutorRegistration): Promise<RegistrationResult> {
    const result = this.queue.then(() => this.registerNow(registration));
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * Removes `executor` when its stream ends. A no-op if it was already
   * replaced by a newer registration with the same `executorId`.
   */
  unregister(executor: RegisteredExecutor): void {
    const current = this.executors.get(executor.executorId);
    if (current?.token !== executor.token) return;
    this.executors.delete(executor.executorId);
    logger.warning(
      "Sync executor {executorId} ({language}) disconnected",
      { executorId: executor.executorId, language: executor.language },
    );
    this.changed();
  }

  /**
   * Whether `executor` is still the registration for its `executorId`: false
   * once it disconnected or a newer session with the same id replaced it.
   */
  isCurrent(executor: RegisteredExecutor): boolean {
    return this.executors.get(executor.executorId)?.token === executor.token;
  }

  /** The expected languages with no registered executor, in order. */
  missingLanguages(): string[] {
    const present = new Set(
      [...this.executors.values()].map((e) => e.language),
    );
    return this.options.expectedLanguages.filter((l) => !present.has(l));
  }

  /** Whether every expected language has a registered executor. */
  get complete(): boolean {
    return this.missingLanguages().length === 0;
  }

  /**
   * Resolves once every expected language has a registered executor;
   * rejects with `signal.reason` if `signal` aborts first.
   */
  whenComplete(signal?: AbortSignal): Promise<void> {
    if (this.complete) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.listeners.delete(check);
        reject(signal?.reason);
      };
      const check = () => {
        if (!this.complete) return;
        this.listeners.delete(check);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      this.listeners.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Calls `listener` after every accepted registration and disconnect. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Registered executors, in registration order. */
  list(): RegisteredExecutor[] {
    return [...this.executors.values()];
  }

  /** The union of every registered executor's FSM versions. */
  servedModules(): FsmModule[] {
    return this.list().flatMap((e) =>
      e.fsmVersions.map((v) => ({
        fsm_name: v.fsmName,
        fsm_version: v.fsmVersion,
      }))
    );
  }

  /** The executor serving an FSM version, if one is registered. */
  executorFor(
    fsmName: string,
    fsmVersion: string,
  ): RegisteredExecutor | undefined {
    return this.list().find((e) =>
      e.fsmVersions.some((v) =>
        v.fsmName === fsmName && v.fsmVersion === fsmVersion
      )
    );
  }

  /** The operations registered for an FSM version (none if unserved). */
  operationsFor(fsmName: string, fsmVersion: string): SyncOperationIdentity[] {
    const version = this.executorFor(fsmName, fsmVersion)?.fsmVersions.find(
      (v) => v.fsmName === fsmName && v.fsmVersion === fsmVersion,
    );
    return (version?.operations ?? []).map((op) => ({
      fsmName,
      fsmVersion,
      syncOperationType: op.type,
      syncOperationName: op.name,
    }));
  }

  private async registerNow(
    registration: ExecutorRegistration,
  ): Promise<RegistrationResult> {
    const { executorId, language } = registration;
    const problems: RegistrationProblem[] = [];
    if (!this.options.expectedLanguages.includes(language)) {
      problems.push({
        kind: "unexpected_language",
        fsmName: "",
        fsmVersion: "",
        message: `language ${
          JSON.stringify(language)
        } isn't one of this fsmlet's syncExecutors (${
          this.options.expectedLanguages.join(", ")
        })`,
      });
    }
    if (!isSupportedProtocolVersion(registration.protocolVersion)) {
      problems.push({
        kind: "protocol_version",
        fsmName: "",
        fsmVersion: "",
        message: `executor speaks protocol ${
          registration.protocolVersion || "(none)"
        }, this fsmlet ${SYNC_EXECUTOR_PROTOCOL_VERSION}`,
      });
    }
    for (const v of registration.fsmVersions) {
      const holder = this.executorFor(v.fsmName, v.fsmVersion);
      if (holder && holder.executorId !== executorId) {
        problems.push({
          kind: "duplicate",
          fsmName: v.fsmName,
          fsmVersion: v.fsmVersion,
          message:
            `already served by executor ${holder.executorId} (${holder.language})`,
        });
      }
    }
    if (problems.length === 0 && registration.fsmVersions.length > 0) {
      const definitionProblems = await this.options.checkDefinitions(
        registration.fsmVersions.map((v) => ({
          fsm_name: v.fsmName,
          fsm_version: v.fsmVersion,
        })),
        registration.fsmVersions.map((v) => ({
          fsmName: v.fsmName,
          fsmVersion: v.fsmVersion,
          fsmJsonSha256: v.fsmJsonDigest,
        })),
        registration.fsmVersions.flatMap((v) =>
          v.operations.map((op) => ({
            fsmName: v.fsmName,
            fsmVersion: v.fsmVersion,
            syncOperationType: op.type,
            syncOperationName: op.name,
          }))
        ),
      );
      problems.push(...definitionProblems.map((p) => ({
        kind: p.reason,
        fsmName: p.fsm_name,
        fsmVersion: p.fsm_version,
        message: p.detail,
      })));
    }

    if (problems.length > 0) {
      logger.error(
        "Rejected sync executor {executorId} ({language}):\n{problems}",
        {
          executorId,
          language,
          problems: problems.map((p) =>
            `  - ${
              p.fsmName ? `${p.fsmName}/${p.fsmVersion}: ` : ""
            }${p.kind} (${p.message})`
          ).join("\n"),
        },
      );
      return { accepted: false, problems };
    }

    const executor: RegisteredExecutor = {
      ...registration,
      token: `${executorId}#${++this.nextToken}`,
    };
    const replaced = this.executors.get(executorId);
    this.executors.delete(executorId);
    this.executors.set(executorId, executor);
    logger.info(
      "Sync executor {executorId} ({language}, sdk {sdkVersion}) registered {count} FSM versions{replaced}",
      {
        executorId,
        language,
        sdkVersion: registration.sdkVersion || "?",
        count: registration.fsmVersions.length,
        replaced: replaced ? ", replacing its earlier session" : "",
      },
    );
    this.changed();
    return { accepted: true, executor };
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
