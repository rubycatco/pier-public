import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { messages, tasks } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, sayPrResult, seedWorkspace, setTaskMergedPrs, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";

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
          createdAt: new Date(start + (i - 3) * 60_000 + (i === 4 ? 24 * 3_600_000 : 0)), content,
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
      createdAt: new Date(now.getTime() - 60_000 + i), content: content === "in progress → done" ? "in progress → done; merged: o/r#77 (7777777)" : content,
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
