import { assertEquals, assertStrictEquals } from "@std/assert";
// @ts-types="@types/pg"
import type { Pool } from "pg";
import {
  type TransactionBoundary,
  transactionBoundaryKind,
  withTransactionHook,
} from "../src/index.ts";

/** A pool that records what reaches it, with one client per connect(). */
function fakePool(log: string[]) {
  let clients = 0;
  const pool = {
    totalCount: 3,
    query: (text: string) => {
      log.push(`pool: ${text}`);
      return Promise.resolve({ rows: [{ ok: true }] });
    },
    connect: () => {
      const n = ++clients;
      return Promise.resolve({
        query: (q: string | { text: string }) => {
          log.push(`client${n}: ${typeof q === "string" ? q : q.text}`);
          return Promise.resolve({ rows: [] });
        },
        release: () => log.push(`client${n}: release`),
      });
    },
    end: () => {
      log.push("end");
      return Promise.resolve();
    },
  };
  return pool as unknown as Pool;
}

Deno.test("without a hook the pool is returned untouched (SPEC-015 AC2)", () => {
  const pool = fakePool([]);
  assertStrictEquals(withTransactionHook(pool, undefined), pool);
});

Deno.test("transactionBoundaryKind tells begin, commit and rollback from statements", () => {
  assertEquals(transactionBoundaryKind("BEGIN"), "begin");
  assertEquals(
    transactionBoundaryKind("  start transaction isolation level serializable"),
    "begin",
  );
  assertEquals(transactionBoundaryKind("COMMIT;"), "commit");
  assertEquals(transactionBoundaryKind("end"), "commit");
  assertEquals(transactionBoundaryKind("ROLLBACK"), "rollback");
  assertEquals(
    transactionBoundaryKind("ROLLBACK TO SAVEPOINT s1"),
    "statement",
    "a savepoint rollback keeps the transaction open",
  );
  assertEquals(
    transactionBoundaryKind("SELECT fsm_core.lock_fsm_instance($1)"),
    "statement",
  );
  assertEquals(transactionBoundaryKind("SAVEPOINT s1"), "statement");
});

Deno.test("each query waits for the hook, which sees its boundary and connection", async () => {
  const log: string[] = [];
  const seen: TransactionBoundary[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const db = withTransactionHook(fakePool(log), async (b) => {
    seen.push(b);
    log.push(`hook: ${b.kind}@${b.connection}`);
    if (b.text === "SELECT 'held'") await gate;
  });

  // A pool query is its own transaction: connection 0.
  await db.query("SELECT 1");

  // A transaction on a checked-out connection: every step reported, in order.
  const client = await db.connect();
  await client.query("BEGIN");
  const held = client.query("SELECT 'held'");
  await Promise.resolve();
  assertEquals(
    log.includes("client1: SELECT 'held'"),
    false,
    "the query isn't sent until the hook lets it go",
  );
  release();
  await held;
  await client.query({ text: "COMMIT" } as unknown as string);
  client.release();

  assertEquals(seen.map((b) => `${b.kind}@${b.connection}`), [
    "statement@0",
    "begin@1",
    "statement@1",
    "commit@1",
  ]);
  assertEquals(log, [
    "hook: statement@0",
    "pool: SELECT 1",
    "hook: begin@1",
    "client1: BEGIN",
    "hook: statement@1",
    "client1: SELECT 'held'",
    "hook: commit@1",
    "client1: COMMIT",
    "client1: release",
  ]);
});

Deno.test("everything else on the pool passes through", async () => {
  const log: string[] = [];
  const db = withTransactionHook(fakePool(log), () => {});
  assertEquals(db.totalCount, 3);
  await db.end();
  assertEquals(log, ["end"]);
});

Deno.test("two connections are told apart", async () => {
  const seen: number[] = [];
  const db = withTransactionHook(fakePool([]), (b) => {
    seen.push(b.connection);
  });
  const a = await db.connect();
  const b = await db.connect();
  await a.query("BEGIN");
  await b.query("BEGIN");
  assertEquals(seen.length, 2);
  assertEquals(seen[0] !== seen[1], true);
});
