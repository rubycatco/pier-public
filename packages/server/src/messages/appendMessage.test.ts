import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { conversations } from "../db/schema.ts";
import { createPgliteDatabase, firstRow, seedWorkspace, type Workspace } from "../db/testing.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { appendMessage, type NewMessage } from "./appendMessage.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});

const seed = (): Promise<Workspace> => database.db.transaction((tx) => seedWorkspace(tx));

const chat = (workspace: Workspace, content: string): NewMessage => ({
  conversationId: workspace.channelId,
  senderId: workspace.ownerId,
  kind: "chat",
  content,
  countsUnread: true,
  breaksFreshness: true,
});

/** A status change: part of the stream, but nothing to read or answer. */
const statusEvent = (workspace: Workspace, content: string): NewMessage => ({
  ...chat(workspace, content),
  kind: "event",
  countsUnread: false,
  breaksFreshness: false,
});

const append = (message: NewMessage) => database.db.transaction((tx) => appendMessage(tx, message));

const cursors = async (conversationId: string) =>
  firstRow(
    await database.db
      .select({ lastSeq: conversations.lastSeq, lastChatSeq: conversations.lastChatSeq })
      .from(conversations)
      .where(eq(conversations.id, conversationId)),
  );

describe("appendMessage", () => {
  it("numbers a conversation's messages 1, 2, 3 in the order they are appended", async () => {
    const workspace = await seed();

    const stored = await database.db.transaction(async (tx) => [
      await appendMessage(tx, chat(workspace, "one")),
      await appendMessage(tx, chat(workspace, "two")),
      await appendMessage(tx, chat(workspace, "three")),
    ]);

    expect(stored.map((message) => [message.convSeq, message.content])).toEqual([
      [1, "one"],
      [2, "two"],
      [3, "three"],
    ]);
  });

  it("numbers each conversation separately", async () => {
    const [one, other] = [await seed(), await seed()];

    const stored = await database.db.transaction(async (tx) => [
      await appendMessage(tx, chat(one, "a")),
      await appendMessage(tx, chat(one, "b")),
      await appendMessage(tx, chat(other, "c")),
    ]);

    expect(stored.map((message) => message.convSeq)).toEqual([1, 2, 1]);
  });

  it("moves the unread cursor only for messages that count as unread", async () => {
    const workspace = await seed();
    await append(chat(workspace, "question"));
    await append(statusEvent(workspace, "label changed"));
    expect(await cursors(workspace.channelId)).toEqual({ lastSeq: 2, lastChatSeq: 1 });

    await append(chat(workspace, "answer"));
    await append(statusEvent(workspace, "unblocked"));
    expect(await cursors(workspace.channelId)).toEqual({ lastSeq: 4, lastChatSeq: 3 });
  });

  it("allocates nothing when the transaction rolls back", async () => {
    const workspace = await seed();
    await database.db.transaction((tx) => appendMessage(tx, chat(workspace, "kept")));

    await expect(
      database.db.transaction(async (tx) => {
        await appendMessage(tx, chat(workspace, "discarded"));
        throw new Error("caller failed after appending");
      }),
    ).rejects.toThrow("caller failed after appending");

    const next = await database.db.transaction((tx) => appendMessage(tx, chat(workspace, "next")));
    expect(next.convSeq).toBe(2);
  });

  it("rejects a conversation that does not exist", async () => {
    const workspace = await seed();
    const missing = { ...chat(workspace, "hello?"), conversationId: "7e57ab1e-0000-4000-8000-000000000000" };

    await expect(database.db.transaction((tx) => appendMessage(tx, missing))).rejects.toBeInstanceOf(
      ConversationNotFoundError,
    );
  });
});
