// SPEC-020 §3: the worker's read is fenced by the epoch, so a replaced
// worker's late read can't hide a message from the new owner. These race a
// read against a takeover on two connections. Needs DATABASE_URL with
// fsm_core >= 1.6.0.
import { assert, assertEquals } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";
import { lockFsmInstance, readFsmInstanceMessage } from "../src/index.ts";

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const db = {
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
};

/** An instance with a queue holding messages n = 1, 2, 3, locked by owner-1. */
async function withLockedInstance(
  fn: (pool: Pool, id: string) => Promise<void>,
) {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
  const id = crypto.randomUUID();
  const deps = { db: pool, useSupabase: false };
  try {
    await pool.query(
      "INSERT INTO fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status) VALUES ($1, 'spec020Race', 'v1', '\"active\"')",
      [id],
    );
    await pool.query("SELECT pgmq.create($1)", [id]);
    for (const n of [1, 2, 3]) {
      await pool.query("SELECT pgmq.send($1, $2::jsonb)", [
        id,
        JSON.stringify({ n }),
      ]);
    }
    assertEquals(await lockFsmInstance(deps, id, "owner-1", 60), 1);
    // owner-1 stops renewing; its lease runs out.
    await pool.query(
      "UPDATE fsm_core.fsm_instance SET worker_lock_expires_at = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    await fn(pool, id);
  } finally {
    await pool.query("SELECT pgmq.drop_queue($1)", [id]);
    await pool.query("DELETE FROM fsm_core.fsm_instance WHERE id = $1", [id]);
    await pool.end();
  }
}

const n = (rows: { message: unknown }[]) =>
  (rows[0]?.message as { n?: number } | undefined)?.n;

Deno.test({
  name:
    "SPEC-020: a takeover waits for a read in flight, then makes its message visible again",
  ...db,
  fn: () =>
    withLockedInstance(async (pool, id) => {
      const reader = await pool.connect();
      const taker = await pool.connect();
      try {
        // owner-1's read is in flight: its transaction holds the row.
        await reader.query("BEGIN");
        const read = await reader.query(
          "SELECT * FROM fsm_core.read_fsm_instance_message($1, 1, 30)",
          [id],
        );
        assertEquals(n(read.rows), 1, "owner-1 reads (hides) msg 1");

        // owner-2's lock waits for it.
        let locked = false;
        const lock = taker.query(
          "SELECT fsm_core.lock_fsm_instance($1, 'owner-2', 60)::text AS epoch",
          [id],
        ).then((r) => {
          locked = true;
          return r.rows[0].epoch as string;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert(!locked, "the takeover waits for the read to finish");

        await reader.query("COMMIT");
        assertEquals(await lock, "2");

        // The takeover's reset made msg 1 visible again: owner-2 starts there.
        const next = await readFsmInstanceMessage(
          { db: pool, useSupabase: false },
          id,
          2,
          30,
        );
        assertEquals(n(next), 1);
      } finally {
        reader.release();
        taker.release();
      }
    }),
});

Deno.test({
  name:
    "SPEC-020: a replaced worker's late read returns nothing and hides nothing",
  ...db,
  fn: () =>
    withLockedInstance(async (pool, id) => {
      const deps = { db: pool, useSupabase: false };
      assertEquals(await lockFsmInstance(deps, id, "owner-2", 60), 2);
      assertEquals(
        await readFsmInstanceMessage(deps, id, 1, 30),
        [],
        "owner-1's read, after the takeover",
      );
      assertEquals(
        n(await readFsmInstanceMessage(deps, id, 2, 30)),
        1,
        "owner-2 still reads msg 1 first",
      );
    }),
});
