import { and, asc, eq, gt, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages } from "../db/schema.ts";
import { createRealPgDatabase, firstRow, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { appendMessage, type NewMessage } from "./appendMessage.ts";

let server: RealPgDatabase;
beforeAll(async () => {
  server = await createRealPgDatabase();
});
afterAll(async () => {
  await server.drop();
});

const chat = (workspace: Workspace, content: string): NewMessage => ({
  conversationId: workspace.channelId,
  senderId: workspace.ownerId,
  kind: "chat",
  content,
  countsUnread: true,
  breaksFreshness: true,
});

const oneTo = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);

const storedSeqs = async (database: Database, conversationId: string): Promise<number[]> => {
  const rows = await database.db
    .select({ convSeq: messages.convSeq })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.convSeq));
  return rows.map((row) => row.convSeq);
};

describe("appendMessage under concurrent writers", () => {
  it("never shows a reader sequence n + 1 before n", async () => {
    const writers = [server.connect({ maxConnections: 4 }), server.connect({ maxConnections: 4 })] as const;
    const reader = server.connect({ maxConnections: 1 });
    const workspace = await reader.db.transaction((tx) => seedWorkspace(tx));
    const total = 100;

    // A client that polls "everything after my cursor", as the Web UI and `pier read` do.
    const gaps: string[] = [];
    const poll = (async () => {
      const deadline = Date.now() + 15_000;
      let cursor = 0;
      while (cursor < total && Date.now() < deadline) {
        const batch = await reader.db
          .select({ convSeq: messages.convSeq })
          .from(messages)
          .where(and(eq(messages.conversationId, workspace.channelId), gt(messages.convSeq, cursor)))
          .orderBy(asc(messages.convSeq));
        for (const { convSeq } of batch) {
          if (convSeq !== cursor + 1) gaps.push(`saw ${convSeq} after ${cursor}`);
          cursor = convSeq;
        }
      }
    })();

    await Promise.all(
      oneTo(total).map((n) =>
        (n % 2 === 0 ? writers[0] : writers[1]).db.transaction(async (tx) => {
          await appendMessage(tx, chat(workspace, `message ${n}`));
          // Stay open after allocating, so a later sequence has every chance to commit first.
          await tx.execute(sql`SELECT pg_sleep(${(n % 4) * 0.001})`);
        }),
      ),
    );
    await poll;

    expect(gaps).toEqual([]);
    expect(await storedSeqs(reader, workspace.channelId)).toEqual(oneTo(total));
    const cursors = firstRow(
      await reader.db
        .select({ lastSeq: conversations.lastSeq, lastChatSeq: conversations.lastChatSeq })
        .from(conversations)
        .where(eq(conversations.id, workspace.channelId)),
    );
    expect(cursors).toEqual({ lastSeq: total, lastChatSeq: total });
  });

  it("lets transactions write to the same two conversations in opposite orders without deadlocking", async () => {
    const database = server.connect({ maxConnections: 8 });
    const [one, other] = await database.db.transaction(async (tx) => [await seedWorkspace(tx), await seedWorkspace(tx)]);
    const total = 40;

    await Promise.all(
      oneTo(total).map((n) =>
        database.db.transaction(async (tx) => {
          const order = n % 2 === 0 ? [one, other] : [other, one];
          await lockConversationsInOrder(
            tx,
            order.map((workspace) => workspace.channelId),
          );
          for (const workspace of order) {
            await appendMessage(tx, chat(workspace, `message ${n}`));
          }
        }),
      ),
    );

    expect(await storedSeqs(database, one.channelId)).toEqual(oneTo(total));
    expect(await storedSeqs(database, other.channelId)).toEqual(oneTo(total));
  });
});
