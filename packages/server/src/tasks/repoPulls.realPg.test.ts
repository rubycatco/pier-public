import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";

import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { writeChannelPulls, type Following } from "./repoPulls.ts";

const REPO = "acme/shop";
const pull = (number: number, closedAt: string) => ({ number, title: `Change ${number}`, author: "ada", merged: true, closed_at: closedAt });

let database: RealPgDatabase;
beforeEach(async () => {
  database = await createRealPgDatabase();
});
afterEach(async () => {
  await database.drop();
});

it("writes each line once when two servers write the same answer as someone replies in the thread, and neither waits on the other for good", async () => {
  const first = database.connect().db;
  const second = database.connect().db;
  const third = database.connect().db;
  const workspace = await first.transaction((tx) => seedWorkspace(tx));
  const since = "2026-12-19T09:00:00.000Z";
  await first.update(conversations).set({ githubRepos: [{ repo: REPO, since }] }).where(eq(conversations.id, workspace.channelId));
  const following: Following = { channelId: workspace.channelId, repo: REPO, since };
  const options = { askedAt: new Date("2026-12-19T09:12:00.000Z"), now: new Date("2026-12-19T09:12:00.000Z"), senderId: workspace.ownerId };

  // The day's thread exists already, written by an earlier round that did not move since on (a read that failed).
  await writeChannelPulls(first, following, { repo: REPO, read: "partial", pulls: [pull(1, "2026-12-19T09:05:00Z")] }, options);
  const [thread] = await first
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, workspace.channelId)));

  const answer = { repo: REPO, read: "all" as const, pulls: [pull(3, "2026-12-19T09:10:00Z"), pull(2, "2026-12-19T09:08:00Z"), pull(1, "2026-12-19T09:05:00Z")] };
  // An ordinary reply locks the thread and its channel together, as sendMessage.ts does.
  const reply = third.transaction(async (tx) => {
    await lockConversationsInOrder(tx, [thread!.id, workspace.channelId]);
    await appendMessage(tx, {
      conversationId: thread!.id,
      senderId: workspace.ownerId,
      kind: "chat",
      content: "Nice.",
      wakeDepth: 0,
      countsUnread: true,
      breaksFreshness: true,
    });
  });
  const writes = [first, second].map((db) => writeChannelPulls(db, following, answer, options));
  const done = await Promise.race([
    Promise.all([...writes, reply]),
    new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 15_000)),
  ]);
  expect(done).not.toBe("stuck");

  const lines = await first
    .select({ content: messages.content, kind: messages.kind })
    .from(messages)
    .where(eq(messages.conversationId, thread!.id))
    .orderBy(asc(messages.convSeq));
  expect(lines.filter((line) => line.kind === "event").map((line) => /\[#(\d+)\]/.exec(line.content)?.[1])).toEqual(["1", "2", "3"]);
  const [channel] = await first.select({ githubRepos: conversations.githubRepos }).from(conversations).where(eq(conversations.id, workspace.channelId));
  expect(channel?.githubRepos).toEqual([{ repo: REPO, since: "2026-12-19T09:07:00.000Z" }]);
});
