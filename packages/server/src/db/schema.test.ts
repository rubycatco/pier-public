import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appendMessage } from "../messages/appendMessage.ts";
import type { Database, DbTx } from "./client.ts";
import { actors, conversationMembers, conversations, runs, taskDependencies } from "./schema.ts";
import {
  createPgliteDatabase,
  firstRow,
  insertTask,
  seedWorkspace,
  violatedConstraint,
  type Workspace,
} from "./testing.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase({ fromEmpty: true });
});
afterAll(async () => {
  await database.close();
});

const seed = (): Promise<Workspace> => database.db.transaction((tx) => seedWorkspace(tx));

const writesInTransaction = (_tx: DbTx): void => {};

const startRun = (workspace: Workspace, values: Partial<typeof runs.$inferInsert> = {}) =>
  database.db
    .insert(runs)
    .values({
      agentId: workspace.agentId,
      targetConversationId: workspace.channelId,
      runnerId: workspace.runnerId,
      status: "running",
      ...values,
    })
    .returning({ id: runs.id });

const insertConversation = (values: typeof conversations.$inferInsert) =>
  database.db.insert(conversations).values(values);

describe("the Step 1 migration on an empty database", () => {
  it("accepts an owner, their runner, an agent on that runner and a shared channel in one transaction", async () => {
    const workspace = await seed();

    const members = await database.db
      .select({ actorId: conversationMembers.actorId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, workspace.channelId));
    expect(members.map((member) => member.actorId).toSorted()).toEqual(
      [workspace.ownerId, workspace.agentId].toSorted(),
    );
  });

  it("gives a transaction a type the pool handle does not satisfy", () => {
    // @ts-expect-error A pool handle must not reach code that requires an open transaction.
    writesInTransaction(database.db);
  });
});

describe("live Runs", () => {
  it.each(["starting", "running", "idle"] as const)(
    "refuses a second non-Task Run for an agent in a conversation where its first is %s",
    async (status) => {
      const workspace = await seed();
      await startRun(workspace, { status });

      expect(await violatedConstraint(startRun(workspace))).toBe("uq_active_conversation_run");
    },
  );

  it("lets an agent have a live non-Task Run in each of several conversations", async () => {
    const workspace = await seed();
    const [elsewhere] = await database.db.insert(conversations).values({ kind: "channel", name: "elsewhere" }).returning({ id: conversations.id });
    await startRun(workspace);

    await expect(startRun(workspace, { targetConversationId: elsewhere?.id ?? "" })).resolves.toHaveLength(1);
  });

  it.each(["stopped", "failed", "fenced"] as const)(
    "allows a new non-Task Run once the previous one is %s",
    async (status) => {
      const workspace = await seed();
      const first = firstRow(await startRun(workspace));
      await database.db.update(runs).set({ status }).where(eq(runs.id, first.id));

      await expect(startRun(workspace)).resolves.toHaveLength(1);
    },
  );

  it("counts non-Task Runs per agent, not per database", async () => {
    const [one, other] = [await seed(), await seed()];
    await startRun(one);

    await expect(startRun(other)).resolves.toHaveLength(1);
  });

  it("lets an agent work on several Tasks beside its non-Task Run, with one live Run per Task", async () => {
    const workspace = await seed();
    const [taskA, taskB] = await database.db.transaction(async (tx) => [
      await insertTask(tx, workspace.ownerId),
      await insertTask(tx, workspace.ownerId),
    ]);
    await startRun(workspace);
    await startRun(workspace, { taskId: taskA.id });
    await startRun(workspace, { taskId: taskB.id, status: "idle" });

    expect(await violatedConstraint(startRun(workspace, { taskId: taskB.id }))).toBe("uq_active_task_run");
  });

  it("belong to a Task that exists, or to none", async () => {
    const workspace = await seed();

    expect(await violatedConstraint(startRun(workspace, { taskId: "0b0f4a52-6f6f-4a53-9d0c-0c2f6f3f1a01" }))).toBe(
      "runs_task_id_tasks_id_fk",
    );
  });
});

describe("conversations", () => {
  it("requires a dm_key on a DM and refuses one anywhere else", async () => {
    expect(await violatedConstraint(insertConversation({ kind: "dm" }))).toBe("conversations_dm_key_check");
    expect(await violatedConstraint(insertConversation({ kind: "channel", name: "random", dmKey: "a:b" }))).toBe(
      "conversations_dm_key_check",
    );
  });

  it("refuses a second DM between the same two actors", async () => {
    const { ownerId, agentId } = await seed();
    const dmKey = [ownerId, agentId].toSorted().join(":");
    await insertConversation({ kind: "dm", dmKey });

    expect(await violatedConstraint(insertConversation({ kind: "dm", dmKey }))).toBe("conversations_dm_key_unique");
  });

  it("hangs at most one thread on a message, and none on nothing", async () => {
    const workspace = await seed();
    const [first, second] = await database.db.transaction(async (tx) => {
      const message = {
        conversationId: workspace.channelId,
        senderId: workspace.ownerId,
        kind: "chat",
        countsUnread: true,
        breaksFreshness: true,
      } as const;
      return [
        await appendMessage(tx, { ...message, content: "first" }),
        await appendMessage(tx, { ...message, content: "second" }),
      ];
    });
    const thread = (parentMessageId: string | null) =>
      insertConversation({ kind: "thread", parentConversationId: workspace.channelId, parentMessageId });

    await thread(first.id);
    await thread(second.id);
    expect(await violatedConstraint(thread(first.id))).toBe("uq_thread_per_message");
    expect(await violatedConstraint(thread(null))).toBe("conversations_thread_parent_check");
  });
});

/** A Task of a new workspace's agent, with these columns. */
const withTask = async (values: Parameters<typeof insertTask>[2]) => {
  const workspace = await seed();
  return database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { assigneeId: workspace.agentId, ...values }));
};

describe("tasks", () => {
  it("say what they wait for exactly while they wait", async () => {
    await withTask({ status: "waiting", waitingOn: "answer" });
    await withTask({ status: "in_progress" });

    expect(await violatedConstraint(withTask({ status: "waiting" }))).toBe("tasks_waiting_check");
    expect(await violatedConstraint(withTask({ status: "in_progress", waitingOn: "answer" }))).toBe("tasks_waiting_check");
  });

  it("have someone responsible while they are in progress or waiting, and need nobody otherwise", async () => {
    await withTask({ status: "todo", assigneeId: null });
    await withTask({ status: "done", assigneeId: null });

    expect(await violatedConstraint(withTask({ status: "in_progress", assigneeId: null }))).toBe("tasks_held_by_assignee_check");
    expect(await violatedConstraint(withTask({ status: "waiting", waitingOn: "external", assigneeId: null }))).toBe(
      "tasks_held_by_assignee_check",
    );
  });

  it("are numbered in the order they are made, and never depend on themselves", async () => {
    const [first, second] = [await withTask({}), await withTask({})];

    expect(second.number).toBeGreaterThan(first.number);
    expect(
      await violatedConstraint(database.db.insert(taskDependencies).values({ taskId: first.id, dependsOnTaskId: first.id })),
    ).toBe("task_dependencies_not_itself_check");
  });
});

describe("actor avatar_seed", () => {
  it("accepts null or trimmed printable strings up to 64 chars and rejects invalid values", async () => {
    const workspace = await seed();
    await database.db.update(actors).set({ avatarSeed: "berth-42" }).where(eq(actors.id, workspace.ownerId));
    await database.db.update(actors).set({ avatarSeed: "a".repeat(64) }).where(eq(actors.id, workspace.ownerId));
    await database.db.update(actors).set({ avatarSeed: null }).where(eq(actors.id, workspace.ownerId));

    for (const invalid of ["", " leading", "trailing ", "a".repeat(65), "line1\nline2", "tab\there"]) {
      expect(
        await violatedConstraint(
          database.db.update(actors).set({ avatarSeed: invalid }).where(eq(actors.id, workspace.ownerId)),
        ),
        `expected ${JSON.stringify(invalid)} to fail actors_avatar_seed_check`,
      ).toBe("actors_avatar_seed_check");
    }
  });
});
