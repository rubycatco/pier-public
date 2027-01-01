import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ConversationKind, InboxResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { Database } from "../db/client.ts";
import { conversations, docs, messages, readStates } from "../db/schema.ts";
import { createActor, createConversation, createRealPgDatabase, type RealPgDatabase } from "../db/testing.ts";
import { taskReportOf, type ReportRow } from "../tasks/taskReports.ts";
import { getInbox } from "./getInbox.ts";
import { seedInboxWorld } from "./inboxWorld.scenarios.ts";
import { docRead, inboxConversationSql, isInboxMessageUnreadSql, laterInEffectSql, needsMeMessageSql, taskAsksSql, taskNeedsSql } from "./needsMe.ts";

/**
 * What the inbox lists and counts, against what the rules of `needsMe.ts` say of each message on its own (T-2119). The
 * inbox asks them of many conversations at once, in few statements that skip what cannot matter; here every message is
 * judged, and the list, its limits and the counts are worked out from that in plain code.
 */
let server: RealPgDatabase;
let database: Database;
let people: readonly Actor[];

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  people = await seedInboxWorld(database.db, 2);
}, 180_000);
afterAll(async () => {
  await server.drop();
});

interface Judged {
  readonly seq: number;
  readonly unread: boolean;
  readonly needs: boolean;
  readonly mentions: boolean;
  readonly report: ReportRow | null;
}

/** Every conversation, with what the rules say of it and of each message in it. */
async function judge(actor: Actor) {
  const report = sql`CASE WHEN ${messages.kind} = 'projection' AND ${messages.metadata}->>'task_status' IN ('done', 'canceled', 'waiting') AND NOT ${actor.id} = ANY(${messages.mentions})
    THEN json_build_object('seq', ${messages.convSeq}, 'task_ref', ${messages.metadata}->>'task_ref', 'task_status', ${messages.metadata}->>'task_status', 'content', ${messages.content}) END`;
  const rows = await database.db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      lastChatAt: conversations.lastChatAt,
      open: sql<boolean>`${conversations.archivedAt} IS NULL`,
      rootOpen: sql<boolean>`${root.archivedAt} IS NULL`,
      visible: sql<boolean>`${visibleTo(actor.id)}`,
      inInbox: sql<boolean>`coalesce(${inboxConversationSql(actor.id)}, false)`,
      hasCursor: sql<boolean>`${readStates.actorId} IS NOT NULL`,
      following: sql<boolean>`coalesce(${readStates.following}, false)`,
      pinned: sql<boolean>`${readStates.pinnedAt} IS NOT NULL`,
      isMember: sql<boolean>`EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = ${conversations.id} AND actor_id = ${actor.id})`,
      docArchived: sql<boolean>`coalesce(${docs.status} = 'archived', false)`,
      later: laterInEffectSql,
      asks: taskAsksSql(actor.id),
      questions: taskNeedsSql(actor.id),
      messages: sql<readonly Judged[]>`coalesce((SELECT json_agg(json_build_object('seq', ${messages.convSeq}, 'unread', coalesce(${isInboxMessageUnreadSql(actor)}, false),
          'needs', coalesce(${needsMeMessageSql(actor)}, false), 'mentions', ${actor.id} = ANY(${messages.mentions}), 'report', ${report}) ORDER BY ${messages.convSeq})
        FROM ${messages} WHERE ${messages.conversationId} = ${conversations.id}), '[]'::json)`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, sql`${readStates.actorId} = ${actor.id} AND ${readStates.targetKind} = 'conv' AND ${readStates.targetId} = ${conversations.id}`)
    .leftJoin(docs, eq(docs.conversationId, conversations.id))
    .leftJoin(docRead, sql`${docRead.actorId} = ${actor.id} AND ${docRead.targetKind} = 'doc' AND ${docRead.targetId} = ${docs.id}`);
  return rows.map((row) => ({ ...row, unread: row.messages.filter((message) => message.unread), needing: row.messages.filter((message) => message.needs) }));
}
type Conversation = Awaited<ReturnType<typeof judge>>[number];

const capped = (count: number) => ({ count: Math.min(count, 99), capped: count > 99 });

/** The inbox the rules make, as `seen` shows the server's. */
function expected(all: readonly Conversation[], actor: Actor, kind: ConversationKind | undefined) {
  const unread = all
    .filter((one) => one.inInbox && one.unread.length > 0 && (kind === undefined || one.kind === kind))
    .toSorted((one, other) => other.lastChatAt!.getTime() - one.lastChatAt!.getTime());
  const newest = unread.slice(0, kind === undefined ? 200 : 1_000);
  const rest = kind === undefined ? unread.slice(200) : [];
  const pinned = rest.filter((one) => one.pinned && (one.kind === "doc" ? !one.docArchived : ["channel", "private", "dm"].includes(one.kind) && one.isMember));
  const waiting = rest.filter((one) => !pinned.includes(one) && !["task", "doc"].includes(one.kind) && one.needing.length > 0);
  const needing = waiting.filter((one) => !one.later).slice(0, 100);

  const there = all.filter((one) => one.open && one.visible);
  const waits = there.filter((one) => !one.later);
  const tasks = waits.filter((one) => one.kind === "task" && (one.asks || one.needing.length > 0));
  const threads = there.filter((one) => one.kind === "thread" && one.rootOpen && one.hasCursor).flatMap((one) => one.unread);
  return {
    overflow: { pinned: pinned.length, needing: needing.length, both: pinned.filter((one) => one.needing.length > 0 && one.kind !== "doc").length, putOff: waiting.filter((one) => one.later).length },
    entries: [...newest, ...pinned, ...needing].map((one) => ({
      id: one.id,
      unread: capped(one.unread.length),
      mentioned: one.unread.some((message) => message.mentions),
      needs: one.needing.at(-1)?.seq,
      reports: actor.kind === "human" && one.kind === "thread" && one.unread.every((message) => message.report !== null)
        ? one.unread.slice(0, 3).flatMap((message) => taskReportOf(message.report!)?.seq ?? [])
        : [],
    })),
    board: {
      needs: capped(tasks.reduce((sum, one) => sum + Math.max(1, one.questions), 0)),
      hasUnread: there.some((one) => one.kind === "task" && one.following && one.unread.length > 0),
    },
    docs: {
      needs: capped(waits.filter((one) => one.kind === "doc" && one.needing.length > 0).length),
      hasUnread: there.some((one) => one.kind === "doc" && (one.following || (one.pinned && !one.docArchived)) && one.unread.length > 0),
    },
    threads: { unread: capped(threads.length), mentioned: threads.some((message) => message.mentions) },
  };
}

const seen = ({ entries, board, docs: ofDocs, threads }: InboxResponse) => ({
  entries: entries.map((entry) => ({
    id: entry.conversation.id,
    unread: { count: entry.unread, capped: entry.unread_capped },
    mentioned: entry.mentioned,
    needs: entry.needs_me === true ? entry.needs_me_message?.seq : undefined,
    reports: (entry.task_reports ?? []).map((one) => one.seq),
  })),
  board: { needs: { count: board!.needs_me, capped: board!.needs_me_capped }, hasUnread: board!.has_unread },
  docs: { needs: { count: ofDocs!.needs_me, capped: ofDocs!.needs_me_capped }, hasUnread: ofDocs!.has_unread },
  threads: { unread: { count: threads!.unread, capped: threads!.unread_capped }, mentioned: threads!.mentioned },
});

describe("what the inbox lists and counts", () => {
  it("is what the rules say of each message, for people and agents, whole and by kind", async () => {
    for (const actor of people) {
      const all = await judge(actor);
      for (const kind of [undefined, "thread", "task", "doc", "dm"] as const) {
        const { overflow, ...inbox } = expected(all, actor, kind);
        expect(seen(await getInbox(database.db, actor, { kind })), `${actor.handle} ${kind ?? "all"}`).toEqual(inbox);
        // The made-up workspace has some of everything the list goes past its 200 for.
        if (actor === people[0] && kind === undefined) {
          expect(Object.values(overflow).every((count) => count > 0), JSON.stringify(overflow)).toBe(true);
        }
      }
    }
  });

  it("still says a thread mentions the reader when only one past the 1,000 listed does", async () => {
    const [reader, writer] = await database.db.transaction(async (tx) => [await createActor(tx, "human"), await createActor(tx, "agent")] as const);
    const channel = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [reader.id]));
    const start = Date.parse("2026-12-01T00:00:00Z");
    // The oldest is the one that mentions the reader.
    const threads = Array.from({ length: 1_001 }, (_, n) => ({ id: randomUUID(), topic: randomUUID(), at: new Date(start + n * 60_000), mentions: n === 0 ? [reader.id] : [] }));
    await database.db.transaction(async (tx) => {
      const from = { senderId: writer.id, kind: "chat" as const, content: "Text" };
      await tx.insert(messages).values(threads.map(({ topic, at: createdAt }, n) => ({ ...from, id: topic, conversationId: channel.id, convSeq: n + 1, createdAt })));
      await tx.insert(conversations).values(threads.map(({ id, topic, at: lastChatAt }) =>
        ({ id, kind: "thread" as const, parentConversationId: channel.id, parentMessageId: topic, lastSeq: 1, lastChatSeq: 1, lastChatAt })));
      await tx.insert(messages).values(threads.map(({ id, at: createdAt, mentions }) => ({ ...from, conversationId: id, convSeq: 1, createdAt, mentions })));
      await tx.insert(readStates).values(threads.map(({ id }) => ({ actorId: reader.id, targetKind: "conv" as const, targetId: id })));
    });

    const { entries, threads: summary } = await getInbox(database.db, { id: reader.id, handle: reader.handle, kind: "human", role: "member" }, { kind: "thread" });
    expect(entries.map((entry) => entry.conversation.id)).toEqual(threads.slice(1).map(({ id }) => id).toReversed());
    expect(entries.some((entry) => entry.mentioned)).toBe(false);
    expect(summary).toEqual({ unread: 99, unread_capped: true, mentioned: true });
  });
});
