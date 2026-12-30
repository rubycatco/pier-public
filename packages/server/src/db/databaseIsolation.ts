// Exercise the same state twice. Reusing a database, even after truncating its tables, would leak DDL or sequence state.
import { sql } from "drizzle-orm";
import { expect } from "vitest";

import type { DbPool } from "./client.ts";
import { createActor, insertTask } from "./testing.ts";

export async function checkDatabaseIsolation(db: DbPool) {
  await db.execute(sql`CREATE TABLE only_in_this_copy (id integer)`);
  const task = await db.transaction(async (tx) => {
    const actor = await createActor(tx, "human", { handle: "same-person" });
    return insertTask(tx, actor.id);
  });
  expect(task.number).toBe(1);
}
