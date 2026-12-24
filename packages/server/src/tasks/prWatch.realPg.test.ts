import { randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import type { PrStatusDto, TaskDto } from "@pier/shared/protocol";

import { connectDatabase, type Database } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { messages, runners, tasks, taskWorkspaces } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, startRun, untilABackendWaitsForLock, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createPanels } from "../panels/service.ts";
import { recordPrResults, watchOnce } from "./prWatch.ts";
import type { TaskPrs } from "./taskPrs.ts";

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
  database = server.connect({ maxConnections: 8 });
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

const record = (task: TaskDto, reading: PrStatusDto = pr, askedAt = new Date()) => recordPrResults(database.db, { taskId: task.id, prs: [reading], askedAt, wakeDepthLimit: 4 });
const failed: PrStatusDto = { ...pr, checks: { signature: "fail-0123456789abcdef", total: 3, failed: ["check (failure)"] } };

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

  it("says checks that pass again after failing once, however many readings of it are written at once (D-74 A1)", async () => {
    const task = await taskInProgress();
    const at = Date.now();
    await record(task, pr, new Date(at - 3_000));
    await record(task, failed, new Date(at - 2_000));
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = database.db.transaction(async (tx) => {
      await lockConversationsInOrder(tx, [task.workroom_conversation_id]);
      holding.resolve();
      await release.promise;
    });
    await holding.promise;
    // Two readings asked for one after the other, and a third at the same moment as the second.
    const all = Promise.all([record(task, pr, new Date(at - 1_000)), record(task, pr, new Date(at)), record(task, pr, new Date(at))]);
    try {
      await untilABackendWaitsForLock(observer, "advisory");
    } finally {
      release.resolve();
      await holder;
    }
    const written = await all;
    expect(written.filter((each) => each !== undefined)).toHaveLength(1);
    expect(await keys(task)).toEqual(["watching", `checks:${HEAD}:pass`, `checks:${HEAD}:${failed.checks!.signature}`, expect.stringMatching(new RegExp(`^checks:${HEAD}:pass:`))]);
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

async function countWaitingBackends(client: pg.Client, waitEvent: string): Promise<number> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event = $1`,
    [waitEvent],
  );
  return Number(result.rows[0]?.count ?? 0);
}

const countNonTxSql = (list: readonly string[]) => list.filter((q) => !/^\s*(?:begin|commit|rollback)\b/i.test(q)).length;

/** Hooks every client checked out from a dedicated pool to record every SQL string executed while `active` is true. */
function attachQueryRecorder(db: Database["db"]): { readonly sqls: string[]; start: () => void; stop: () => void } {
  const pool = (db as unknown as { $client: pg.Pool }).$client;
  const sqls: string[] = [];
  let active = false;
  pool.on("connect", (client) => {
    const orig = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      if (active) {
        const first = args[0];
        if (typeof first === "string") sqls.push(first);
        else if (typeof first === "object" && first !== null && "text" in first) sqls.push(String((first as { text: unknown }).text));
      }
      return orig(...args);
    };
  });
  return {
    sqls,
    start() {
      sqls.length = 0;
      active = true;
    },
    stop() {
      active = false;
    },
  };
}

describe("watchOnce lock-free pre-check and multi-daemon races on real PostgreSQL (T-1741)", () => {
  it("re-checks dirtyTasks before skipping so a later open does not miss a reopen after an earlier close starts writing", async () => {
    const shared = await taskInProgress();
    const otherA = await taskInProgress();
    const otherB = await taskInProgress();
    const [runnerA] = await database.db.insert(runners).values({ name: `r-a-${randomUUID().slice(0, 6)}`, kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId }).returning();
    const [runnerB] = await database.db.insert(runners).values({ name: `r-b-${randomUUID().slice(0, 6)}`, kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId }).returning();
    const addWs = (taskId: string, runnerId: string, branch: string) =>
      database.db.insert(taskWorkspaces).values({ taskId, runnerId, repoPath: "/repo", path: `/wt/${branch}`, branch, madeBy: workspace.agentId });
    // Put each runner's solo task before the shared task; whichever runner is asked second uses its solo task to
    // pause after its lock-free read while the earlier-sampled runner begins writing the close.
    await addWs(otherA!.id, runnerA!.id, `pier/${otherA.ref}`);
    await addWs(shared.id, runnerA!.id, `pier/${shared.ref}`);
    await addWs(otherB!.id, runnerB!.id, `pier/${otherB.ref}`);
    await addWs(shared.id, runnerB!.id, `pier/${shared.ref}`);

    const t0 = new Date("2026-12-23T10:00:00.000Z");
    const t1 = new Date("2026-12-23T10:01:00.000Z");
    const t2 = new Date("2026-12-23T10:02:00.000Z");
    await record(shared, { ...pr, checks: undefined }, t0);

    const sharedHolding = Promise.withResolvers<void>();
    const releaseShared = Promise.withResolvers<void>();
    const sharedHolder = database.db.transaction(async (tx) => {
      await lockConversationsInOrder(tx, [shared.workroom_conversation_id]);
      sharedHolding.resolve();
      await releaseShared.promise;
    });
    await sharedHolding.promise;

    const allowFirstAnswer = Promise.withResolvers<void>();
    const otherHolding = Promise.withResolvers<void>();
    const releaseOther = Promise.withResolvers<void>();
    let otherHolder: Promise<void> | undefined;
    let askCount = 0;
    const timestamps = [t1, t2];
    const secondRunnerRead = Promise.withResolvers<string>();

    const taskPrs: TaskPrs = {
      ask: () => Promise.reject(new Error("not asked here")),
      canAsk: () => true,
      canWatch: (runnerId) => runnerId === runnerA!.id || runnerId === runnerB!.id,
      watch: async (_runnerId, request) => {
        const order = askCount++;
        const solo = request.tasks.find((each) => each.task_ref === otherA.ref || each.task_ref === otherB.ref)!;
        if (order === 1) {
          // Second-asked daemon (t2, open): hold its solo task's lock so it reads stale `[watching @ t0]` for `shared`,
          // computes pending = [] for `shared`, and pauses on `say(solo)` before reaching `shared`.
          const soloTask = solo.task_ref === otherA.ref ? otherA : otherB;
          otherHolder = database.db.transaction(async (tx) => {
            await lockConversationsInOrder(tx, [soloTask.workroom_conversation_id]);
            otherHolding.resolve();
            await releaseOther.promise;
          });
          await otherHolding.promise;
          secondRunnerRead.resolve(soloTask.workroom_conversation_id);
          return {
            type: "task:pr_watch",
            request_id: "w-2",
            tasks: [
              { task_ref: solo.task_ref, prs: [{ ...pr, number: 999, url: "https://github.com/rubycatco/pier/pull/999", checks: undefined }] },
              { task_ref: shared.ref, prs: [{ ...pr, state: "open", checks: undefined }] },
            ],
          };
        }
        // First-asked daemon (t1, closed): wait until the second daemon has already read the stale open snapshot and
        // blocked on its solo task, then return `closed` and start writing under `shared`'s lock.
        await allowFirstAnswer.promise;
        return {
          type: "task:pr_watch",
          request_id: "w-1",
          tasks: [
            { task_ref: solo.task_ref, prs: [] },
            { task_ref: shared.ref, prs: [{ ...pr, state: "closed", checks: undefined }] },
          ],
        };
      },
      ready: () => {},
      answered: () => {},
      disconnected: () => {},
    };

    const round = watchOnce({
      db: database.db,
      taskPrs,
      wakeDepthLimit: 4,
      now: () => timestamps.shift() ?? t2,
      onWritten: () => {},
    });

    try {
      await secondRunnerRead.promise;
      // Wait until daemon 2 has finished its stale lock-free snapshot and is blocked writing its solo task.
      await expect.poll(() => countWaitingBackends(observer, "advisory")).toBe(1);
      // Now let daemon 1 (t1, closed) answer; it reads `[watching @ t0]`, marks `shared` dirty, and blocks on `shared`'s lock.
      allowFirstAnswer.resolve();
      await expect.poll(() => countWaitingBackends(observer, "advisory")).toBe(2);
      // Release daemon 2's solo task: daemon 2 advances to `shared`, re-checks `dirtyTasks`, enters `recordPrResults`,
      // and queues behind daemon 1 on `shared`'s lock (still 2 advisory waiters, now both on `shared`!).
      releaseOther.resolve();
      await otherHolder;
      await expect.poll(() => countWaitingBackends(observer, "advisory")).toBe(2);
    } finally {
      releaseOther.resolve();
      releaseShared.resolve();
      await otherHolder;
      await sharedHolder;
    }

    await round;
    expect(await keys(shared)).toEqual(["watching", `closed:${HEAD}`, `watching:${t2.toISOString()}`]);
  });

  it("reduces full steady-state round queries (including real reviewOpenPrs) by >=80% with zero write transactions or locks", async () => {
    const benchDb = connectDatabase(server.url, { maxConnections: 4 });
    const recorder = attachQueryRecorder(benchDb.db);
    const panelsService = createPanels({
      db: benchDb.db,
      send: () => false,
      isRunnerOnline: () => true,
      acceptsWork: () => true,
      wakeDepthLimit: 4,
      sweepEveryMs: 60_000,
    });
    try {
      const [r1] = await benchDb.db.insert(runners).values({ name: `bench-1-${randomUUID().slice(0, 6)}`, kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId }).returning();
      const [r2] = await benchDb.db.insert(runners).values({ name: `bench-2-${randomUUID().slice(0, 6)}`, kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId }).returning();
      const seeded = (await benchDb.db.execute(sql`
        WITH rooms AS (
          INSERT INTO "conversations" ("kind")
          SELECT 'task' FROM generate_series(1, 25) RETURNING "id"
        ), numbered AS (
          SELECT "id", row_number() OVER () AS rn FROM rooms
        ), made AS (
          INSERT INTO "tasks" ("title", "workroom_conversation_id", "created_by", "assignee_id", "status")
          SELECT 'Bench task ' || rn, "id", ${workspace.ownerId}::uuid, ${workspace.agentId}::uuid, 'in_progress'
          FROM numbered
          RETURNING "id", "task_number", "workroom_conversation_id"
        ), ws AS (
          INSERT INTO "task_workspaces" ("task_id", "runner_id", "repo_path", "path", "branch", "made_by")
          SELECT "id", CASE WHEN "task_number" % 2 = 0 THEN ${r1!.id}::uuid ELSE ${r2!.id}::uuid END,
            '/repo', '/wt/b-' || "task_number", 'pier/b-' || "task_number", ${workspace.agentId}::uuid
          FROM made
        )
        SELECT "id", "task_number" FROM made ORDER BY "task_number"
      `)) as { rows: { id: string; task_number: number }[] };
      const watchedTasks = seeded.rows.map((row, i) => ({
        taskId: row.id,
        ref: `T-${row.task_number}`,
        reading: { ...pr, number: 700 + i, url: `https://github.com/rubycatco/pier/pull/${700 + i}` } as PrStatusDto,
      }));
      await Promise.all(
        watchedTasks.map(({ taskId, reading }) =>
          recordPrResults(benchDb.db, { taskId, prs: [reading], askedAt: new Date("2026-12-23T11:00:00Z"), wakeDepthLimit: 4 }),
        ),
      );
      const byRef = new Map(watchedTasks.map(({ ref, reading }) => [ref, reading]));
      const taskPrs: TaskPrs = {
        ask: () => Promise.reject(new Error("not asked here")),
        canAsk: () => true,
        canWatch: (runnerId) => runnerId === r1!.id || runnerId === r2!.id,
        watch: async (_runnerId, request) => ({
          type: "task:pr_watch",
          request_id: "w-bench",
          tasks: request.tasks.map((each) => {
            const matched = byRef.get(each.task_ref);
            return { task_ref: each.task_ref, prs: matched === undefined ? [] : [matched] };
          }),
        }),
        ready: () => {},
        answered: () => {},
        disconnected: () => {},
      };

      // Baseline: the pre-P1 pattern (calling `recordPrResults` + `reviewOpenPrs` for every unchanged Task).
      recorder.start();
      for (const { taskId, reading } of watchedTasks) {
        await recordPrResults(benchDb.db, { taskId, prs: [reading], askedAt: new Date("2026-12-23T11:02:00Z"), wakeDepthLimit: 4 });
        await panelsService.reviewOpenPrs(taskId, [reading]);
      }
      recorder.stop();
      const baselineSqls = [...recorder.sqls];

      // After P1: full steady-state `watchOnce` round with real `panelsService.reviewOpenPrs`.
      let openPrCalls = 0;
      recorder.start();
      await watchOnce({
        db: benchDb.db,
        taskPrs,
        wakeDepthLimit: 4,
        now: () => new Date("2026-12-23T11:04:00Z"),
        onWritten: () => {},
        onOpenPrs: async (taskId, prs) => {
          openPrCalls += 1;
          await panelsService.reviewOpenPrs(taskId, prs);
        },
      });
      recorder.stop();
      const afterSqls = [...recorder.sqls];

      expect(openPrCalls).toBe(watchedTasks.length);
      expect(afterSqls.filter((q) => /^\s*begin\b/i.test(q))).toEqual([]);
      expect(afterSqls.filter((q) => q.includes("pg_advisory_xact_lock"))).toEqual([]);
      const reduction = 1 - countNonTxSql(afterSqls) / countNonTxSql(baselineSqls);
      expect(reduction).toBeGreaterThanOrEqual(0.8);
    } finally {
      panelsService.close();
      await benchDb.close();
    }
  });
});
