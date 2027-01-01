import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { readStates, runs, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, emptyDatabase, insertTask, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { RunFencedError } from "../errors.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, SELF_WAKE } from "../runs/wake.ts";
import { appendMessage } from "./appendMessage.ts";
import { readMessages } from "./readMessages.ts";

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

interface World {
  readonly workspace: Workspace;
  readonly task: { readonly id: string; readonly number: number; readonly workroomId: string };
  readonly dmId: string;
  /** The agent as its Run for the Task asks, and as its Run outside Tasks, in the direct conversation, does. */
  readonly taskRun: Actor;
  readonly otherRun: Actor;
  readonly taskRunId: string;
}

/** An agent with a Task in progress, its Run for the Task, and its Run outside Tasks in a direct conversation. */
async function world(): Promise<World> {
  return database.db.transaction(async (tx) => {
    const workspace = await seedWorkspace(tx);
    const task = await insertTask(tx, workspace.ownerId, {
      assigneeId: workspace.agentId,
      status: "in_progress",
      homeId: workspace.channelId,
    });
    const dmKey = [workspace.ownerId, workspace.agentId].toSorted().join(":");
    const dm = await createConversation(tx, { kind: "dm", dmKey }, [workspace.ownerId, workspace.agentId]);
    const taskRun = await startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroomId });
    const otherRun = await startRun(tx, workspace, { targetConversationId: dm.id });
    const agent = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" } as const;
    return {
      workspace,
      task,
      dmId: dm.id,
      taskRun: { ...agent, run: { id: taskRun.id, runnerId: workspace.runnerId } },
      otherRun: { ...agent, run: { id: otherRun.id, runnerId: workspace.runnerId } },
      taskRunId: taskRun.id,
    };
  });
}

const say = (conversationId: string, senderId: string, content: string) =>
  database.db.transaction((tx) =>
    appendMessage(tx, { conversationId, senderId, kind: "chat", content, countsUnread: true, breaksFreshness: true }),
  );

const read = (reader: Actor, target: string, query: { unread?: "true"; after?: number; limit?: number } = { unread: "true" }) =>
  database.db.transaction((tx) => readMessages(tx, reader, target, { limit: 50, ...query }));

const position = async (agentId: string, conversationId: string): Promise<number> => {
  const [state] = await database.db
    .select({ lastReadSeq: readStates.lastReadSeq })
    .from(readStates)
    .where(and(eq(readStates.actorId, agentId), eq(readStates.targetId, conversationId)));
  return state?.lastReadSeq ?? 0;
};

const needsOf = async (agentId: string) => (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).filter((need) => need.agentId === agentId);

describe("a session reading where another session of the agent's is woken (T-572)", () => {
  it("only looks at the Task's workroom from the agent's other session: the Task's session is still woken for it", async () => {
    const { workspace, task, otherRun } = await world();
    // Said while the Task's session is at work, as the narrowed scope of T-68:18 was.
    const sent = await say(task.workroomId, workspace.ownerId, "Scope change: leave the importer out.");

    const page = await read(otherRun, `T-${task.number}`);
    expect(page.messages.map((message) => message.content)).toEqual(["Scope change: leave the importer out."]);
    // Nothing moved: the answer says where the agent's position stays, which is where the Run's own record starts.
    expect(page.last_read_seq).toBe(0);
    expect(await position(workspace.agentId, task.workroomId)).toBe(0);

    const needs = await needsOf(workspace.agentId);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({ conversationId: task.workroomId, taskId: task.id });
    expect(needs[0]?.causes).toEqual([{ id: sent.id, convSeq: sent.convSeq, said: true }]);
  });

  it("reads the workroom for the agent from the Task's own session, done with it once that turn ends well (T-1136)", async () => {
    const { workspace, task, taskRun, taskRunId } = await world();
    await say(task.workroomId, workspace.ownerId, "Scope change: leave the importer out.");

    const page = await read(taskRun, `T-${task.number}`);
    expect(page.last_read_seq).toBe(1);
    // The turn in flight has it, and is not handed it again. Until that turn ends well it is still owed: a turn that
    // fails has it to do again (obligations.scenarios.ts).
    expect(await needsOf(workspace.agentId)).toEqual([]);
    await database.db.transaction((tx) => acknowledgeDeliveries(tx, workspace.agentId, {}, { markRead: true, runId: taskRunId }));
    expect(await needsOf(workspace.agentId)).toEqual([]);
  });

  it("only looks from a Task's session at another Task of the agent's, at a channel and at a direct conversation", async () => {
    const { workspace, task, dmId, taskRun } = await world();
    const other = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { assigneeId: workspace.agentId, status: "in_progress", homeId: workspace.channelId }),
    );
    await say(other.workroomId, workspace.ownerId, "Over here too.");
    await say(dmId, workspace.ownerId, "And a word in private.");
    await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        content: `@${workspace.agent.handle} and one in the channel`,
        mentions: [workspace.agentId],
        countsUnread: true,
        breaksFreshness: true,
      }),
    );

    await read(taskRun, `T-${other.number}`);
    await read(taskRun, `@${workspace.owner.handle}`);
    await read(taskRun, `#${workspace.channelName}`);
    expect(await position(workspace.agentId, other.workroomId)).toBe(0);
    expect(await position(workspace.agentId, dmId)).toBe(0);
    expect(await position(workspace.agentId, workspace.channelId)).toBe(0);
    expect((await needsOf(workspace.agentId)).map((need) => need.conversationId).toSorted()).toEqual(
      [other.workroomId, dmId, workspace.channelId].toSorted(),
    );
    // The Task's own workroom was not touched.
    expect(task.workroomId).not.toBe(other.workroomId);
  });

  it("does not read an agent's mention in a channel for the agent from its session outside Tasks, which is still handed it there (T-1136:39)", async () => {
    const { workspace, otherRun } = await world();
    await database.db.transaction(async (tx) => {
      const colleague = await createActor(tx, "agent");
      await appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: colleague.id,
        kind: "chat",
        content: `@${workspace.agent.handle} a question`,
        mentions: [workspace.agentId],
        countsUnread: true,
        breaksFreshness: true,
      });
    });

    await read(otherRun, `#${workspace.channelName}`);
    expect(await position(workspace.agentId, workspace.channelId)).toBe(0);
    // Read in a conversation the Run was not started for, it settles nothing: the agent is woken there for it.
    expect((await needsOf(workspace.agentId)).map((need) => need.conversationId)).toEqual([workspace.channelId]);
  });

  it("stops short of the agent's own wake that no turn was given yet, read from a session started elsewhere", async () => {
    const { workspace, otherRun } = await world();
    const root = await say(workspace.channelId, workspace.ownerId, "The release.");
    const thread = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: workspace.channelId, parentMessageId: root.id }),
    );
    // Said by another agent: a person's message would hold the position by itself (readElsewhere.test.ts).
    const colleague = await database.db.transaction((tx) => createActor(tx, "agent"));
    await say(thread.id, colleague.id, "Deploying now.");
    const wake = await database.db.transaction((tx) =>
      appendMessage(tx, { conversationId: thread.id, senderId: workspace.agentId, kind: "event", content: "Look at the deploy.", metadata: SELF_WAKE, countsUnread: false, breaksFreshness: false }),
    );
    await say(thread.id, colleague.id, "Done.");
    await database.db.insert(readStates).values({ actorId: workspace.agentId, targetKind: "conv", targetId: thread.id, following: true });

    await read(otherRun, thread.id);
    expect(await position(workspace.agentId, thread.id)).toBe(wake.convSeq - 1);
    const needs = await needsOf(workspace.agentId);
    expect(needs.map((need) => need.conversationId)).toEqual([thread.id]);
    expect(needs[0]?.causes[0]).toEqual({ id: wake.id, convSeq: wake.convSeq });

    // Once a turn there was given it and ended well, the wake holds nothing up.
    const shown = [{ id: wake.id, delivery: 0 }];
    await database.db.transaction((tx) => acknowledgeDeliveries(tx, workspace.agentId, { [thread.id]: { delivered: wake.convSeq, shown } }, { markRead: true }));
    await read(otherRun, thread.id, { after: 0 });
    expect(await position(workspace.agentId, thread.id)).toBe(3);
  });

  it("reads past the agent's own wake in the conversation the session was started for", async () => {
    const { workspace, otherRun } = await world();
    // One Run outside Tasks at a time: the one in the direct conversation ended, and one began in the channel.
    await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, otherRun.run?.id ?? ""));
    const run = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: workspace.channelId, status: "idle" }));
    await database.db.transaction((tx) =>
      appendMessage(tx, { conversationId: workspace.channelId, senderId: workspace.agentId, kind: "event", content: "Look again.", metadata: SELF_WAKE, countsUnread: false, breaksFreshness: false }),
    );
    const agent = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" } as const;

    await read({ ...agent, run: { id: run.id, runnerId: workspace.runnerId } }, `#${workspace.channelName}`);
    expect(await position(workspace.agentId, workspace.channelId)).toBe(1);
  });

  it("looks at the next page from where the last one ended, and the Task's session is given both (T-572:8)", async () => {
    const { workspace, task, otherRun } = await world();
    await say(task.workroomId, workspace.ownerId, "First change.");
    await say(task.workroomId, workspace.ownerId, "Second change.");

    const first = await read(otherRun, `T-${task.number}`, { unread: "true", limit: 1 });
    expect(first.messages.map((message) => message.conv_seq)).toEqual([1]);
    expect(first.last_read_seq).toBe(0);
    const second = await read(otherRun, `T-${task.number}`, { after: 1, limit: 1 });
    expect(second.messages.map((message) => message.conv_seq)).toEqual([2]);

    const needs = await needsOf(workspace.agentId);
    expect(needs[0]?.causes.map((cause) => cause.convSeq)).toEqual([1, 2]);
  });

  it("checks whose the workroom is after the page, so an assignment on it counts for the Task's session", async () => {
    const { workspace, otherRun } = await world();
    const unassigned = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { status: "todo", homeId: workspace.channelId }));
    await say(unassigned.workroomId, workspace.ownerId, "Whoever takes this: start with the importer.");
    await database.db.update(tasks).set({ assigneeId: workspace.agentId }).where(eq(tasks.id, unassigned.id));

    await read(otherRun, `T-${unassigned.number}`);
    expect(await position(workspace.agentId, unassigned.workroomId)).toBe(0);
  });

  it("refuses to read for a Run that has ended", async () => {
    const { task, taskRun, taskRunId } = await world();
    await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, taskRunId));
    await expect(read(taskRun, `T-${task.number}`)).rejects.toBeInstanceOf(RunFencedError);
  });
});
