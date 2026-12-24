// A Task's quiet time and the review panel running on it come with the Task in `findTasks`' one list query (T-1461):
// the same as the two queries they replaced read, for the rows a list returns, in no more statements than that. What a
// Task depends on, and who may see it, come in one statement (T-1748).
import { and, desc, eq, inArray } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { Database, DbPool } from "../db/client.ts";
import { panelRuns, panels, runs, taskDecisions, taskDependencies, tasks, taskWorkspaces } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createRealPgDatabase,
  insertTask,
  seedWorkspace,
  type RealPgDatabase,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import type { WaitingWake } from "../runs/waitingWakes.ts";
import { operations } from "../slowOperations.ts";
import { quietSinceOf } from "./quietSince.ts";
import { findTasks } from "./taskView.ts";

let postgres: RealPgDatabase;
beforeAll(async () => { postgres = await createRealPgDatabase(); });
afterAll(async () => { await postgres.drop(); });

const at = (minute: number): Date => new Date(Date.UTC(2026, 11, 21, 9, minute));

interface World {
  readonly workspace: Workspace;
  readonly other: { readonly id: string };
  readonly ids: Record<"quiet" | "working" | "handedOver" | "closed" | "fresh" | "hidden" | "fromPrivate", string>;
  readonly numbers: Record<"working" | "hidden" | "fromPrivate", number>;
  readonly workrooms: Record<"quiet", string>;
  readonly panelId: string;
}

/** Tasks that show each case: quiet, at work, handed to another agent, closed, never started, unseen, from a message unseen. */
async function seedWorld(database: Database): Promise<World> {
  const { db } = database;
  const workspace = await db.transaction(seedWorkspace);
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const hideout = await db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
  const said = await api.send(workspace.owner, `#${hideout.name}`, "Only the owner sees where this came from.");
  expect(said.status).toBe(201);
  const secret = said.body.message;

  return db.transaction(async (tx) => {
    const other = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" });
    const home = { homeId: workspace.channelId };
    const quiet = await insertTask(tx, workspace.ownerId, { ...home, status: "in_progress", assigneeId: workspace.agentId });
    const working = await insertTask(tx, workspace.ownerId, { ...home, status: "in_progress", assigneeId: workspace.agentId });
    const handedOver = await insertTask(tx, workspace.ownerId, { ...home, status: "in_progress", assigneeId: other.id });
    const closed = await insertTask(tx, workspace.ownerId, { ...home, status: "done", assigneeId: workspace.agentId });
    const fresh = await insertTask(tx, workspace.ownerId, home);
    const hidden = await insertTask(tx, workspace.ownerId, { homeId: hideout.id, status: "in_progress", assigneeId: workspace.ownerId });
    const fromPrivate = await insertTask(tx, workspace.ownerId, { ...home, originMessageId: secret.id });

    const run = (task: { readonly id: string; readonly workroomId: string }, values: Partial<typeof runs.$inferInsert>) =>
      tx.insert(runs).values({
        agentId: workspace.agentId,
        taskId: task.id,
        targetConversationId: task.workroomId,
        runnerId: workspace.runnerId,
        // Ended half a minute after its last turn; a Task has at most one live (`idle` included) Run.
        status: "stopped",
        endedAt: values.lastTurnEndedAt ? new Date(values.lastTurnEndedAt.getTime() + 30_000) : null,
        ...values,
      });
    // The agent's latest Run on it is what counts, not an earlier one, nor a later one of another agent.
    await run(quiet, { startedAt: at(0), lastTurnEndedAt: at(1) });
    await run(quiet, { status: "idle", startedAt: at(2), lastTurnEndedAt: at(3) });
    await run(quiet, { agentId: other.id, startedAt: at(5), lastTurnEndedAt: at(6) });
    await run(working, { startedAt: at(0), lastTurnEndedAt: at(1) });
    await run(working, { status: "running", startedAt: at(2) });
    await run(handedOver, { startedAt: at(0), lastTurnEndedAt: at(1) });
    await run(closed, { startedAt: at(0), lastTurnEndedAt: at(1) });

    // What makes every other query of the list run: a Home, a dependency, a worktree, a decision, an open Task.
    await tx.insert(taskDependencies).values({ taskId: working.id, dependsOnTaskId: quiet.id });
    await tx.insert(taskWorkspaces).values({
      taskId: working.id, runnerId: workspace.runnerId, repoPath: "/repo", path: "/repo-wt", branch: "pier/T-1", madeBy: workspace.agentId,
    });
    await tx.insert(taskDecisions).values({ taskId: working.id, decision: "approved", decidedBy: workspace.ownerId });

    const panel = (task: { readonly id: string; readonly workroomId: string }, running: boolean) =>
      tx.insert(panels).values({
        kind: "review",
        status: running ? "running" : "completed",
        conversationId: task.workroomId,
        taskId: task.id,
        requestedBy: workspace.ownerId,
        subjectKind: "code",
        subject: { kind: "code" } as never,
        createdAt: at(7),
        deadlineAt: at(37),
        settledAt: running ? null : at(8),
      }).returning({ id: panels.id });
    const [live] = await panel(working, true);
    const [settled] = await panel(closed, false);
    for (const [panelId, running] of [[live!.id, true], [settled!.id, false]] as const) {
      await tx.insert(panelRuns).values({
        panelId, runnerId: workspace.runnerId, ordinal: 0, runtime: "codex", status: running ? "running" : "completed", startedAt: at(7),
      });
    }

    return {
      workspace,
      other,
      ids: {
        quiet: quiet.id, working: working.id, handedOver: handedOver.id, closed: closed.id, fresh: fresh.id, hidden: hidden.id,
        fromPrivate: fromPrivate.id,
      },
      numbers: { working: working.number, hidden: hidden.number, fromPrivate: fromPrivate.number },
      workrooms: { quiet: quiet.workroomId },
      panelId: live!.id,
    };
  });
}

/** The two queries `findTasks` ran before T-1461, kept here to compare against. */
async function quietSinceBefore(db: DbPool, ids: readonly string[]): Promise<Map<string, Date>> {
  const last = await db
    .selectDistinctOn([runs.taskId], { taskId: runs.taskId, quietSince: quietSinceOf(runs).mapWith(runs.endedAt) })
    .from(runs)
    .innerJoin(tasks, and(eq(tasks.id, runs.taskId), eq(tasks.assigneeId, runs.agentId)))
    .where(inArray(runs.taskId, [...ids]))
    .orderBy(runs.taskId, desc(runs.startedAt));
  return new Map(last.flatMap(({ taskId, quietSince }) => (taskId === null || quietSince === null ? [] : [[taskId, quietSince]])));
}

async function activePanelsBefore(db: DbPool, ids: readonly string[]) {
  const rows = await db
    .select({ taskId: panels.taskId, id: panels.id, trigger: panels.trigger, runtime: panelRuns.runtime, startedAt: panels.createdAt })
    .from(panels)
    .innerJoin(panelRuns, and(eq(panelRuns.panelId, panels.id), eq(panelRuns.ordinal, 0)))
    .where(and(inArray(panels.taskId, [...ids]), eq(panels.status, "running")));
  return new Map(rows.map((row) => [row.taskId, { id: row.id, trigger: row.trigger, runtime: row.runtime, started_at: row.startedAt.toISOString() }]));
}

it("reads each Task's quiet time and running panel as the two queries it replaced did, null where there is none", async () => {
  const database = postgres.connect();
  const world = await seedWorld(database);
  const { db } = database;

  for (const reader of [world.workspace.ownerId, world.workspace.agentId]) {
    const listed = await findTasks(db, reader, undefined, 50);
    const ids = listed.map((task) => task.id);
    const open = listed.filter((task) => task.status !== "done" && task.status !== "canceled").map((task) => task.id);
    const quiet = await quietSinceBefore(db, open);
    const active = await activePanelsBefore(db, ids);
    for (const task of listed) {
      expect(task.quiet_since, task.ref).toBe(quiet.get(task.id)?.toISOString() ?? null);
      expect(task.active_panel, task.ref).toEqual(active.get(task.id) ?? null);
    }
  }

  const byId = new Map((await findTasks(db, world.workspace.ownerId, undefined, 50)).map((task) => [task.id, task]));
  const { ids } = world;
  expect(byId.get(ids.quiet)?.quiet_since).toBe(at(3).toISOString());
  for (const none of [ids.working, ids.handedOver, ids.closed, ids.fresh]) expect(byId.get(none)?.quiet_since).toBeNull();
  expect(byId.get(ids.working)?.active_panel).toEqual({ id: world.panelId, trigger: "manual", runtime: "codex", started_at: at(7).toISOString() });
  for (const none of [ids.quiet, ids.closed, ids.fresh]) expect(byId.get(none)?.active_panel).toBeNull();
  // The owner sees all and where each came from; the agent neither the private Home's Task nor the private message.
  expect(byId.get(ids.hidden)).toBeDefined();
  expect(byId.get(ids.fromPrivate)?.origin_message_id).not.toBeNull();
  const seenByAgent = new Map((await findTasks(db, world.workspace.agentId, undefined, 50)).map((task) => [task.id, task]));
  expect(seenByAgent.has(ids.hidden)).toBe(false);
  expect(seenByAgent.get(ids.fromPrivate)?.origin_message_id).toBeNull();
});

it("lists each Task once, newest first, page by page, even were a running panel to have two first runs", async () => {
  const database = postgres.connect();
  const world = await seedWorld(database);
  const { db } = database;
  const api = apiClient(createApp({ db, isDraining: () => false }));
  // Not something Pier writes (a review panel has one run), but `panel_runs (panel_id, ordinal)` is not unique.
  await db.insert(panelRuns).values({
    panelId: world.panelId, runnerId: world.workspace.runnerId, ordinal: 0, runtime: "claude", status: "running", startedAt: at(9),
  });

  for (const reader of [world.workspace.owner, world.workspace.agent]) {
    const all = await api.tasks(reader, "?status=all&limit=50");
    expect(all.status).toBe(200);
    const refs = all.body.tasks.map((task) => task.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect(refs).toEqual(refs.toSorted((a, b) => Number(b.slice(2)) - Number(a.slice(2))));
    expect(all.body.truncated).toBe(false);

    const paged: string[] = [];
    let before = "";
    for (;;) {
      const page = await api.tasks(reader, `?status=all&limit=2${before}`);
      expect(page.status).toBe(200);
      paged.push(...page.body.tasks.map((task) => task.ref));
      expect(page.body.truncated).toBe(paged.length < refs.length);
      if (!page.body.truncated) break;
      before = `&before=${page.body.tasks.at(-1)!.ref}`;
    }
    expect(paged).toEqual(refs);
    expect(refs.includes(`T-${world.numbers.hidden}`)).toBe(reader === world.workspace.owner);
  }
  const working = await api.task(world.workspace.owner, `T-${world.numbers.working}`);
  expect(working.body.task.active_panel).toMatchObject({ id: world.panelId, runtime: "codex" });
});

it("takes at most eight statements for a list when every part of a Task has something to show", async () => {
  const database = postgres.connect();
  const world = await seedWorld(database);
  const { db } = database;
  const pool = (db as unknown as { readonly $client: pg.Pool }).$client;
  const wake: WaitingWake = {
    agentId: world.workspace.agentId, conversationId: world.workrooms.quiet, taskId: world.ids.quiet, since: at(10), cause: { reason: "no_runner" },
  };
  const counted = async <T>(work: () => Promise<T>) => {
    const op = { start: performance.now(), queries: 0, queryMs: 0, active: true };
    const checkouts = vi.spyOn(pool, "connect");
    try {
      const result = await operations.run(op, work);
      return { result, statements: op.queries, checkouts: checkouts.mock.calls.length };
    } finally {
      checkouts.mockRestore();
    }
  };

  const { result, statements, checkouts } = await counted(() =>
    findTasks(db, world.workspace.ownerId, undefined, 50, { waitingWakes: { list: () => [wake] } }));
  // Every query ran: Homes, dependencies and who may see them, worktrees, pull requests, decisions, Runs, queued wakes.
  expect(result.find((task) => task.id === world.ids.quiet)?.queued_wake).toMatchObject({ reason: "no_runner" });
  expect(result.find((task) => task.id === world.ids.working)).toMatchObject({
    depends_on: [expect.objectContaining({ status: "in_progress" })],
    workspaces: [expect.objectContaining({ branch: "pier/T-1" })],
    decisions: [expect.objectContaining({ decision: "approved" })],
    active_run: expect.objectContaining({ status: "running" }),
  });
  expect(statements).toBe(8);
  expect(checkouts).toBe(8);

  // Through the API: the token's one statement, then the list.
  const api = apiClient(createApp({ db, isDraining: () => false, waitingWakes: { list: () => [wake] } }));
  const listed = await counted(() => api.tasks(world.workspace.owner));
  expect(listed.result.status).toBe(200);
  expect(listed.result.body.tasks.find((task) => task.id === world.ids.quiet)?.queued_wake).toMatchObject({ reason: "no_runner" });
  expect(listed.statements).toBe(9);
  expect(listed.checkouts).toBe(9);
});
