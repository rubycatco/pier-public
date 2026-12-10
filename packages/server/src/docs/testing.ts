/** Seed the background rows used to exercise the Docs and inbox list limits. */
import type { DbPool } from "../db/client.ts";
import { actorRow, insertTask } from "../db/testing.ts";
import { follow } from "../conversations/readState.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { createDoc } from "./changeDoc.ts";

export async function seedNewerDocs(db: DbPool, creatorId: string, count: number): Promise<void> {
  await db.transaction(async (tx) => {
    const creator = await actorRow(tx, creatorId);
    for (let i = 0; i < count; i++) {
      await createDoc(tx, creator, { title: `Filler Doc ${i}`, content: "Filler." });
    }
  });
}

export async function seedUnreadTasks(db: DbPool, readerId: string, senderId: string, count: number): Promise<void> {
  await db.transaction(async (tx) => {
    for (let i = 0; i < count; i++) {
      const task = await insertTask(tx, readerId, { title: `Overflow Task ${i}` });
      await follow(tx, [readerId], task.workroomId);
      await appendMessage(tx, {
        conversationId: task.workroomId,
        senderId,
        kind: "chat",
        content: `Overflow chat ${i}`,
        mentions: [],
        countsUnread: true,
        breaksFreshness: true,
      });
    }
  });
}
