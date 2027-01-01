import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { messages, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, rewordChanges, sayPrResult, sayTaskEvent, seedWorkspace, setTaskMergedPrs, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { TASK_CHANGE_KEY } from "./taskChange.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
let page: WebSessionCaller;
const now = new Date("2026-11-02T10:00:00Z");
const query = "?day=2026-11-01&tz=America/Los_Angeles";
beforeAll(async () => {
  database = await createPgliteDatabase();
  workspace = await database.db.transaction(seedWorkspace);
  api = apiClient(createApp({ db: database.db, isDraining: () => false, now: () => now }));
  page = await api.webLogin(workspace.owner);
});
afterAll(async () => { await database.close(); });

/** What an event from before its fields were kept (T-2604) has: its sentence alone. */
const older = (content: string | undefined) => (content === undefined ? {} : { content, metadata: {} });

it("limits trends to the owner web session and validates the calendar and zone", async () => {
  for (const caller of [workspace.agent, workspace.owner]) {
    expect((await api.taskTrends(caller, query)).status).toBe(403);
  }
  for (const invalid of ["?day=2026-02-29", "?day=2026-11-03", "?day=2026-10-01&tz=bad", "?day=oops"]) {
    expect((await api.taskTrends(page, invalid)).status).toBe(400);
  }
});

it("counts each Task done once, deduplicates recorded merges, omits private Homes and stops a wait at local midnight", async () => {
  const { owner, agent } = workspace;
  const room = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [agent.id]));
  for (const home of [null, null, "#" + room.name]) {
    const task = (await api.createTask(agent, { title: "Ship", home, assignee: agent.handle })).body.task;
    await api.updateTask(agent, task.ref, { status: "in_progress" });
    await api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "A reply." });
    await api.updateTask(agent, task.ref, { status: "in_progress" });
    await api.updateTask(agent, task.ref, { status: "done" });
    await database.db.transaction(async (tx) => {
      const rows = await tx.select({ id: messages.id }).from(messages)
        .where(eq(messages.conversationId, task.workroom_conversation_id)).orderBy(asc(messages.convSeq));
      expect(rows.length).toBe(5);
      const start = Date.parse("2026-11-01T07:00:00Z");
      for (const [i, row] of rows.entries()) {
        const content = i === 2 ? "in progress → waiting; waits for an answer from @" + owner.handle + ": Ready?"
          : i === 4 ? "in progress → done; merged: o/r#5 (5555555)" : undefined;
        await tx.update(messages).set({
          createdAt: new Date(start + (i - 3) * 60_000 + (i === 4 ? 24 * 3_600_000 : 0)), ...older(content),
        }).where(eq(messages.id, row.id));
      }
      await tx.update(tasks).set({ mergedPrs: [
        { repo: "O/R", number: 5, url: "https://github.com/O/R/pull/5", merge_commit: "5".repeat(40) },
      ] }).where(eq(tasks.id, task.id));
    });
  }
  const result = await api.taskTrends(page, query);
  expect(result.error).toBeUndefined();
  expect(result.body.days).toHaveLength(7);
  expect(result.body.days.at(-2)).toMatchObject({ date: "2026-10-31", asks: 2, waited_ms: 120000, done: 0 });
  expect(result.body.days.at(-1)).toEqual({ date: "2026-11-01", done: 2, merged: 1, asks: 0, waited_ms: 0 });
  const previous = await api.taskTrends(page, query.replace("11-01", "10-31"));
  expect(previous.body.days.at(-1)).toEqual({ date: "2026-10-31", done: 0, merged: 0, asks: 2, waited_ms: 120000 });
});

it("counts a Task done whose closing called off a wake (T-1599)", async () => {
  const today = "?day=2026-11-02&tz=America/Los_Angeles";
  const done = async () => (await api.taskTrends(page, today)).body.days.at(-1)?.done;
  const before = (await done()) ?? 0;
  const task = (await api.createTask(workspace.owner, { title: "Watch the queue", assignee: workspace.agent.handle })).body.task;
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  await api.updateTask(run.asRun, task.ref, { status: "in_progress" });
  expect((await api.setWake(run.asRun, { in_seconds: 3_600, reason: "look at the queue" })).status).toBe(201);
  expect((await api.updateTask(run.asRun, task.ref, { status: "done" })).status).toBe(200);
  const said = await database.db.select({ id: messages.id, content: messages.content }).from(messages)
    .where(eq(messages.conversationId, task.workroom_conversation_id)).orderBy(asc(messages.convSeq));
  expect(said.at(-1)?.content).toMatch(new RegExp(`^in progress → done; called off @${workspace.agent.handle}'s wake \\d+$`));
  await database.db.update(messages).set({ createdAt: new Date(now.getTime() - 60_000) }).where(eq(messages.conversationId, task.workroom_conversation_id));
  expect(await done()).toBe(before + 1);
});

it("goes by what each change is kept as, whatever its sentence says, and leaves out a reminder (T-2604)", async () => {
  const { owner, agent } = workspace;
  const today = "?day=2026-11-02&tz=America/Los_Angeles";
  const read = async () => (await api.taskTrends(page, today)).body.days.at(-1)!;
  const before = await read();
  const task = (await api.createTask(agent, { title: "Ship", assignee: agent.handle })).body.task;
  const room = eq(messages.conversationId, task.workroom_conversation_id);
  const step = async (body: Record<string, unknown>) => {
    const changed = await api.updateTask(agent, task.ref, body);
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  };
  await step({ status: "in_progress" });
  await step({ status: "waiting", waiting_on: "approval", waiting_note: "Merge?" });
  // Pier's word that the question still waits names whom it asks too, and is no ask of its own.
  await sayTaskEvent(database.db, Number(task.ref.slice(2)), "still waits for your answer", { [ASKS_KEY]: owner.id, reminds: true });
  expect((await api.decideTask(owner, task.ref, "approve")).status).toBe(200);
  await step({ status: "done" });
  // One a minute, the last a minute ago.
  const rows = await database.db.select({ id: messages.id }).from(messages).where(room).orderBy(asc(messages.convSeq));
  expect(rows).toHaveLength(6);
  for (const [i, { id }] of rows.entries()) {
    await database.db.update(messages).set({ createdAt: new Date(now.getTime() - (rows.length - i) * 60_000) }).where(eq(messages.id, id));
  }
  // As the closing keeps the pull requests it recorded.
  await setTaskMergedPrs(database.db, Number(task.ref.slice(2)), [{ repo: "O/R", number: 91, url: "https://github.com/O/R/pull/91", merge_commit: "9".repeat(40) }]);
  await database.db.update(messages).set({ metadata: { [TASK_CHANGE_KEY]: { status: { from: "in_progress", to: "done" }, merged: ["O/R#91"] } } }).where(eq(messages.id, rows.at(-1)!.id));

  const counted = { ...before, done: before.done + 1, merged: before.merged + 1, asks: before.asks + 1, waited_ms: before.waited_ms + 120_000 };
  expect(await read()).toEqual(counted);
  await rewordChanges(database.db, task.workroom_conversation_id);
  expect(await read()).toEqual(counted);
});

it("leaves what became of pull requests in the database, and reads a Task's merged ones once (T-1721)", async () => {
  const today = "?day=2026-11-02&tz=America/Los_Angeles";
  const { agent } = workspace;
  const before = (await api.taskTrends(page, today)).body.days.at(-1);
  const task = (await api.createTask(agent, { title: "Merge it", assignee: agent.handle })).body.task;
  await api.updateTask(agent, task.ref, { status: "in_progress" });
  const number = Number(task.ref.slice(2));
  await sayPrResult(database.db, number, "o/r#77", "merged:7777777", "7777777", "o/r#77 was merged.");
  await api.updateTask(agent, task.ref, { status: "done" });
  await setTaskMergedPrs(database.db, number, [{ repo: "o/r", number: 77, url: "https://github.com/o/r/pull/77", merge_commit: "7".repeat(40) }]);
  const said = await database.db.select({ id: messages.id, content: messages.content }).from(messages)
    .where(eq(messages.conversationId, task.workroom_conversation_id)).orderBy(asc(messages.convSeq));
  for (const [i, { id, content }] of said.entries()) {
    await database.db.update(messages).set({
      createdAt: new Date(now.getTime() - 60_000 + i), ...older(content === "in progress → done" ? "in progress → done; merged: o/r#77 (7777777)" : undefined),
    }).where(eq(messages.id, id));
  }

  const client = (database.db as unknown as { $client: { transaction: (run: (tx: object) => Promise<unknown>) => Promise<unknown> } }).$client;
  const transaction = client.transaction.bind(client);
  const read: string[] = [];
  client.transaction = (run) => transaction((tx) => run(new Proxy(tx, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = value.apply(target, args);
        if (name !== "query" || !(result instanceof Promise)) return result;
        return result.then((rows: unknown) => (read.push(JSON.stringify(rows)), rows));
      };
    },
  })));
  try {
    expect((await api.taskTrends(page, today)).body.days.at(-1)).toMatchObject({ done: (before?.done ?? 0) + 1, merged: (before?.merged ?? 0) + 1 });
  } finally {
    client.transaction = transaction;
  }
  expect(read.join()).toContain("Merge it");
  expect(read.join()).not.toContain("o/r#77 was merged.");
  expect(read.join().split("https://github.com/o/r/pull/77")).toHaveLength(2);
});

it("omits invisible DM workrooms, preserves conv_seq order for same-timestamp events across days, and keeps chat requests (T-1741)", async () => {
  const { owner, agent } = workspace;
  const before = (await api.taskTrends(page, query)).body.days;
  const beforeOct31 = before.at(-2)!;
  const beforeNov01 = before.at(-1)!;

  // Invisible workroom: Home is a DM between two agents that the owner does not belong to.
  const other = await database.db.transaction((tx) => createActor(tx, "agent"));
  const agentDm = await database.db.transaction((tx) =>
    createConversation(tx, { kind: "dm", dmKey: [agent.id, other.id].toSorted().join(":") }, [agent.id, other.id]),
  );
  const hidden = (await api.createTask(agent, { title: "Hidden DM work", home: agentDm.id, assignee: agent.handle })).body.task;
  await api.updateTask(agent, hidden.ref, { status: "in_progress" });
  await api.updateTask(agent, hidden.ref, { status: "waiting", waiting_on: "external", waiting_note: "Hidden ask" });
  await api.updateTask(agent, hidden.ref, { status: "in_progress" });
  await api.updateTask(agent, hidden.ref, { status: "done" });
  await database.db.transaction(async (tx) => {
    const rows = await tx.select({ id: messages.id }).from(messages)
      .where(eq(messages.conversationId, hidden.workroom_conversation_id)).orderBy(asc(messages.convSeq));
    const noon = Date.parse("2026-11-01T19:00:00Z");
    for (const [i, row] of rows.entries()) {
      const content = i === 2 ? `in progress → waiting; waits for an answer from @${owner.handle}: Hidden?`
        : i === 4 ? "in progress → done; merged: o/r#90 (9090909)" : undefined;
      await tx.update(messages).set({ createdAt: new Date(noon + i * 1_000), ...older(content) }).where(eq(messages.id, row.id));
    }
    await tx.update(tasks).set({
      mergedPrs: [{ repo: "o/r", number: 90, url: "https://github.com/o/r/pull/90", merge_commit: "9".repeat(40) }],
    }).where(eq(tasks.id, hidden.id));
  });

  // Cross-day Task: asks 3 minutes before local midnight (Oct 31), answered and done on Nov 1.
  const crossDay = (await api.createTask(agent, { title: "Cross day", assignee: agent.handle })).body.task;
  await api.updateTask(agent, crossDay.ref, { status: "in_progress" });
  await api.updateTask(agent, crossDay.ref, { status: "waiting", waiting_on: "external", waiting_note: "Cross day ask" });
  await api.updateTask(agent, crossDay.ref, { status: "in_progress" });
  await api.updateTask(agent, crossDay.ref, { status: "done" });
  await database.db.transaction(async (tx) => {
    const rows = await tx.select({ id: messages.id }).from(messages)
      .where(eq(messages.conversationId, crossDay.workroom_conversation_id)).orderBy(asc(messages.convSeq));
    const midnight = Date.parse("2026-11-01T07:00:00Z");
    const times = [midnight - 300_000, midnight - 240_000, midnight - 180_000, midnight + 300_000, midnight + 600_000];
    for (const [i, row] of rows.entries()) {
      const content = i === 2 ? `in progress → waiting; waits for an answer from @${owner.handle}: Ready?`
        : i === 4 ? "in progress → done; merged: o/r#88 (8888888)" : undefined;
      await tx.update(messages).set({ createdAt: new Date(times[i]!), ...older(content) }).where(eq(messages.id, row.id));
    }
    await tx.update(tasks).set({
      mergedPrs: [{ repo: "o/r", number: 88, url: "https://github.com/o/r/pull/88", merge_commit: "8".repeat(40) }],
    }).where(eq(tasks.id, crossDay.id));
  });

  // Same-timestamp Task: all five events share the exact same created_at and rely on conv_seq ordering.
  const sameInstant = (await api.createTask(agent, { title: "Same instant", assignee: agent.handle })).body.task;
  await api.updateTask(agent, sameInstant.ref, { status: "in_progress" });
  await api.updateTask(agent, sameInstant.ref, { status: "waiting", waiting_on: "external", waiting_note: "Instant ask" });
  await api.updateTask(agent, sameInstant.ref, { status: "in_progress" });
  await api.updateTask(agent, sameInstant.ref, { status: "done" });
  await database.db.transaction(async (tx) => {
    const rows = await tx.select({ id: messages.id }).from(messages)
      .where(eq(messages.conversationId, sameInstant.workroom_conversation_id)).orderBy(asc(messages.convSeq));
    const instant = new Date("2026-11-01T18:00:00.000Z");
    for (const [i, row] of rows.entries()) {
      const content = i === 2 ? `in progress → waiting; waits for an answer from @${owner.handle}: Now?`
        : i === 4 ? "in progress → done; merged: o/r#89 (8989898)" : undefined;
      await tx.update(messages).set({ createdAt: instant, ...older(content) }).where(eq(messages.id, row.id));
    }
    await tx.update(tasks).set({
      mergedPrs: [{ repo: "o/r", number: 89, url: "https://github.com/o/r/pull/89", merge_commit: "b".repeat(40) }],
    }).where(eq(tasks.id, sameInstant.id));
  });

  // Chat request branch (`askedInMessages`) stays intact alongside materialized Task events.
  await database.db.transaction(async (tx) => {
    const [ask] = await tx.insert(messages).values({
      conversationId: workspace.channelId,
      convSeq: 500,
      senderId: agent.id,
      kind: "chat",
      content: "Approve this?",
      metadata: { waiting_action: true, request_for: owner.id },
      createdAt: new Date("2026-11-01T20:00:00.000Z"),
    }).returning({ id: messages.id });
    await tx.insert(messages).values({
      conversationId: workspace.channelId,
      convSeq: 501,
      senderId: owner.id,
      kind: "event",
      content: "approved",
      metadata: { request_decision: { request_id: ask!.id } },
      createdAt: new Date("2026-11-01T20:01:00.000Z"),
    });
  });

  const after = (await api.taskTrends(page, query)).body.days;
  expect(after.at(-2)).toEqual({
    date: "2026-10-31",
    done: beforeOct31.done,
    merged: beforeOct31.merged,
    asks: beforeOct31.asks + 1,
    waited_ms: beforeOct31.waited_ms + 180_000,
  });
  expect(after.at(-1)).toEqual({
    date: "2026-11-01",
    done: beforeNov01.done + 2,
    merged: beforeNov01.merged + 2,
    asks: beforeNov01.asks + 2,
    waited_ms: beforeNov01.waited_ms + 60_000,
  });
});
