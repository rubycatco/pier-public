/**
 * Archiving an agent while it, or someone else, gives it a Task (T-239), on real PostgreSQL: two transactions at
 * once, each order of the two. Either the Task is given and the archive is refused naming it, or the archive is
 * done and the giving is refused; never both, and neither waits for the other for good (a deadlock would fail
 * one of them with `deadlock detected`).
 */

import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { actors, runs, tasks } from "../db/schema.ts";
import { createActor, createRealPgDatabase, insertTask, joinConversation, seedWorkspace, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { InvalidRequestError, RunFencedError, TaskConflictError } from "../errors.ts";
import { createTask } from "../tasks/createTask.ts";
import { updateTask } from "../tasks/updateTask.ts";
import { archiveAgent } from "./agentArchive.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let workspace: Workspace;
let magpie: TestActor;
let magpiesRun: string;
let task: { readonly id: string; readonly number: number };

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});
beforeEach(async () => {
  magpie = await database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
    await joinConversation(tx, workspace.channelId, agent.id);
    return agent;
  });
  const [run] = await database.db
    .insert(runs)
    .values({ agentId: magpie.id, runnerId: workspace.runnerId, targetConversationId: workspace.channelId, status: "running" })
    .returning({ id: runs.id });
  magpiesRun = run?.id ?? "";
  task = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { status: "todo", homeId: workspace.channelId }));
});

const owner = (): Actor => ({ id: workspace.ownerId, handle: workspace.owner.handle, kind: "human", role: "owner" });
const magpieInItsRun = (): Actor => ({ id: magpie.id, handle: magpie.handle, kind: "agent", role: "member", run: { id: magpiesRun, runnerId: workspace.runnerId } });

/** Resolves once another transaction waits for a lock that one held open here has. */
async function untilSomeoneWaits(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()",
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Nobody started waiting for a lock within 5 seconds");
}

/**
 * Runs `first` in a transaction that stays open once it is done, starts `second` in another, waits until `second`
 * waits for `first`, and then lets `first` commit. What each came to: its value, or the error it ended with.
 */
async function oneThenTheOther<A, B>(
  first: (tx: Parameters<Parameters<Database["db"]["transaction"]>[0]>[0]) => Promise<A>,
  second: (tx: Parameters<Parameters<Database["db"]["transaction"]>[0]>[0]) => Promise<B>,
): Promise<[A | unknown, B | unknown]> {
  const done = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const firstTx = database.db
    .transaction(async (tx) => {
      const value = await first(tx);
      done.resolve();
      await commit.promise;
      return value;
    })
    .catch((error: unknown) => {
      done.resolve();
      return error;
    });
  await done.promise;
  const secondTx = database.db.transaction(second).catch((error: unknown) => error);
  await untilSomeoneWaits();
  commit.resolve();
  return Promise.all([firstTx, secondTx]);
}

const archivedAt = async (): Promise<Date | null> =>
  (await database.db.select({ archivedAt: actors.archivedAt }).from(actors).where(eq(actors.id, magpie.id)))[0]?.archivedAt ?? null;
const assignee = async (): Promise<string | null> =>
  (await database.db.select({ assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, task.id)))[0]?.assigneeId ?? null;

describe("archiving an agent while a Task is given to it", () => {
  it("its Run claims the Task first: the archive waits for it, then is refused and names the Task", async () => {
    const [claimed, archived] = await oneThenTheOther(
      (tx) => updateTask(tx, magpieInItsRun(), `T-${task.number}`, { status: "in_progress" }),
      (tx) => archiveAgent(tx, owner(), magpie.handle),
    );

    expect(claimed).toMatchObject({ task: { assignee: magpie.handle, status: "in_progress" } });
    expect(archived).toBeInstanceOf(TaskConflictError);
    expect((archived as Error).message).toContain(`it has T-${task.number} (in progress)`);
    expect(await archivedAt()).toBeNull();
  });

  it("the archive comes first: its Run's claim waits for it, then finds the Run ended", async () => {
    const [archived, claimed] = await oneThenTheOther(
      (tx) => archiveAgent(tx, owner(), magpie.handle),
      (tx) => updateTask(tx, magpieInItsRun(), `T-${task.number}`, { status: "in_progress" }),
    );

    expect(archived).toMatchObject({ response: { ended_runs: 1 } });
    expect(claimed).toBeInstanceOf(RunFencedError);
    expect(await archivedAt()).not.toBeNull();
    expect(await assignee()).toBeNull();
  });

  it("an owner gives it the Task first: the archive waits for the agent's row, then is refused", async () => {
    const [given, archived] = await oneThenTheOther(
      (tx) => updateTask(tx, owner(), `T-${task.number}`, { assignee: magpie.handle }),
      (tx) => archiveAgent(tx, owner(), magpie.handle),
    );

    expect(given).toMatchObject({ task: { assignee: magpie.handle } });
    expect(archived).toBeInstanceOf(TaskConflictError);
    expect(await archivedAt()).toBeNull();
  });

  it("the archive comes first: an owner giving it the Task waits for the agent's row, then is refused", async () => {
    const [archived, given] = await oneThenTheOther(
      (tx) => archiveAgent(tx, owner(), magpie.handle),
      (tx) => updateTask(tx, owner(), `T-${task.number}`, { assignee: magpie.handle }),
    );

    expect(archived).toMatchObject({ response: { ended_runs: 1 } });
    expect(given).toBeInstanceOf(InvalidRequestError);
    expect((given as Error).message).toContain(`@${magpie.handle} is archived`);
    expect(await assignee()).toBeNull();
  });

  it("the archive comes first: another agent's Run making a Task for it waits, then is refused", async () => {
    const [run] = await database.db
      .insert(runs)
      .values({ agentId: workspace.agentId, runnerId: workspace.runnerId, targetConversationId: workspace.channelId, status: "running" })
      .returning({ id: runs.id });
    const creator: Actor = { id: workspace.agentId, handle: workspace.agent.handle, kind: "agent", role: "member", run: { id: run?.id ?? "", runnerId: workspace.runnerId } };

    const [archived, created] = await oneThenTheOther(
      (tx) => archiveAgent(tx, owner(), magpie.handle),
      (tx) => createTask(tx, creator, { title: "For magpie", assignee: magpie.handle, home: `#${workspace.channelName}` }),
    );

    expect(archived).toMatchObject({ response: { ended_runs: 1 } });
    expect(created).toBeInstanceOf(InvalidRequestError);
    await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, run?.id ?? ""));
  });
});
