import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import { parseWith, serverFrameSchema } from "@pier/shared/core";
import type { PrStatusDto, TaskDto, TaskPrWatchFrame, TaskPrWatchRequestFrame } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { messages, runners, runs, taskWorkspaces } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { findNeeds } from "../runs/wake.ts";
import { recordPrResults, resultsOf, startPrWatch, watchOnce } from "./prWatch.ts";
import type { TaskPrs } from "./taskPrs.ts";

const HEAD = "6f5f4fcda4db89448210efc1062507ffba82c277";
const NEXT = "9e4db6079d0a1b2c3d4e5f60718293a4b5c6d7e8";
const MERGE = "86f61be02baaed08f7f6e321a4c2fcee5e31df98";

const pr = (overrides: Partial<PrStatusDto> = {}): PrStatusDto => ({
  repo: "rubycatco/pier",
  number: 210,
  url: "https://github.com/rubycatco/pier/pull/210",
  state: "open",
  head: HEAD,
  ...overrides,
});
const passed = { signature: "pass", total: 3, failed: [] };
const failed = { signature: "fail-0123456789abcdef", total: 3, failed: ["check (failure)"] };

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
let clock = Date.parse("2026-12-10T15:00:00Z");
/** A later time each call: when a reading was asked for. */
const asked = (): Date => new Date((clock += 60_000));

/** What the server said of pull requests in the Task's workroom, oldest first, with what it wakes. */
async function said(task: TaskDto) {
  const rows = await database.db
    .select({ content: messages.content, metadata: messages.metadata, wakeDepth: messages.wakeDepth, sender: messages.senderId })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`(${messages.metadata} -> 'pr_result') IS NOT NULL`))
    .orderBy(asc(messages.convSeq));
  return rows.map((row) => ({
    key: (row.metadata.pr_result as { key: string }).key,
    content: row.content,
    wakes: [row.metadata.wakes_assignee === true ? "assignee" : undefined, row.metadata.self_wake === true ? "now" : undefined].filter(Boolean),
    depth: row.wakeDepth,
    byServer: row.metadata.by_server === true,
    sender: row.sender,
  }));
}

let workspace: Workspace;
beforeEach(async () => {
  workspace = await inTx(seedWorkspace);
});

/** A Task the agent works on in a worktree, with a Run of its own that is `depth` hops from a person; everything there read. */
async function taskInWorktree(depth = 0) {
  const task = (await api.createTask(workspace.owner, { title: "Watch the pull request", assignee: workspace.agent.handle })).body.task;
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id, wakeDepth: depth }));
  const worktree = { repo_path: "/Users/alice/space/pier", path: `/Users/alice/.pier/worktrees/${task.ref}/pier`, branch: `pier/${task.ref}` };
  expect((await api.recordWorkspace(run.asRun, task.ref, worktree)).status).toBe(200);
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  await api.read(workspace.agent, task.ref);
  return { task, run, worktree };
}

const record = (task: TaskDto, prs: PrStatusDto[], at = asked()) => recordPrResults(database.db, { taskId: task.id, prs, askedAt: at, wakeDepthLimit: 4 });
const needsIn = async (task: TaskDto) =>
  (await findNeeds(database.db, 4)).filter((need) => need.agentId === workspace.agentId && need.conversationId === task.workroom_conversation_id);

describe("what becomes of a Task's pull request", () => {
  it("is said once each, wakes whoever has the Task, and is one hop further than the Task's last Run", async () => {
    const { task } = await taskInWorktree(2);
    // Open, with nothing finished yet: only that it is watched, which wakes nobody.
    expect(await record(task, [pr()])).toEqual({ workroomId: task.workroom_conversation_id, wakes: false });
    expect(await needsIn(task)).toEqual([]);

    const now = pr({ checks: passed, reviews: [{ kind: "code", status: "completed", findings: false }] });
    expect(await record(task, [now])).toEqual({ workroomId: task.workroom_conversation_id, wakes: true });
    // The same again, from the next round or another daemon: nothing new.
    expect(await record(task, [now])).toBeUndefined();

    expect(await said(task)).toEqual([
      {
        key: "watching",
        content: `watches rubycatco/pier#210 (https://github.com/rubycatco/pier/pull/210) for ${task.ref}: when its checks finish, Codex reviews it, or it is merged or closed, it is said here and whoever has the Task is woken. No pier wake is needed for these.`,
        wakes: [],
        depth: 3,
        byServer: true,
        sender: workspace.agentId,
      },
      { key: `checks:${HEAD}:pass`, content: "sees the checks on rubycatco/pier#210 pass at 6f5f4fc (3 checks).", wakes: ["assignee"], depth: 3, byServer: true, sender: workspace.agentId },
      {
        key: `review:code:${HEAD}:completed`,
        content: "sees Codex's code review of rubycatco/pier#210 at 6f5f4fc: it found nothing.",
        wakes: ["assignee"],
        depth: 3,
        byServer: true,
        sender: workspace.agentId,
      },
    ]);
    expect(await needsIn(task)).toHaveLength(1);
    const delivery = await composeDelivery(database.db, { id: workspace.agentId, handle: workspace.agent.handle }, task.workroom_conversation_id, {
      wakeDepthLimit: 4,
      firstOfRun: false,
    });
    expect(delivery?.text).toMatch(/Pier server \(event\) .*\n.*sees the checks on rubycatco\/pier#210 pass at 6f5f4fc \(3 checks\)\./);
    expect(delivery?.text).toContain("Woken by: your Task. Hops since a person's message: 3 of 4");
  });

  it("says a failure and the pass after it, a new head's results, and nothing late of an old head", async () => {
    const { task } = await taskInWorktree();
    const early = asked();
    await record(task, [pr({ checks: failed })]);
    await record(task, [pr({ checks: passed })]);
    // A push: the next reading sees the new head. One asked before it, answering late, is old news.
    await record(task, [pr({ head: NEXT, checks: passed })]);
    await record(task, [pr({ checks: { ...failed, signature: "fail-fedcba9876543210" }, reviews: [{ kind: "security", status: "completed", findings: null }] })], early);
    await record(task, [pr({ head: NEXT, checks: passed, reviews: [{ kind: "security", status: "failed", findings: null }] })]);
    expect((await said(task)).map((each) => [each.key, each.content])).toEqual([
      ["watching", expect.any(String)],
      [`checks:${HEAD}:${failed.signature}`, "sees the checks on rubycatco/pier#210 fail at 6f5f4fc: check (failure)."],
      [`checks:${HEAD}:pass`, "sees the checks on rubycatco/pier#210 pass at 6f5f4fc (3 checks)."],
      [`checks:${NEXT}:pass`, "sees the checks on rubycatco/pier#210 pass at 9e4db60 (3 checks)."],
      [`review:security:${NEXT}:failed`, "sees Codex's security review of rubycatco/pier#210 at 9e4db60: it ended as failed."],
    ]);
  });

  it("is said of each repository's pull request apart, and of one merged or closed the moment it is seen", async () => {
    const { task } = await taskInWorktree();
    await record(task, [
      pr({ state: "merged", merge_commit: MERGE }),
      pr({ repo: "alice/oar", url: "https://github.com/alice/oar/pull/210", state: "closed" }),
    ]);
    expect((await said(task)).map((each) => [each.key, each.content])).toEqual([
      [`closed:${HEAD}`, "sees alice/oar#210 closed without being merged, at 6f5f4fc."],
      [`merged:${MERGE}`, `sees rubycatco/pier#210 merged as 86f61be. If that was all of ${task.ref}'s work, close it: pier task done ${task.ref} "…"`],
    ]);
  });

  it("waits with a Task that waits for a person, except that a merge or close is said at once, and the question stays", async () => {
    const { task, run } = await taskInWorktree();
    const waiting = await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: workspace.owner.handle, waiting_note: "May I merge PR #210?" });
    expect(waiting.status).toBe(200);
    await api.read(workspace.agent, task.ref);

    await record(task, [pr({ checks: passed })]);
    expect((await said(task)).at(-1)?.wakes).toEqual(["assignee"]);
    expect(await needsIn(task)).toEqual([]);

    await record(task, [pr({ state: "merged", merge_commit: MERGE })]);
    expect((await said(task)).at(-1)).toMatchObject({ key: `merged:${MERGE}`, wakes: ["assignee", "now"] });
    expect(await needsIn(task)).toHaveLength(1);
    const delivery = await composeDelivery(database.db, { id: workspace.agentId, handle: workspace.agent.handle }, task.workroom_conversation_id, {
      wakeDepthLimit: 4,
      firstOfRun: false,
    });
    expect(delivery?.text).toContain("Woken by: your Task's pull request.");
    // What it waits for is as it was: the owner's approval.
    const now = (await api.task(workspace.owner, task.ref)).body.task;
    expect(now).toMatchObject({ status: "waiting", waiting_on: "approval", waiting_note: "May I merge PR #210?" });
  });

  it("wakes at once a Task that waits for something outside Pier, without ending the wait", async () => {
    const { task, run } = await taskInWorktree();
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "The vendor's answer" })).status).toBe(200);
    await api.read(workspace.agent, task.ref);
    await record(task, [pr({ checks: failed })]);
    expect((await said(task)).at(-1)?.wakes).toEqual(["assignee", "now"]);
    expect(await needsIn(task)).toHaveLength(1);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "waiting", waiting_on: "external" });
  });

  it("is only said at the limit of hops for changes to Tasks", async () => {
    const { task, run } = await taskInWorktree(15);
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external" })).status).toBe(200);
    await api.read(workspace.agent, task.ref);
    expect(await record(task, [pr({ checks: passed })])).toEqual({ workroomId: task.workroom_conversation_id, wakes: false });
    expect((await said(task)).at(-1)).toMatchObject({ key: `checks:${HEAD}:pass`, wakes: ["assignee"], depth: 16 });
    expect(await needsIn(task)).toEqual([]);
  });

  it("is not said of a Task that is closed, put back, or given to a person", async () => {
    const { task } = await taskInWorktree();
    expect((await api.updateTask(workspace.owner, task.ref, { status: "canceled" })).status).toBe(200);
    expect(await record(task, [pr({ checks: passed })])).toBeUndefined();

    const other = (await taskInWorktree()).task;
    expect((await api.updateTask(workspace.owner, other.ref, { status: "todo" })).status).toBe(200);
    expect((await api.updateTask(workspace.owner, other.ref, { status: "backlog" })).status).toBe(200);
    expect(await record(other, [pr({ checks: passed })])).toBeUndefined();
    expect((await api.updateTask(workspace.owner, other.ref, { status: "todo", assignee: workspace.owner.handle })).status).toBe(200);
    expect(await record(other, [pr({ checks: passed })])).toBeUndefined();
    expect([...(await said(task)), ...(await said(other))]).toEqual([]);
  });
});

type WatchRequest = Omit<TaskPrWatchRequestFrame, "type" | "request_id">;
const passingAnswer = (request: WatchRequest): TaskPrWatchFrame["tasks"] => request.tasks.map((each) => ({ task_ref: each.task_ref, prs: [pr({ checks: passed })] }));

describe("each round", () => {
  it("asks each daemon that can about the Tasks it holds worktrees for, and says each result once however many answer", async () => {
    const { task, worktree } = await taskInWorktree();
    // The same Task has a worktree on a second machine, and a third machine's daemon is from before watching.
    const [second] = await database.db.insert(runners).values({ name: "second", kind: "local_daemon", tokenHash: "x", ownerActorId: workspace.ownerId }).returning();
    const [old] = await database.db.insert(runners).values({ name: "old", kind: "local_daemon", tokenHash: "y", ownerActorId: workspace.ownerId }).returning();
    for (const runner of [second!, old!]) {
      await database.db.insert(taskWorkspaces).values({ taskId: task.id, runnerId: runner.id, repoPath: worktree.repo_path, path: worktree.path, branch: worktree.branch, madeBy: workspace.agentId });
    }
    const asks: { runnerId: string; request: WatchRequest }[] = [];
    let answer = passingAnswer;
    const taskPrs: TaskPrs = {
      ask: () => Promise.reject(new Error("not asked here")),
      canAsk: () => true,
      watch: async (runnerId, request) => {
        asks.push({ runnerId, request });
        return { type: "task:pr_watch", request_id: "w", tasks: answer(request) };
      },
      canWatch: (runnerId) => runnerId !== old!.id,
      ready: () => {},
      answered: () => {},
      disconnected: () => {},
    };
    const written: [string, boolean][] = [];
    const round = () =>
      watchOnce({ db: database.db, taskPrs, wakeDepthLimit: 4, now: asked, onWritten: (workroomId, wakes) => written.push([workroomId, wakes]) });

    await round();
    const mine = asks.filter((each) => each.request.tasks.some((one) => one.task_ref === task.ref));
    expect(mine.map((each) => each.runnerId).toSorted()).toEqual([workspace.runnerId, second!.id].toSorted());
    expect(mine[0]?.request.tasks.find((each) => each.task_ref === task.ref)).toEqual({ task_ref: task.ref, since: task.created_at, workspaces: [{ repo_path: worktree.repo_path, branch: worktree.branch }] });
    expect(parseWith(serverFrameSchema, { type: "task:pr_watch_request", request_id: "w-1", ...mine[0]!.request }).ok).toBe(true);
    expect((await said(task)).map((each) => each.key)).toEqual(["watching", `checks:${HEAD}:pass`]);
    expect(written.filter(([id]) => id === task.workroom_conversation_id)).toEqual([[task.workroom_conversation_id, true]]);

    // A daemon that could not read GitHub says nothing, and a missing pull request is not a closed one.
    answer = (request) => request.tasks.map((each) => ({ task_ref: each.task_ref, prs: [], error: "gh said: HTTP 502" }));
    await round();
    answer = (request) => request.tasks.map((each) => ({ task_ref: each.task_ref, prs: [] }));
    await round();
    expect(await said(task)).toHaveLength(2);

    // Once the Task is closed, it is not asked about.
    await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.taskId, task.id));
    expect((await api.updateTask(workspace.owner, task.ref, { status: "canceled" })).status).toBe(200);
    asks.length = 0;
    await round();
    expect(asks.flatMap((each) => each.request.tasks).some((each) => each.task_ref === task.ref)).toBe(false);
  });
});

describe("two daemons in one round", () => {
  it("say a result once, and the one asked for first, answering last with an older head, says nothing of it", async () => {
    const { task, worktree } = await taskInWorktree();
    const [second] = await database.db.insert(runners).values({ name: "second", kind: "local_daemon", tokenHash: "z", ownerActorId: workspace.ownerId }).returning();
    await database.db.insert(taskWorkspaces).values({ taskId: task.id, runnerId: second!.id, repoPath: worktree.repo_path, path: worktree.path, branch: worktree.branch, madeBy: workspace.agentId });
    await record(task, [pr()]);
    let calls = 0;
    const laterAnswered = Promise.withResolvers<void>();
    const taskPrs: TaskPrs = {
      ask: () => Promise.reject(new Error("not asked here")),
      canAsk: () => true,
      watch: async (_runnerId, request) => {
        // Other Tasks of other tests are asked about too, by their own machines.
        if (!request.tasks.some((each) => each.task_ref === task.ref)) return { type: "task:pr_watch", request_id: "w", tasks: [] };
        calls += 1;
        const mine = (prs: PrStatusDto[]) => request.tasks.map((each) => ({ task_ref: each.task_ref, prs: each.task_ref === task.ref ? prs : [] }));
        if (calls === 1) {
          // Asked first, it read the head before the push, and answers after the other.
          await laterAnswered.promise;
          return { type: "task:pr_watch", request_id: "w", tasks: mine([pr({ checks: failed })]) };
        }
        setTimeout(() => laterAnswered.resolve(), 50);
        return { type: "task:pr_watch", request_id: "w", tasks: mine([pr({ head: NEXT }), pr({ number: 211, url: "https://github.com/rubycatco/pier/pull/211", state: "merged", merge_commit: MERGE })]) };
      },
      canWatch: () => true,
      ready: () => {},
      answered: () => {},
      disconnected: () => {},
    };
    await watchOnce({ db: database.db, taskPrs, wakeDepthLimit: 4, now: asked, onWritten: () => {} });
    // The newer reading had nothing to say of its head yet, so only the round knows the older one is late.
    expect((await said(task)).map((each) => each.key)).toEqual(["watching", `merged:${MERGE}`]);
  });
});

describe("stopping", () => {
  it("gives up an answer still awaited, and writes nothing after", async () => {
    const { task } = await taskInWorktree();
    const called = Promise.withResolvers<void>();
    const never = Promise.withResolvers<TaskPrWatchFrame>();
    const taskPrs: TaskPrs = {
      ask: () => Promise.reject(new Error("not asked here")),
      canAsk: () => true,
      watch: () => {
        called.resolve();
        return never.promise;
      },
      canWatch: () => true,
      ready: () => {},
      answered: () => {},
      disconnected: () => {},
    };
    const watching = startPrWatch({ db: database.db, taskPrs, wakeDepthLimit: 4, now: () => new Date(), onWritten: () => {}, intervalMs: 5 });
    await called.promise;
    await watching.stop();
    never.resolve({ type: "task:pr_watch", request_id: "w", tasks: [{ task_ref: task.ref, prs: [pr({ checks: passed })] }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await said(task)).toEqual([]);
    // Under a loaded machine its rounds of 5 ms and the Task's setup may take longer than the default.
  }, 20_000);
});

describe("the words", () => {
  it("say what a review found, and what to do once merged", () => {
    const review = (findings: boolean | null) => resultsOf(pr({ reviews: [{ kind: "code", status: "completed", findings }] }), "T-1", false).map((each) => each.content);
    expect(review(true)).toEqual(["sees Codex's code review of rubycatco/pier#210 at 6f5f4fc: it found something; read it with gh pr view 210 --comments."]);
    expect(review(null)).toEqual(["sees Codex's code review of rubycatco/pier#210 at 6f5f4fc: it is done."]);
    // Merged: its checks and reviews are no news any more.
    expect(resultsOf(pr({ state: "merged", checks: passed }), "T-1", true).map((each) => each.key)).toEqual([`merged:${HEAD}`]);
  });
});
