import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database, DbPool } from "../db/client.ts";
import {
  actors,
  conversationMembers,
  conversations,
  docs,
  messages,
  readStates,
  taskDependencies,
  tasks,
} from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  insertTask,
  seedWorkspace,
} from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import {
  DEFAULT_WAKE_DEPTH_LIMIT,
  findNeeds,
  needsAgent,
  readStateOf,
  SELF_WAKE,
  unhandledBy,
  WAKES_ASSIGNEE,
  type Need,
  type NeedCause,
} from "./wake.ts";

let database: Database;

beforeAll(async () => {
  database = await createPgliteDatabase();
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await emptyDatabase(database.db);
});

interface ReferenceNeedRow {
  readonly agent_id: string;
  readonly conversation_id: string;
  readonly task_id: string | null;
  readonly since: Date | string;
  readonly causes: readonly NeedCause[] | string;
}

/**
 * Frozen verbatim pre-optimization `findUnreadNeeds` SQL (actors CROSS JOIN conversations +
 * correlated subqueries), independent of `wake.ts`'s `needsAgent` implementation so differential
 * tests catch any semantic drift in either `findUnreadNeeds` or `needsAgent`. Changed on purpose twice
 * since: the question a Task asks an agent counts as handled only once it was delivered (T-467), and a reply in a
 * followed thread wakes the follower only when a person wrote it (T-952).
 */
async function referenceFindUnreadNeeds(db: DbPool, wakeDepthLimit: number): Promise<Need[]> {
  const taskLimit = wakeDepthLimit * 4;
  const needed = `
    "messages"."conversation_id" = "conversations"."id"
    AND ("messages"."conv_seq" > GREATEST(coalesce("read_states"."last_read_seq", 0), coalesce("read_states"."last_delivered_seq", 0))
      OR ("messages"."conv_seq" > coalesce("read_states"."last_delivered_seq", 0)
        AND "conversations"."kind" = 'task'
        AND EXISTS (SELECT 1 FROM "tasks"
          WHERE "tasks"."workroom_conversation_id" = "conversations"."id"
            AND "tasks"."status" = 'waiting'
            AND "tasks"."waiting_for_id" = "actors"."id"
            AND "tasks"."waiting_event_id" = "messages"."id")))
    AND (
      ("messages"."wake_depth" < ${wakeDepthLimit} AND (
        ("messages"."kind" = 'chat'
          AND "messages"."sender_id" <> "actors"."id"
          AND NOT ("messages"."metadata" @> '{"wakes_assignee":true}'::jsonb
            AND ("conversations"."kind" = 'task' AND EXISTS (
              SELECT 1 FROM "tasks" WHERE "tasks"."workroom_conversation_id" = "conversations"."id" AND "tasks"."assignee_id" = "actors"."id"
            )))
          AND ("conversations"."kind" = 'dm'
            OR "actors"."id" = ANY("messages"."mentions")
            OR ("conversations"."kind" = 'thread' AND coalesce("read_states"."following", false)
              AND "messages"."conv_seq" > coalesce("read_states"."replies_wake_after_seq", 0)
              AND EXISTS (SELECT 1 FROM "actors" "reply_sender"
                WHERE "reply_sender"."id" = "messages"."sender_id" AND "reply_sender"."kind" = 'human'))
            OR ("conversations"."kind" = 'task' AND EXISTS (
              SELECT 1 FROM "tasks" WHERE "tasks"."workroom_conversation_id" = "conversations"."id" AND "tasks"."assignee_id" = "actors"."id"
            ))
            OR ("conversations"."kind" = 'task' AND EXISTS (
              SELECT 1 FROM "tasks" WHERE "tasks"."workroom_conversation_id" = "conversations"."id"
                AND "tasks"."status" = 'waiting' AND "tasks"."waiting_for_id" = "actors"."id"
            ))))
        OR ("messages"."kind" = 'chat' AND "conversations"."kind" IN ('channel', 'private')
          AND EXISTS (SELECT 1 FROM "conversation_members"
            WHERE "conversation_members"."conversation_id" = "conversations"."id"
              AND "conversation_members"."actor_id" = "actors"."id"
              AND "messages"."conv_seq" > "conversation_members"."watch_from_seq")
          AND EXISTS (SELECT 1 FROM "actors" "topic_sender"
            WHERE "topic_sender"."id" = "messages"."sender_id" AND "topic_sender"."kind" = 'human'))
        OR (
          ("messages"."kind" IN ('event', 'chat')
            AND "messages"."metadata" @> '{"wakes_assignee":true}'::jsonb
            AND "conversations"."kind" = 'task'
            AND EXISTS (SELECT 1 FROM "tasks"
              WHERE "tasks"."workroom_conversation_id" = "conversations"."id"
                AND "tasks"."assignee_id" = "actors"."id"
                AND ("tasks"."status" = 'in_progress' OR ("tasks"."status" = 'todo' AND NOT EXISTS (
                  SELECT 1 FROM "task_dependencies"
                  JOIN "tasks" AS "unfinished_dependency" ON "unfinished_dependency"."id" = "task_dependencies"."depends_on_task_id"
                  WHERE "task_dependencies"."task_id" = "tasks"."id" AND "unfinished_dependency"."status" <> 'done'
                )))))
          OR ("messages"."kind" = 'event'
            AND "conversations"."kind" = 'task'
            AND EXISTS (SELECT 1 FROM "tasks"
              WHERE "tasks"."workroom_conversation_id" = "conversations"."id"
                AND "tasks"."status" = 'waiting'
                AND "tasks"."waiting_for_id" = "actors"."id"
                AND "tasks"."waiting_event_id" = "messages"."id")))
      ))
      OR ("messages"."wake_depth" < ${taskLimit} AND (
        ("messages"."kind" IN ('event', 'chat')
          AND "messages"."metadata" @> '{"wakes_assignee":true}'::jsonb
          AND "conversations"."kind" = 'task'
          AND EXISTS (SELECT 1 FROM "tasks"
            WHERE "tasks"."workroom_conversation_id" = "conversations"."id"
              AND "tasks"."assignee_id" = "actors"."id"
              AND ("tasks"."status" = 'in_progress' OR ("tasks"."status" = 'todo' AND NOT EXISTS (
                SELECT 1 FROM "task_dependencies"
                JOIN "tasks" AS "unfinished_dependency" ON "unfinished_dependency"."id" = "task_dependencies"."depends_on_task_id"
                WHERE "task_dependencies"."task_id" = "tasks"."id" AND "unfinished_dependency"."status" <> 'done'
              )))))
        OR ("messages"."kind" = 'event'
          AND "conversations"."kind" = 'task'
          AND EXISTS (SELECT 1 FROM "tasks"
            WHERE "tasks"."workroom_conversation_id" = "conversations"."id"
              AND "tasks"."status" = 'waiting'
              AND "tasks"."waiting_for_id" = "actors"."id"
              AND "tasks"."waiting_event_id" = "messages"."id"))))
      OR ("messages"."kind" = 'event' AND "messages"."sender_id" = "actors"."id" AND "messages"."metadata" @> '{"self_wake":true}'::jsonb)
    )
  `;

  const result = (await db.execute(
    sql.raw(`
      SELECT
        "actors"."id" AS "agent_id",
        "conversations"."id" AS "conversation_id",
        (SELECT "tasks"."id" FROM "tasks"
          WHERE "tasks"."workroom_conversation_id" = "conversations"."id" AND "tasks"."assignee_id" = "actors"."id") AS "task_id",
        (SELECT min("messages"."created_at") FROM "messages" WHERE ${needed}) AS "since",
        (SELECT coalesce(json_agg(json_build_object('id', "cause"."id", 'convSeq', "cause"."conv_seq") ORDER BY "cause"."conv_seq"), '[]'::json)
          FROM (SELECT "messages"."id" AS "id", "messages"."conv_seq" AS "conv_seq" FROM "messages" WHERE ${needed}
            ORDER BY "messages"."conv_seq") AS "cause") AS "causes"
      FROM "actors"
      INNER JOIN "conversations" ON true
      INNER JOIN "conversations" AS "root"
        ON "root"."id" = CASE WHEN "conversations"."kind" IN ('thread', 'task', 'doc')
          THEN coalesce("conversations"."parent_conversation_id", "conversations"."id")
          ELSE "conversations"."id" END
      LEFT JOIN "read_states"
        ON "read_states"."actor_id" = "actors"."id" AND "read_states"."target_kind" = 'conv' AND "read_states"."target_id" = "conversations"."id"
      WHERE "actors"."kind" = 'agent'
        AND "actors"."archived_at" IS NULL
        AND "conversations"."archived_at" IS NULL
        AND ("conversations"."kind" <> 'thread' OR "root"."archived_at" IS NULL)
        AND "conversations"."last_seq" > coalesce("read_states"."last_delivered_seq", 0)
        AND ("root"."kind" = 'channel'
          OR ("root"."kind" IN ('task', 'doc') AND "root"."parent_conversation_id" IS NULL)
          OR ("root"."kind" IN ('private', 'dm') AND EXISTS (
            SELECT 1 FROM "conversation_members"
            WHERE "conversation_members"."conversation_id" = "root"."id" AND "conversation_members"."actor_id" = "actors"."id"
          )))
        AND EXISTS (SELECT 1 FROM "messages" WHERE ${needed})
      ORDER BY "since" ASC, "conversations"."id" ASC, "actors"."id" ASC
    `),
  )) as { readonly rows: readonly ReferenceNeedRow[] };

  return result.rows.map((row) => ({
    agentId: row.agent_id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    since: row.since instanceof Date ? row.since : new Date(row.since),
    causes: typeof row.causes === "string" ? (JSON.parse(row.causes) as readonly NeedCause[]) : row.causes,
  }));
}

/** Verifies `findNeeds` agrees with both the frozen reference query and the exported `needsAgent` predicate. */
async function expectMatchesReferenceAndNeedsAgent(wakeDepthLimit = DEFAULT_WAKE_DEPTH_LIMIT): Promise<Need[]> {
  const actual = await findNeeds(database.db, wakeDepthLimit);
  const expected = await referenceFindUnreadNeeds(database.db, wakeDepthLimit);
  expect(actual).toEqual(expected);

  for (const need of actual) {
    const deliveredCauses = await database.db
      .select({ id: messages.id, convSeq: messages.convSeq })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .leftJoin(readStates, readStateOf(need.agentId))
      .where(
        sql`${messages.conversationId} = ${need.conversationId}
          AND ${unhandledBy(need.agentId)}
          AND ${needsAgent(need.agentId, wakeDepthLimit)}`,
      )
      .orderBy(messages.convSeq);
    expect(deliveredCauses).toEqual(need.causes);
  }
  return actual;
}

describe("findNeeds optimization equivalence and edge cases", () => {
  it("deduplicates a message that both matches a watched channel and mentions the watching agent", async () => {
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    await database.db.transaction(async (tx) => {
      await appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "before watching",
        countsUnread: true,
        breaksFreshness: true,
      });
      await tx
        .update(conversationMembers)
        .set({ watchFromSeq: 1 })
        .where(
          sql`${conversationMembers.conversationId} = ${workspace.channelId} AND ${conversationMembers.actorId} = ${workspace.agentId}`,
        );
      await appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "watched topic that also mentions the watcher",
        mentions: [workspace.agentId, workspace.agentId],
        countsUnread: true,
        breaksFreshness: true,
      });
    });

    const needs = await expectMatchesReferenceAndNeedsAgent();
    expect(needs).toHaveLength(1);
    expect(needs[0]?.causes).toHaveLength(1);
    expect(needs[0]?.causes[0]?.convSeq).toBe(2);
  });

  it("stops waking direct threads of an archived channel while keeping its Home Tasks and Docs waking", async () => {
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    let threadId = "";
    let taskWorkroomId = "";
    let taskId = "";
    let docConvId = "";

    await database.db.transaction(async (tx) => {
      const rootMessage = await appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "topic before archive",
        countsUnread: true,
        breaksFreshness: true,
      });
      const thread = await createConversation(tx, {
        kind: "thread",
        parentConversationId: workspace.channelId,
        parentMessageId: rootMessage.id,
      });
      threadId = thread.id;
      await tx.insert(readStates).values({
        actorId: workspace.agentId,
        targetKind: "conv",
        targetId: thread.id,
        following: true,
      });
      await appendMessage(tx, {
        conversationId: thread.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "reply and mention inside thread of archived channel",
        mentions: [workspace.agentId],
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: thread.id,
        senderId: workspace.agentId,
        kind: "event",
        content: "self wake in thread of archived channel",
        metadata: SELF_WAKE,
        countsUnread: false,
        breaksFreshness: false,
      });

      const task = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: workspace.agentId,
        status: "in_progress",
      });
      taskWorkroomId = task.workroomId;
      taskId = task.id;
      await appendMessage(tx, {
        conversationId: task.workroomId,
        senderId: workspace.ownerId,
        kind: "event",
        content: "assigned to agent",
        metadata: WAKES_ASSIGNEE,
        countsUnread: false,
        breaksFreshness: false,
      });

      const docConv = await createConversation(tx, {
        kind: "doc",
        parentConversationId: workspace.channelId,
      });
      docConvId = docConv.id;
      await tx.insert(docs).values({
        conversationId: docConv.id,
        title: "Spec",
        createdBy: workspace.ownerId,
      });
      await appendMessage(tx, {
        conversationId: docConv.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "mention in doc under archived home",
        mentions: [workspace.agentId],
        countsUnread: true,
        breaksFreshness: true,
      });

      await tx
        .update(conversations)
        .set({ archivedAt: new Date("2026-12-09T10:00:00Z") })
        .where(eq(conversations.id, workspace.channelId));
    });

    const needs = await expectMatchesReferenceAndNeedsAgent();
    expect(needs.map((n) => n.conversationId).toSorted()).toEqual([taskWorkroomId, docConvId].toSorted());
    expect(needs.some((n) => n.conversationId === threadId)).toBe(false);
    expect(needs.find((n) => n.conversationId === taskWorkroomId)?.taskId).toBe(taskId);
  });

  it("wakes a newly assigned Task with no read_states row and only an assignment event, and wakes a done Task on another actor's chat", async () => {
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    let freshTaskWorkroomId = "";
    let freshTaskId = "";
    let doneWithChatWorkroomId = "";
    let doneWithChatTaskId = "";
    let doneWithOnlyEventWorkroomId = "";

    await database.db.transaction(async (tx) => {
      // Newly assigned Task: no read_states row at all, only a wakes_assignee event.
      const freshTask = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: workspace.agentId,
        status: "todo",
      });
      freshTaskWorkroomId = freshTask.workroomId;
      freshTaskId = freshTask.id;
      await appendMessage(tx, {
        conversationId: freshTask.workroomId,
        senderId: workspace.ownerId,
        kind: "event",
        content: "assigned to agent",
        metadata: WAKES_ASSIGNEE,
        countsUnread: false,
        breaksFreshness: false,
      });

      // Completed Task that receives a plain chat message from someone else after the assignee's cursor.
      const doneWithChat = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: workspace.agentId,
        status: "done",
      });
      doneWithChatWorkroomId = doneWithChat.workroomId;
      doneWithChatTaskId = doneWithChat.id;
      await appendMessage(tx, {
        conversationId: doneWithChat.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "done",
        countsUnread: true,
        breaksFreshness: false,
      });
      await tx.insert(readStates).values({
        actorId: workspace.agentId,
        targetKind: "conv",
        targetId: doneWithChat.workroomId,
        lastDeliveredSeq: 1,
      });
      await appendMessage(tx, {
        conversationId: doneWithChat.workroomId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "follow-up question on closed task",
        countsUnread: true,
        breaksFreshness: true,
      });

      // Completed Task whose only unhandled messages are non-waking events (should NOT wake).
      const doneOnlyEvent = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: workspace.agentId,
        status: "done",
      });
      doneWithOnlyEventWorkroomId = doneOnlyEvent.workroomId;
      await appendMessage(tx, {
        conversationId: doneOnlyEvent.workroomId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "initial work",
        countsUnread: true,
        breaksFreshness: true,
      });
      await tx.insert(readStates).values({
        actorId: workspace.agentId,
        targetKind: "conv",
        targetId: doneOnlyEvent.workroomId,
        lastDeliveredSeq: 1,
      });
      await appendMessage(tx, {
        conversationId: doneOnlyEvent.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "done",
        countsUnread: true,
        breaksFreshness: false,
      });
      await appendMessage(tx, {
        conversationId: doneOnlyEvent.workroomId,
        senderId: workspace.ownerId,
        kind: "event",
        content: "is live at abcdef0",
        countsUnread: false,
        breaksFreshness: false,
      });
    });

    const needs = await expectMatchesReferenceAndNeedsAgent();
    expect(needs.map((n) => ({ conv: n.conversationId, taskId: n.taskId }))).toEqual(
      expect.arrayContaining([
        { conv: freshTaskWorkroomId, taskId: freshTaskId },
        { conv: doneWithChatWorkroomId, taskId: doneWithChatTaskId },
      ]),
    );
    expect(needs).toHaveLength(2);
    expect(needs.some((n) => n.conversationId === doneWithOnlyEventWorkroomId)).toBe(false);
  });

  it("wakes an agent mentioned in an unassigned Task's brief (wakes_assignee chat with NULL assignee_id)", async () => {
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    let unassignedWorkroomId = "";

    await database.db.transaction(async (tx) => {
      const unassigned = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: null,
        status: "backlog",
      });
      unassignedWorkroomId = unassigned.workroomId;
      await appendMessage(tx, {
        conversationId: unassigned.workroomId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "unassigned brief mentioning an agent",
        mentions: [workspace.agentId],
        metadata: WAKES_ASSIGNEE,
        countsUnread: true,
        breaksFreshness: true,
      });
    });

    const needs = await expectMatchesReferenceAndNeedsAgent();
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      agentId: workspace.agentId,
      conversationId: unassignedWorkroomId,
      taskId: null,
    });
    expect(needs[0]?.causes).toHaveLength(1);
  });

  it("matches the reference query across all wake rules, depths, visibility boundaries, and multi-cause ordering", async () => {
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    await database.db.transaction(async (tx) => {
      const otherAgent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
      const outsiderAgent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });

      // 1. DM between owner and agent (unread chat + agent's own chat + depth-capped chat).
      const dmKey = [workspace.ownerId, workspace.agentId].toSorted().join(":");
      const dm = await createConversation(tx, { kind: "dm", dmKey }, [workspace.ownerId, workspace.agentId]);
      await appendMessage(tx, {
        conversationId: dm.id,
        senderId: workspace.agentId,
        kind: "chat",
        content: "own dm message",
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: dm.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "human dm 1",
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: dm.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "human dm 2",
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: dm.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "too deep dm",
        wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT,
        countsUnread: true,
        breaksFreshness: true,
      });

      // 2. Private channel: member vs non-member visibility + watching + agent top-level message (no wake).
      const priv = await createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]);
      await tx
        .update(conversationMembers)
        .set({ watchFromSeq: 1 })
        .where(sql`${conversationMembers.conversationId} = ${priv.id} AND ${conversationMembers.actorId} = ${workspace.agentId}`);
      await appendMessage(tx, {
        conversationId: priv.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "at watch_from_seq (does not wake)",
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: priv.id,
        senderId: otherAgent.id,
        kind: "chat",
        content: "agent top-level in watched channel mentioning outsider (invisible to outsider)",
        mentions: [outsiderAgent.id],
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: priv.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "human topic after watch_from_seq",
        countsUnread: true,
        breaksFreshness: true,
      });

      // 3. Followed thread with replies_wake_after_seq watermark vs unfollowed thread.
      const chanRoot = await appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "thread root",
        countsUnread: true,
        breaksFreshness: true,
      });
      const thread = await createConversation(tx, {
        kind: "thread",
        parentConversationId: workspace.channelId,
        parentMessageId: chanRoot.id,
      });
      await tx.insert(readStates).values([
        {
          actorId: workspace.agentId,
          targetKind: "conv",
          targetId: thread.id,
          following: true,
          repliesWakeAfterSeq: 1,
        },
        {
          actorId: otherAgent.id,
          targetKind: "conv",
          targetId: thread.id,
          following: false,
        },
      ]);
      await appendMessage(tx, {
        conversationId: thread.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "spared reply at replies_wake_after_seq",
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: thread.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "reply after watermark mentioning unfollowed agent",
        mentions: [otherAgent.id],
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: thread.id,
        senderId: otherAgent.id,
        kind: "chat",
        content: "another agent's reply naming nobody (does not wake the follower)",
        countsUnread: true,
        breaksFreshness: true,
      });

      // 4. Blocked todo Task with brief mentioning both assignee (must NOT wake via mention) and third agent (MUST wake).
      const blocker = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: otherAgent.id,
        status: "in_progress",
      });
      const blocked = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: workspace.agentId,
        status: "todo",
      });
      await tx.insert(taskDependencies).values({ taskId: blocked.id, dependsOnTaskId: blocker.id });
      await appendMessage(tx, {
        conversationId: blocked.workroomId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "brief mentioning assignee and third agent",
        mentions: [workspace.agentId, outsiderAgent.id],
        metadata: WAKES_ASSIGNEE,
        countsUnread: true,
        breaksFreshness: true,
      });

      // 5. In-progress Task receiving wakes_assignee at hop L (wakes assignee up to 4L, does NOT wake mentioned third agent).
      await appendMessage(tx, {
        conversationId: blocker.workroomId,
        senderId: workspace.agentId,
        kind: "chat",
        content: "reopen/brief at hop L",
        mentions: [outsiderAgent.id],
        metadata: WAKES_ASSIGNEE,
        wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT,
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: blocker.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "task change at hop 4L (capped)",
        metadata: WAKES_ASSIGNEE,
        wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT * 4,
        countsUnread: false,
        breaksFreshness: false,
      });

      // 6. Task waiting on an agent: stale waiting event vs current waiting_event_id at hop L + plain chat.
      const waitingTask = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: workspace.agentId,
        status: "waiting",
        waitingOn: "answer",
        waitingForId: otherAgent.id,
      });
      await appendMessage(tx, {
        conversationId: waitingTask.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "stale waiting question",
        wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT,
        countsUnread: false,
        breaksFreshness: false,
      });
      const activeAsk = await appendMessage(tx, {
        conversationId: waitingTask.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "current waiting question",
        wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT,
        countsUnread: false,
        breaksFreshness: false,
      });
      await tx.update(tasks).set({ waitingEventId: activeAsk.id }).where(eq(tasks.id, waitingTask.id));
      await appendMessage(tx, {
        conversationId: waitingTask.workroomId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "human comment in waiting task workroom",
        countsUnread: true,
        breaksFreshness: true,
      });

      // 7. Self-wake at very high depth in a Task reassigned to someone else (still wakes original setter).
      const handedOff = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: otherAgent.id,
        status: "done",
      });
      await appendMessage(tx, {
        conversationId: handedOff.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "is back (wake 1)",
        metadata: SELF_WAKE,
        wakeDepth: 99,
        countsUnread: false,
        breaksFreshness: false,
      });

      // 8. Standalone Task without Home (visible to everyone).
      const noHome = await insertTask(tx, workspace.ownerId, {
        assigneeId: outsiderAgent.id,
        status: "todo",
      });
      await appendMessage(tx, {
        conversationId: noHome.workroomId,
        senderId: workspace.ownerId,
        kind: "event",
        content: "assigned standalone task",
        metadata: WAKES_ASSIGNEE,
        countsUnread: false,
        breaksFreshness: false,
      });
    });

    const needs = await expectMatchesReferenceAndNeedsAgent();
    expect(needs.length).toBeGreaterThanOrEqual(8);
  });

  it("handles missing read_states cursors, multiple unread mentions and self-wakes, and archived agents", async () => {
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    let multiMentionChannelId = "";
    let noCursorMentionChannelId = "";
    let noCursorSelfWakeConvId = "";
    let noCursorTaskWorkroomId = "";
    let firstUnreadMentionAt: Date | undefined;
    let unreadMentionSeqs: number[] = [];
    let activeAgentId = "";
    let archivedAgentId = "";

    await database.db.transaction(async (tx) => {
      activeAgentId = workspace.agentId;
      const archivedAgent = await createActor(tx, "agent", {
        defaultRunnerId: workspace.runnerId,
        runtime: "claude",
      });
      archivedAgentId = archivedAgent.id;

      // 1. Multiple unread mentions in one conversation: one handled mention before the cursor,
      //    two unread mentions (different timestamps), and one depth-capped mention after them.
      //    Verifies `max(conv_seq)` only filters candidates while `since` and `causes` keep all unread causes.
      const multiMentionChannel = await createConversation(tx, { kind: "channel", name: "multi-mention" }, [
        workspace.ownerId,
        activeAgentId,
        archivedAgentId,
      ]);
      multiMentionChannelId = multiMentionChannel.id;
      await appendMessage(tx, {
        conversationId: multiMentionChannel.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "handled mention before cursor",
        mentions: [activeAgentId, archivedAgentId],
        countsUnread: true,
        breaksFreshness: true,
      });
      await tx.insert(readStates).values({
        actorId: activeAgentId,
        targetKind: "conv",
        targetId: multiMentionChannel.id,
        lastReadSeq: 1,
        lastDeliveredSeq: 1,
      });
      const firstUnread = await appendMessage(tx, {
        conversationId: multiMentionChannel.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "first unread mention",
        mentions: [activeAgentId, archivedAgentId],
        countsUnread: true,
        breaksFreshness: true,
      });
      const secondUnread = await appendMessage(tx, {
        conversationId: multiMentionChannel.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "second unread mention",
        mentions: [activeAgentId],
        countsUnread: true,
        breaksFreshness: true,
      });
      await appendMessage(tx, {
        conversationId: multiMentionChannel.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "mention at depth limit",
        mentions: [activeAgentId],
        wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT,
        countsUnread: true,
        breaksFreshness: true,
      });
      firstUnreadMentionAt = new Date("2026-12-10T01:00:00Z");
      await tx.update(messages).set({ createdAt: firstUnreadMentionAt }).where(eq(messages.id, firstUnread.id));
      await tx.update(messages).set({ createdAt: new Date("2026-12-10T02:00:00Z") }).where(eq(messages.id, secondUnread.id));
      unreadMentionSeqs = [firstUnread.convSeq, secondUnread.convSeq];

      // 2. Unread mention with NO `read_states` row at all (tests coalesce after LEFT JOIN conv_read_states).
      const noCursorMentionChannel = await createConversation(tx, { kind: "channel", name: "no-cursor-mention" }, [
        workspace.ownerId,
        activeAgentId,
        archivedAgentId,
      ]);
      noCursorMentionChannelId = noCursorMentionChannel.id;
      await appendMessage(tx, {
        conversationId: noCursorMentionChannel.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "mention with no read state",
        mentions: [activeAgentId, archivedAgentId],
        countsUnread: true,
        breaksFreshness: true,
      });

      // 3. Multiple self-wakes with NO `read_states` row at all (for both active and archived agents).
      const noCursorSelfWake = await createConversation(tx, { kind: "channel", name: "no-cursor-self-wake" }, [
        workspace.ownerId,
        activeAgentId,
        archivedAgentId,
      ]);
      noCursorSelfWakeConvId = noCursorSelfWake.id;
      await appendMessage(tx, {
        conversationId: noCursorSelfWake.id,
        senderId: activeAgentId,
        kind: "event",
        content: "self wake 1",
        metadata: SELF_WAKE,
        countsUnread: false,
        breaksFreshness: false,
      });
      await appendMessage(tx, {
        conversationId: noCursorSelfWake.id,
        senderId: activeAgentId,
        kind: "event",
        content: "self wake 2",
        metadata: SELF_WAKE,
        countsUnread: false,
        breaksFreshness: false,
      });
      await appendMessage(tx, {
        conversationId: noCursorSelfWake.id,
        senderId: archivedAgentId,
        kind: "event",
        content: "archived agent self wake",
        metadata: SELF_WAKE,
        countsUnread: false,
        breaksFreshness: false,
      });

      // 4. Closed Task with NO `read_states` row that received chat from someone else (Branch 3 coalesce).
      const noCursorTask = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: activeAgentId,
        status: "done",
      });
      noCursorTaskWorkroomId = noCursorTask.workroomId;
      await appendMessage(tx, {
        conversationId: noCursorTask.workroomId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "chat on closed task with no read state",
        countsUnread: true,
        breaksFreshness: true,
      });

      // 5. Archived agent with DM, followed thread, and assigned active Task — none may wake it.
      const archivedDmKey = [workspace.ownerId, archivedAgentId].toSorted().join(":");
      const archivedDm = await createConversation(tx, { kind: "dm", dmKey: archivedDmKey }, [workspace.ownerId, archivedAgentId]);
      await appendMessage(tx, {
        conversationId: archivedDm.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "dm to archived agent",
        countsUnread: true,
        breaksFreshness: true,
      });
      const rootMsg = await appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "root for archived follower",
        countsUnread: true,
        breaksFreshness: true,
      });
      const archivedThread = await createConversation(tx, {
        kind: "thread",
        parentConversationId: workspace.channelId,
        parentMessageId: rootMsg.id,
      });
      await tx.insert(readStates).values({
        actorId: archivedAgentId,
        targetKind: "conv",
        targetId: archivedThread.id,
        following: true,
      });
      await appendMessage(tx, {
        conversationId: archivedThread.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "reply for archived follower",
        countsUnread: true,
        breaksFreshness: true,
      });
      const archivedTask = await insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        assigneeId: archivedAgentId,
        status: "in_progress",
      });
      await appendMessage(tx, {
        conversationId: archivedTask.workroomId,
        senderId: workspace.ownerId,
        kind: "event",
        content: "assigned before archive",
        metadata: WAKES_ASSIGNEE,
        countsUnread: false,
        breaksFreshness: false,
      });

      await tx.update(actors).set({ archivedAt: new Date("2026-12-11T12:00:00Z") }).where(eq(actors.id, archivedAgentId));
    });

    const needs = await expectMatchesReferenceAndNeedsAgent();
    expect(needs.some((n) => n.agentId === archivedAgentId)).toBe(false);

    const multiNeed = needs.find((n) => n.agentId === activeAgentId && n.conversationId === multiMentionChannelId);
    expect(multiNeed).toBeDefined();
    expect(multiNeed?.since).toEqual(firstUnreadMentionAt);
    expect(multiNeed?.causes.map((c) => c.convSeq)).toEqual(unreadMentionSeqs);

    expect(needs.some((n) => n.agentId === activeAgentId && n.conversationId === noCursorMentionChannelId)).toBe(true);
    const selfWakeNeed = needs.find((n) => n.agentId === activeAgentId && n.conversationId === noCursorSelfWakeConvId);
    expect(selfWakeNeed?.causes.map((c) => c.convSeq)).toEqual([1, 2]);
    expect(needs.some((n) => n.agentId === activeAgentId && n.conversationId === noCursorTaskWorkroomId)).toBe(true);
  });
});

/**
 * A Task the owner has, waiting for the agent's answer: a person's background message, then the question at hop 2,
 * then a person's remark. The agent is not the assignee, so its non-Task Run is the one to be woken.
 */
async function askAgent(): Promise<{
  readonly workspace: Awaited<ReturnType<typeof seedWorkspace>>;
  readonly workroomId: string;
  readonly questionSeq: number;
  readonly questionId: string;
}> {
  const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
  return database.db.transaction(async (tx) => {
    const assignee = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
    const task = await insertTask(tx, workspace.ownerId, {
      homeId: workspace.channelId,
      assigneeId: assignee.id,
      status: "waiting",
      waitingOn: "answer",
      waitingForId: workspace.agentId,
    });
    await appendMessage(tx, {
      conversationId: task.workroomId,
      senderId: workspace.ownerId,
      kind: "chat",
      content: "the background to the question",
      countsUnread: true,
      breaksFreshness: true,
    });
    const question = await appendMessage(tx, {
      conversationId: task.workroomId,
      senderId: assignee.id,
      kind: "event",
      content: "waiting for an answer from the agent: agreed?",
      wakeDepth: 2,
      countsUnread: false,
      breaksFreshness: false,
    });
    await tx.update(tasks).set({ waitingEventId: question.id }).where(eq(tasks.id, task.id));
    await appendMessage(tx, {
      conversationId: task.workroomId,
      senderId: workspace.ownerId,
      kind: "chat",
      content: "a remark after the question",
      countsUnread: true,
      breaksFreshness: true,
    });
    return { workspace, workroomId: task.workroomId, questionSeq: question.convSeq, questionId: question.id };
  });
}

/** What needs the asked agent: the Task's assignee is woken by the owner's chat in its workroom, by its own rule. */
async function needsOfAsked(agentId: string): Promise<Need[]> {
  return (await expectMatchesReferenceAndNeedsAgent()).filter((need) => need.agentId === agentId);
}

async function setPosition(agentId: string, conversationId: string, position: { lastReadSeq?: number; lastDeliveredSeq?: number }): Promise<void> {
  await database.db
    .insert(readStates)
    .values({ actorId: agentId, targetKind: "conv", targetId: conversationId, ...position })
    .onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: position });
}

describe("the question a Task asks an agent (T-467)", () => {
  it("still wakes the agent in the Task when it read the question in another session, for the question alone", async () => {
    const { workspace, workroomId, questionSeq, questionId } = await askAgent();
    // Read everything elsewhere, as `pier read T-n` from a session of its own Task does; never given any of it here.
    await setPosition(workspace.agentId, workroomId, { lastReadSeq: questionSeq + 1, lastDeliveredSeq: 0 });

    const needs = await needsOfAsked(workspace.agentId);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({ agentId: workspace.agentId, conversationId: workroomId, taskId: null });
    // The remark and the background were read, so they no longer need the agent: the question does.
    expect(needs[0]?.causes).toEqual([{ id: questionId, convSeq: questionSeq }]);
  });

  it("does not wake the agent again once a turn of its in the Task was given the question, answered or not", async () => {
    const { workspace, workroomId, questionSeq } = await askAgent();
    await setPosition(workspace.agentId, workroomId, { lastReadSeq: 0, lastDeliveredSeq: questionSeq + 1 });
    expect(await needsOfAsked(workspace.agentId)).toEqual([]);

    // Given the question, but not what was said after it: that is what wakes it, by the rule for chat.
    await setPosition(workspace.agentId, workroomId, { lastReadSeq: 0, lastDeliveredSeq: questionSeq });
    const needs = await needsOfAsked(workspace.agentId);
    expect(needs[0]?.causes.map((cause) => cause.convSeq)).toEqual([questionSeq + 1]);
  });

  it("goes on with the hops of the question and wakes nobody once the Task no longer waits for it", async () => {
    const { workspace, workroomId, questionSeq } = await askAgent();
    await setPosition(workspace.agentId, workroomId, { lastReadSeq: questionSeq + 1 });
    await database.db.update(tasks).set({ status: "in_progress", waitingOn: null, waitingForId: null, waitingEventId: null });
    expect(await needsOfAsked(workspace.agentId)).toEqual([]);
  });

  it("leaves a direct message, a mention and chat in the waiting Task's workroom to how far the agent's read position stands", async () => {
    const { workspace, workroomId, questionSeq } = await askAgent();
    const { dmId, channelId } = await database.db.transaction(async (tx) => {
      const dmKey = [workspace.ownerId, workspace.agentId].toSorted().join(":");
      const dm = await createConversation(tx, { kind: "dm", dmKey }, [workspace.ownerId, workspace.agentId]);
      await appendMessage(tx, { conversationId: dm.id, senderId: workspace.ownerId, kind: "chat", content: "a direct message", countsUnread: true, breaksFreshness: true });
      const channel = await createConversation(tx, { kind: "channel", name: "mentions" }, [workspace.ownerId, workspace.agentId]);
      await appendMessage(tx, {
        conversationId: channel.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "a mention",
        mentions: [workspace.agentId],
        countsUnread: true,
        breaksFreshness: true,
      });
      return { dmId: dm.id, channelId: channel.id };
    });
    // The question itself was given to a turn in the Task; what came after it, and the others, only lie behind the read position.
    await setPosition(workspace.agentId, workroomId, { lastReadSeq: questionSeq + 1, lastDeliveredSeq: questionSeq });
    await setPosition(workspace.agentId, dmId, { lastReadSeq: 1 });
    await setPosition(workspace.agentId, channelId, { lastReadSeq: 1 });
    expect(await needsOfAsked(workspace.agentId)).toEqual([]);

    // Unread, the same messages wake it as before.
    await database.db.update(readStates).set({ lastReadSeq: 0 });
    const woken = await needsOfAsked(workspace.agentId);
    expect(woken.map((need) => need.conversationId).toSorted()).toEqual([channelId, dmId, workroomId].toSorted());
  });
});
