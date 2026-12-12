import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import type { PrStatusDto, TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { messages, tasks } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, startRun, untilABackendWaitsForLock, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { recordPrResults } from "./prWatch.ts";

const HEAD = "6f5f4fcda4db89448210efc1062507ffba82c277";
const pr: PrStatusDto = {
  repo: "rubycatco/pier",
  number: 210,
  url: "https://github.com/rubycatco/pier/pull/210",
  state: "open",
  head: HEAD,
  checks: { signature: "pass", total: 3, failed: [] },
};

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let api: ApiClient;
let workspace: Workspace;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});

async function taskInProgress(): Promise<TaskDto> {
  const task = (await api.createTask(workspace.owner, { title: "Watch the pull request", assignee: workspace.agent.handle })).body.task;
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  return task;
}

const keys = async (task: TaskDto) =>
  (
    await database.db
      .select({ metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`(${messages.metadata} -> 'pr_result') IS NOT NULL`))
      .orderBy(asc(messages.convSeq))
  ).map((row) => (row.metadata.pr_result as { key: string }).key);

const record = (task: TaskDto) => recordPrResults(database.db, { taskId: task.id, prs: [pr], askedAt: new Date(), wakeDepthLimit: 4 });

describe("what two daemons say of a Task's pull request at once", () => {
  it("is written once, the second finding it under the workroom's lock", async () => {
    const task = await taskInProgress();
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = database.db.transaction(async (tx) => {
      await lockConversationsInOrder(tx, [task.workroom_conversation_id]);
      holding.resolve();
      await release.promise;
    });
    await holding.promise;
    const both = Promise.all([record(task), record(task)]);
    try {
      await untilABackendWaitsForLock(observer, "advisory");
    } finally {
      release.resolve();
      await holder;
    }
    const written = await both;
    expect(written.filter((each) => each !== undefined)).toHaveLength(1);
    expect(await keys(task)).toEqual(["watching", `checks:${HEAD}:pass`]);
  });

  it("is not written once the Task was closed while it waited", async () => {
    const task = await taskInProgress();
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // A change to the Task holds its row, as closing it does, while the reading's answer comes in.
    const closing = database.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for("update");
      holding.resolve();
      await release.promise;
      await tx.update(tasks).set({ status: "canceled" }).where(eq(tasks.id, task.id));
    });
    await holding.promise;
    const answered = record(task);
    try {
      await untilABackendWaitsForLock(observer, "transactionid");
    } finally {
      release.resolve();
      await closing;
    }
    expect(await answered).toBeUndefined();
    expect(await keys(task)).toEqual([]);
  });
});
