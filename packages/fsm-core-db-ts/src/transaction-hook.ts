// The transaction seam (SPEC-015 §3, #644). A simulator interleaves actors at
// transaction granularity: an actor's transaction may stay open while others
// run. To do that it has to see, and pause, each transaction boundary. This
// wraps a pg Pool so that every query reports its boundary to a hook, which
// is awaited before the query is sent. Without a hook nothing is wrapped.
// @ts-types="@types/pg"
import type { Pool, PoolClient } from "pg";

/** Which part of a transaction a query is. */
export type TransactionBoundaryKind =
  | "begin"
  | "statement"
  | "commit"
  | "rollback";

export type TransactionBoundary = {
  kind: TransactionBoundaryKind;
  /** The SQL about to be sent. */
  text: string;
  /**
   * Which connection: 0 for a query on the pool itself (one statement, in
   * its own transaction), otherwise a number per connection checked out with
   * `connect()`, so a simulator can tell open transactions apart.
   */
  connection: number;
};

/**
 * Called before each query is sent; the query waits for it. A simulator
 * returns a promise that settles when it decides this actor may go on.
 */
export type TransactionHook = (
  boundary: TransactionBoundary,
) => void | Promise<void>;

const BEGIN = /^\s*(BEGIN|START\s+TRANSACTION)\b/i;
const COMMIT = /^\s*(COMMIT|END)\b/i;
const ROLLBACK = /^\s*ROLLBACK\b/i;
// ROLLBACK TO SAVEPOINT keeps the transaction open: it's a statement.
const ROLLBACK_TO = /^\s*ROLLBACK\s+TO\b/i;

/** Which boundary `text` is. */
export function transactionBoundaryKind(text: string): TransactionBoundaryKind {
  if (BEGIN.test(text)) return "begin";
  if (COMMIT.test(text)) return "commit";
  if (ROLLBACK.test(text) && !ROLLBACK_TO.test(text)) return "rollback";
  return "statement";
}

/** The SQL of a pg `query()` call: its text, or a config object's. */
function queryText(first: unknown): string {
  if (typeof first === "string") return first;
  if (first && typeof first === "object" && "text" in first) {
    return String((first as { text: unknown }).text);
  }
  return "";
}

let nextConnection = 1;

/**
 * `pool`, with every query reported to `hook` first (see
 * {@linkcode TransactionHook}). Everything else on the pool, and on clients
 * from `connect()`, behaves as before. With no hook, returns `pool` itself:
 * production code never pays for the seam. Queries must use promises, not
 * pg's callback form (nothing in @pgfsm/db uses callbacks).
 */
export function withTransactionHook(
  pool: Pool,
  hook: TransactionHook | undefined,
): Pool {
  if (!hook) return pool;
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "query") {
        return async (...args: unknown[]) => {
          const text = queryText(args[0]);
          await hook({
            kind: transactionBoundaryKind(text),
            text,
            connection: 0,
          });
          // deno-lint-ignore no-explicit-any
          return (target.query as any).apply(target, args);
        };
      }
      if (property === "connect") {
        return async () => {
          const client = await target.connect();
          return hookedClient(client, nextConnection++, hook);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function hookedClient(
  client: PoolClient,
  connection: number,
  hook: TransactionHook,
): PoolClient {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === "query") {
        return async (...args: unknown[]) => {
          const text = queryText(args[0]);
          await hook({ kind: transactionBoundaryKind(text), text, connection });
          // deno-lint-ignore no-explicit-any
          return (target.query as any).apply(target, args);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
