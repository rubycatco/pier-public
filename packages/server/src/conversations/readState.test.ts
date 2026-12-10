import { afterAll, beforeAll, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import { advanceReadCursor, lastReadSeq } from "./readState.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});

// Two reads by one actor can finish in either order; the later, shorter one must not undo the other.
it("keeps a read cursor where it is when asked to move it back", async () => {
  const { agentId, channelId } = await database.db.transaction(seedWorkspace);
  const channel = { id: channelId, kind: "channel" } as const;

  const cursors = await database.db.transaction(async (tx) => [
    await advanceReadCursor(tx, agentId, channel, 5),
    await advanceReadCursor(tx, agentId, channel, 3),
    await advanceReadCursor(tx, agentId, channel, 8),
  ]);

  expect(cursors).toEqual([5, 5, 8]);
  expect(await lastReadSeq(database.db, agentId, channelId)).toBe(8);
});
