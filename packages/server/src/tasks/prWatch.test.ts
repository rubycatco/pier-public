import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import { parseWith, serverFrameSchema } from "@pier/shared/core";
import type { PrStatusDto, TaskDto, TaskPrWatchFrame, TaskPrWatchRequestFrame } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { messages, runners, runs, taskWorkspaces } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { findNeeds } from "../runs/wake.ts";
import { createPanels } from "../panels/service.ts";
import { createLiveReleases, type LiveReleases, type RuntimeRelease } from "../release.ts";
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
    wakes: row.metadata.wakes_assignee === true ? ["assignee"] : [],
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
/** A turn of the Task's session was shown its workroom so far and ended well: reading alone settles nothing (T-1136). */
async function turnGiven(task: TaskDto): Promise<void> {
  const shown = (await database.db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, task.workroom_conversation_id))).map(
    ({ id }) => ({ id, delivery: 0 }),
  );
  await inTx((tx) => acknowledgeDeliveries(tx, workspace.agentId, { [task.workroom_conversation_id]: { delivered: shown.length, shown } }, { markRead: true }));
}

async function taskInWorktree(depth = 0) {
  const task = (await api.createTask(workspace.owner, { title: "Watch the pull request", assignee: workspace.agent.handle })).body.task;
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id, wakeDepth: depth }));
  const worktree = { repo_path: "/Users/alice/space/pier", path: `/Users/alice/.pier/worktrees/${task.ref}/pier`, branch: `pier/${task.ref}` };
  expect((await api.recordWorkspace(run.asRun, task.ref, worktree)).status).toBe(200);
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  await turnGiven(task);
  return { task, run, worktree };
}

const record = (task: TaskDto, prs: PrStatusDto[], at = asked()) => recordPrResults(database.db, { taskId: task.id, prs, askedAt: at, wakeDepthLimit: 4 });
const needsIn = async (task: TaskDto) =>
  (await findNeeds(database.db, 4)).filter((need) => need.agentId === workspace.agentId && need.conversationId === task.workroom_conversation_id);

describe("what becomes of a Task's pull request", () => {
  it("lists only watched pull requests still open in this Task, even after a late review", async () => {
    const { task, run } = await taskInWorktree();
    const other = (await api.createTask(workspace.owner, { title: "See rubycatco/pier#210" })).body.task;
    const watched = async () => (await api.task(workspace.owner, task.ref)).body.task.watched_prs;
    expect(await watched()).toEqual([]);
    await record(task, [pr(), pr({ repo: "org/Other" }), pr({ number: 211 })]);
    await record(task, [pr({ number: 211, state: "merged" })]);
    const listed = (await api.tasks(workspace.owner)).body.tasks;
    const initial = listed.find((t) => t.id === task.id)?.watched_prs;
    expect(initial?.map((entry) => entry.pr)).toEqual(["org/other#210", "rubycatco/pier#210"]);
    expect(listed.find((t) => t.id === other.id)?.watched_prs).toEqual([]);
    // A reading asked for before the close, answering after it, says the review but cannot revive the pull request.
    const beforeClose = asked();
    await record(task, [pr({ state: "closed" }), pr({ repo: "org/other", checks: passed })]);
    await record(task, [pr({ reviews: [{ kind: "code", status: "completed", findings: false }] })], beforeClose);
    const remaining = await watched();
    expect(remaining?.map((entry) => entry.pr)).toEqual(["org/other#210"]);
    expect(Date.parse(remaining![0]!.last_event_at)).toBeGreaterThan(Date.parse(initial![0]!.last_event_at));
    await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Proceed?" });
    const resumed = (await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).body.task;
    expect(resumed.watched_prs).toEqual(remaining);
    await record(task, [pr({ repo: "org/other", state: "merged" })]);
    expect(await watched()).toEqual([]);
  });

  it("lists none while nobody watches: its one worktree is kept, it is put back, or a person has it", async () => {
    const { task } = await taskInWorktree();
    await record(task, [pr()]);
    // Work is put back to do before it goes to the backlog.
    expect((await api.updateTask(workspace.owner, task.ref, { status: "todo" })).status).toBe(200);
    const watched = async () => (await api.task(workspace.owner, task.ref)).body.task.watched_prs?.map((each) => each.pr);
    const keep = (keptAt: Date | null) => database.db.update(taskWorkspaces).set({ keptAt }).where(eq(taskWorkspaces.taskId, task.id));
    const change = (body: object) => async () => expect((await api.updateTask(workspace.owner, task.ref, body)).status).toBe(200);
    for (const [stop, again] of [
      [() => keep(new Date()), () => keep(null)],
      [change({ status: "backlog" }), change({ status: "todo" })],
      [change({ assignee: workspace.owner.handle }), change({ assignee: workspace.agent.handle })],
    ] as const) {
      expect(await watched()).toEqual(["rubycatco/pier#210"]);
      await stop();
      expect(await watched()).toEqual([]);
      await again();
    }
    expect(await watched()).toEqual(["rubycatco/pier#210"]);
  });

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
        content: `watches rubycatco/pier#210 for ${task.ref} (https://github.com/rubycatco/pier/pull/210): checks, Codex reviews, the owner's comments and merge or close are posted here and wake whoever has the Task. No pier wake needed.`,
        wakes: [],
        depth: 3,
        byServer: true,
        sender: workspace.agentId,
      },
      { key: `checks:${HEAD}:pass`, content: `rubycatco/pier#210: checks pass at 6f5f4fc (3/3).`, wakes: ["assignee"], depth: 3, byServer: true, sender: workspace.agentId },
      {
        key: `review:code:${HEAD}:completed`,
        content: "rubycatco/pier#210: Codex code review at 6f5f4fc found nothing.",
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
    expect(delivery?.text).toMatch(/Pier server \(event\) .*\n.*rubycatco\/pier#210: checks pass at 6f5f4fc \(3\/3\)\./);
    expect(delivery?.text).toContain("Woken by: your Task's pull request. Hops since a person's message: 3 of 4");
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
      [`checks:${HEAD}:${failed.signature}`, "rubycatco/pier#210: checks fail at 6f5f4fc. Failed: check."],
      [`checks:${HEAD}:pass`, `rubycatco/pier#210: checks pass at 6f5f4fc (3/3).`],
      [`checks:${NEXT}:pass`, `rubycatco/pier#210: checks pass at 9e4db60 (3/3).`],
      [`review:security:${NEXT}:failed`, "rubycatco/pier#210: Codex security review at 9e4db60 ended as failed."],
    ]);
  });

  it("is said of each repository's pull request apart, and of one merged or closed the moment it is seen", async () => {
    const { task } = await taskInWorktree();
    await record(task, [
      pr({ state: "merged", merge_commit: MERGE }),
      pr({ repo: "alice/oar", url: "https://github.com/alice/oar/pull/210", state: "closed" }),
    ]);
    expect((await said(task)).map((each) => [each.key, each.content])).toEqual([
      [`closed:${HEAD}`, "alice/oar#210 closed without merging, at 6f5f4fc."],
      [`merged:${MERGE}`, `rubycatco/pier#210 merged as 86f61be. If that was all of ${task.ref}'s work: pier task done ${task.ref} "…"`],
    ]);
  });

  it("watches a pull request again once it is seen open after a close, and says each close, but not from a reading asked for before", async () => {
    const { task, run } = await taskInWorktree();
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "The owner merges it" })).status).toBe(200);
    await turnGiven(task);
    const watched = async () => (await api.task(workspace.owner, task.ref)).body.task.watched_prs?.map((each) => each.pr);
    const early = asked();
    await record(task, [pr()]);
    await record(task, [pr({ state: "closed" })]);
    expect(await watched()).toEqual([]);
    await turnGiven(task);
    // A reading asked for before the close sees it open: that is old news, and revives nothing.
    expect(await record(task, [pr({ checks: passed })], early)).toEqual({ workroomId: task.workroom_conversation_id, wakes: true });
    expect(await watched()).toEqual([]);
    await turnGiven(task);

    // Opened again on GitHub: watched again, which wakes nobody, even while the Task waits for something outside Pier.
    const beforeReopen = asked();
    const reopenedAt = asked();
    expect(await record(task, [pr()], reopenedAt)).toEqual({ workroomId: task.workroom_conversation_id, wakes: false });
    expect(await watched()).toEqual(["rubycatco/pier#210"]);
    expect(await needsIn(task)).toEqual([]);
    // A reading asked for before it was opened again still sees it closed: that closes nothing.
    expect(await record(task, [pr({ state: "closed" })], beforeReopen)).toBeUndefined();
    expect(await watched()).toEqual(["rubycatco/pier#210"]);
    // The same again from another daemon or the next round: nothing new.
    expect(await record(task, [pr()])).toBeUndefined();
    // Closed again at the same head: said again, and no longer listed. A reading from before that says nothing more.
    const beforeSecondClose = asked();
    await record(task, [pr({ state: "closed" })]);
    expect(await record(task, [pr()], beforeSecondClose)).toBeUndefined();
    expect(await watched()).toEqual([]);
    const marks = await said(task);
    expect(marks.map((each) => [each.key, each.wakes])).toEqual([
      ["watching", []],
      [`closed:${HEAD}`, ["assignee"]],
      [`checks:${HEAD}:pass`, ["assignee"]],
      [`watching:${reopenedAt.toISOString()}`, []],
      [expect.stringMatching(new RegExp(`^closed:${HEAD}:`)), ["assignee"]],
    ]);
    expect(marks[3]?.content).toBe(
      `sees rubycatco/pier#210 open again and watches it for ${task.ref} (https://github.com/rubycatco/pier/pull/210): checks, Codex reviews, the owner's comments and merge or close are posted here and wake whoever has the Task. No pier wake needed.`,
    );
  });

  it("wakes a Task that waits for a person as any other, each result at once, and the question stays", async () => {
    const { task, run } = await taskInWorktree();
    const waiting = await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: workspace.owner.handle, waiting_note: "May I merge PR #210?" });
    expect(waiting.status).toBe(200);
    await turnGiven(task);

    await record(task, [pr({ checks: passed })]);
    expect((await said(task)).at(-1)?.wakes).toEqual(["assignee"]);
    expect(await needsIn(task)).toHaveLength(1);
    await turnGiven(task);

    await record(task, [pr({ state: "merged", merge_commit: MERGE })]);
    expect((await said(task)).at(-1)).toMatchObject({ key: `merged:${MERGE}`, wakes: ["assignee"] });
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

  it("brings a result from before the Task began to wait once the Task is back, and one given while it waited not again (T-397)", async () => {
    const { task, run } = await taskInWorktree();
    await turnGiven(task);
    await record(task, [pr({ checks: passed })]);
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Answer 'go on'" })).status).toBe(200);
    expect(await needsIn(task)).toEqual([]);

    expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect(await needsIn(task)).toHaveLength(1);

    // What the agent was given while it waited is not brought again.
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Answer 'go on'" })).status).toBe(200);
    await record(task, [pr({ checks: failed })]);
    await turnGiven(task);
    expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect(await needsIn(task)).toEqual([]);
  });

  it("wakes at once a Task that waits for something outside Pier, without ending the wait", async () => {
    const { task, run } = await taskInWorktree();
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "The vendor's answer" })).status).toBe(200);
    await turnGiven(task);
    // That it is watched, before anything has finished, wakes nobody.
    expect(await record(task, [pr()])).toEqual({ workroomId: task.workroom_conversation_id, wakes: false });
    expect((await said(task)).map((each) => [each.key, each.wakes])).toEqual([["watching", []]]);
    expect(await needsIn(task)).toEqual([]);
    await record(task, [pr({ checks: failed })]);
    expect((await said(task)).at(-1)?.wakes).toEqual(["assignee"]);
    expect(await needsIn(task)).toHaveLength(1);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "waiting", waiting_on: "external" });
  });

  it("is only said at the limit of hops for changes to Tasks", async () => {
    const { task, run } = await taskInWorktree(15);
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external" })).status).toBe(200);
    await turnGiven(task);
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

const codeReview = { kind: "code", status: "completed", findings: false } as const;
const securityReview = { kind: "security", status: "completed", findings: null } as const;

/** A Task whose last Run is `depth` hops from a person, and what a reading then does: whether it says it wakes, and at which hop the turn it wakes runs. */
async function pushedAt(depth: number) {
  const { task, run } = await taskInWorktree(depth);
  /** A turn of the Task's Run at `hop`, as a person's message, an answer or a result brings one. */
  const turnAt = async (hop: number): Promise<void> => {
    await database.db.update(runs).set({ wakeDepth: hop }).where(eq(runs.id, run.id));
    await turnGiven(task);
  };
  const reads = async (now: Partial<PrStatusDto>): Promise<{ wakes: boolean | undefined; turn: number | undefined }> => {
    const written = await record(task, [pr(now)]);
    const delivery =
      (await needsIn(task)).length === 0
        ? undefined
        : await composeDelivery(database.db, { id: workspace.agentId, handle: workspace.agent.handle }, task.workroom_conversation_id, { wakeDepthLimit: 4, firstOfRun: false });
    if (delivery !== undefined) await turnAt(delivery.wakeDepth);
    return { wakes: written?.wakes, turn: delivery?.wakeDepth };
  };
  const depths = async () => (await said(task)).filter(({ key }) => !key.startsWith("watching")).map(({ key, depth: at }) => [key.replace(/:[0-9a-f]{40}/, ""), at]);
  return { task, turnAt, reads, depths };
}

/** What `reads` answers for the three results of a head, each alike. */
const threeAlike = (wakes: boolean, turn: number | undefined) => [{ wakes, turn }, { wakes, turn }, { wakes, turn }];
/** The `n`th time the checks fail on one head. */
const failedTime = (n: number) => ({ ...failed, signature: `fail-${String(n).repeat(16)}` });

describe("the hops one push takes (T-1877)", () => {
  it("is one for its two reviews and its checks, so the last of them still wakes at hop 15, as T-1848's did not", async () => {
    const { reads, depths } = await pushedAt(14);
    expect(await reads({ reviews: [codeReview] })).toEqual({ wakes: true, turn: 15 });
    expect(await reads({ reviews: [codeReview, securityReview] })).toEqual({ wakes: true, turn: 15 });
    expect(await reads({ reviews: [codeReview, securityReview], checks: passed })).toEqual({ wakes: true, turn: 15 });
    expect(await depths()).toEqual([["review:code:completed", 15], ["review:security:completed", 15], ["checks:pass", 15]]);
  });

  it("is one for two reviews read at once and the checks that fail later, as T-1690's did not wake", async () => {
    const { reads, depths } = await pushedAt(14);
    expect(await reads({ reviews: [codeReview, securityReview] })).toEqual({ wakes: true, turn: 15 });
    expect(await reads({ reviews: [codeReview, securityReview], checks: failed })).toEqual({ wakes: true, turn: 15 });
    expect(await depths()).toEqual([["review:code:completed", 15], ["review:security:completed", 15], [`checks:${failed.signature}`, 15]]);
  });

  it("is one, whether or not the turn the first result wakes has begun when the next is read", async () => {
    const { task, depths } = await pushedAt(8);
    await record(task, [pr({ reviews: [codeReview] })]);
    await record(task, [pr({ reviews: [codeReview, securityReview] })]);
    expect(await depths()).toEqual([["review:code:completed", 9], ["review:security:completed", 9]]);
  });

  it("is one more for each new head, so pushing again and again ends at the limit", async () => {
    const { reads } = await pushedAt(12);
    const turns = [];
    for (const digit of ["a", "b", "c", "d", "e"]) {
      const head = digit.repeat(40);
      turns.push([await reads({ head, reviews: [codeReview] }), await reads({ head, reviews: [codeReview, securityReview] }), await reads({ head, reviews: [codeReview, securityReview], checks: failed })]);
    }
    // The first result past the limit wakes nobody, and neither do the others of its head for coming after it.
    expect(turns).toEqual([threeAlike(true, 13), threeAlike(true, 14), threeAlike(true, 15), threeAlike(false, undefined), threeAlike(false, undefined)]);
  });

  it("is one more for a kind said again: checks run again and again, or a review done again, end at the limit", async () => {
    const { reads, depths } = await pushedAt(12);
    expect(await reads({ checks: failedTime(1) })).toEqual({ wakes: true, turn: 13 });
    expect(await reads({ checks: failedTime(2) })).toEqual({ wakes: true, turn: 14 });
    expect(await reads({ checks: failedTime(2), reviews: [{ ...codeReview, status: "failed" }] })).toEqual({ wakes: true, turn: 14 });
    expect(await reads({ checks: failedTime(2), reviews: [codeReview] })).toEqual({ wakes: true, turn: 15 });
    expect(await reads({ checks: failedTime(3), reviews: [codeReview] })).toEqual({ wakes: false, turn: undefined });
    expect((await depths()).map(([, at]) => at)).toEqual([13, 14, 14, 15, 16]);
  });

  it("does not take the count back below what questions and answers brought it to meanwhile", async () => {
    const { turnAt, reads, depths } = await pushedAt(9);
    expect(await reads({ reviews: [codeReview] })).toEqual({ wakes: true, turn: 10 });
    await turnAt(13);
    expect(await reads({ reviews: [codeReview], checks: passed })).toEqual({ wakes: true, turn: 13 });
    expect(await depths()).toEqual([["review:code:completed", 10], ["checks:pass", 13]]);
  });

  it("starts over from a person who spoke since, and is one hop from there on", async () => {
    const { turnAt, reads, depths } = await pushedAt(15);
    expect(await reads({ reviews: [codeReview] })).toEqual({ wakes: false, turn: undefined });
    await turnAt(0);
    expect(await reads({ reviews: [codeReview, securityReview] })).toEqual({ wakes: true, turn: 1 });
    expect(await reads({ reviews: [codeReview, securityReview], checks: passed })).toEqual({ wakes: true, turn: 1 });
    expect(await depths()).toEqual([["review:code:completed", 16], ["review:security:completed", 1], ["checks:pass", 1]]);
  });

  it("is apart for each pull request, and a merge is one more as before", async () => {
    const { task, reads } = await pushedAt(3);
    expect(await reads({ reviews: [codeReview] })).toEqual({ wakes: true, turn: 4 });
    // Another pull request at the same commit: its first result is news of its own.
    expect(await reads({ number: 211, reviews: [securityReview] })).toEqual({ wakes: true, turn: 5 });
    expect(await reads({ state: "merged", merge_commit: MERGE })).toEqual({ wakes: true, turn: 6 });
    expect((await said(task)).at(-1)).toMatchObject({ key: `merged:${MERGE}`, depth: 6 });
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
    // Asked about of two daemons, it is said to be watched as the first answers, and its checks once both have.
    expect(written.filter(([id]) => id === task.workroom_conversation_id)).toEqual([
      [task.workroom_conversation_id, false],
      [task.workroom_conversation_id, true],
    ]);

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

/** Another failure of the same head than `failed`. */
const failedOther = { signature: "fail-fedcba9876543210", total: 3, failed: ["lint (failure)"] };

/** What is said of the checks, the head and the reading's time put short: `pass`, `fail-…:again`. */
const checksSaid = async (task: TaskDto, from = 0) =>
  (await said(task))
    .slice(from)
    .filter((each) => each.key.startsWith("checks:"))
    .map((each) => {
      const [, head, signature, ...at] = each.key.split(":");
      return `${head === HEAD ? "" : `${head?.slice(0, 7)} `}${signature === "pass" ? "pass" : signature === failed.signature ? "fail A" : "fail B"}${at.length > 0 ? " again" : ""}`;
    });

/** A daemon's answer for `task` when asked: after `after` ms, what it read, or that it went away before answering. */
type Reply = { readonly after?: number } & ({ readonly prs: PrStatusDto[] } | { readonly gone: true });

/** Daemons that give the replies in the order they are asked about `task`; asked about other Tasks only, nothing. */
function answering(task: TaskDto, replies: readonly Reply[], gate?: (request: WatchRequest) => Promise<void>): TaskPrs {
  let calls = 0;
  return {
    ask: () => Promise.reject(new Error("not asked here")),
    canAsk: () => true,
    watch: async (_runnerId, request) => {
      await gate?.(request);
      if (!request.tasks.some((each) => each.task_ref === task.ref)) return { type: "task:pr_watch", request_id: "w", tasks: [] };
      const reply = replies[calls++];
      if (reply === undefined) throw new Error("asked once too often");
      await new Promise((resolve) => setTimeout(resolve, reply.after ?? 0));
      if ("gone" in reply) throw new Error("its daemon disconnected before it answered");
      return { type: "task:pr_watch", request_id: "w", tasks: request.tasks.map((each) => ({ task_ref: each.task_ref, prs: each.task_ref === task.ref ? reply.prs : [] })) };
    },
    canWatch: () => true,
    ready: () => {},
    answered: () => {},
    disconnected: () => {},
  };
}

const round = (taskPrs: TaskPrs, now: () => Date = asked) => watchOnce({ db: database.db, taskPrs, wakeDepthLimit: 4, now, onWritten: () => {} });

/** A Task with worktrees on two machines, whose daemons are both asked about it each round. */
async function taskOnTwoMachines() {
  const { task, worktree } = await taskInWorktree();
  const [second] = await database.db.insert(runners).values({ name: "second", kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId }).returning();
  await database.db.insert(taskWorkspaces).values({ taskId: task.id, runnerId: second!.id, repoPath: worktree.repo_path, path: worktree.path, branch: worktree.branch, madeBy: workspace.agentId });
  return task;
}

describe("checks that pass, fail when run again, and pass again on one head (D-74 A1)", () => {
  it("say the pass after the failures once, as #330's rounds read them, and nothing more of the same", async () => {
    const { task } = await taskInWorktree();
    // rubycatco/pier#330 at 2ba28f7: two checks listed and passed before the required ones were created (T-502:17),
    // then two failures (T-502:20, T-502:23), then all four passed on the third run, which Pier did not say.
    const rounds: PrStatusDto[] = [
      pr({ checks: { signature: "pass", total: 2, failed: [] } }),
      pr({ checks: failed }),
      pr({ checks: failedOther }),
      pr({ checks: { signature: "pass", total: 4, failed: [] } }),
      pr({ checks: { signature: "pass", total: 4, failed: [] } }),
      pr({ checks: { signature: "pass", total: 4, failed: [] } }),
    ];
    // Each round is a new call that knows only what the workroom says, as after a restart.
    for (const reading of rounds) await round(answering(task, [{ prs: [reading] }]));
    expect(await checksSaid(task)).toEqual(["pass", "fail A", "fail B", "pass again"]);
    const recovery = (await said(task)).at(-1)!;
    expect(recovery).toMatchObject({
      content: `rubycatco/pier#210: checks pass again at 6f5f4fc (4/4), after failing.`,
      wakes: ["assignee"],
    });
    expect(await needsIn(task)).toHaveLength(1);
  });

  it("say each turn once, a failure seen before too, and the same result again nothing", async () => {
    const { task } = await taskInWorktree();
    for (const checks of [failed, passed, failed, failed, passed, passed, failedOther, failedOther, passed]) await record(task, [pr({ checks })]);
    expect(await checksSaid(task)).toEqual(["fail A", "pass", "fail A again", "pass again", "fail B", "pass again"]);
    expect((await said(task)).find((each) => each.key.startsWith(`checks:${HEAD}:${failed.signature}:`))?.content).toBe(
      "rubycatco/pier#210: checks fail again at 6f5f4fc, after passing. Failed: check.",
    );
  });

  it("say a pass again when GitHub lists more checks than the pass said last, all passing, as T-960's head was read (T-1014)", async () => {
    const { task } = await taskInWorktree();
    // One check listed and passed (`CI Plan (shadow)`), then the full CI's nine: the second pass is news.
    await record(task, [pr({ checks: { signature: "pass", total: 1, failed: [] } })]);
    await record(task, [pr({ checks: { signature: "pass", total: 9, failed: [] } })]);
    await record(task, [pr({ checks: { signature: "pass", total: 9, failed: [] } })]);
    // Fewer listed than said last is nothing new either.
    await record(task, [pr({ checks: { signature: "pass", total: 8, failed: [] } })]);
    expect(await checksSaid(task)).toEqual(["pass", "pass again"]);
    const [first, more] = (await said(task)).filter((each) => each.key.startsWith("checks:"));
    expect(first).toMatchObject({ content: "rubycatco/pier#210: checks pass at 6f5f4fc (1/1).", wakes: ["assignee"] });
    expect(more).toMatchObject({ content: "rubycatco/pier#210: checks pass at 6f5f4fc (9/9), 8 more than the 1 that passed before.", wakes: ["assignee"] });
    expect(await needsIn(task)).toHaveLength(1);
  });

  it("count a pass said before they counted its checks as all of them, and the same set passing again as nothing", async () => {
    const { task } = await taskInWorktree();
    await record(task, [pr({ checks: { signature: "pass", total: 2, failed: [] } })]);
    // As written before T-1014: a pass without its count.
    await database.db
      .update(messages)
      .set({ metadata: sql`jsonb_set(${messages.metadata}, '{pr_result}', (${messages.metadata} -> 'pr_result') - 'total')` })
      .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`${messages.metadata} ? 'pr_result'`));
    await record(task, [pr({ checks: { signature: "pass", total: 4, failed: [] } })]);
    await record(task, [pr({ checks: failed })]);
    await record(task, [pr({ checks: { signature: "pass", total: 4, failed: [] } })]);
    await record(task, [pr({ checks: { signature: "pass", total: 4, failed: [] } })]);
    expect(await checksSaid(task)).toEqual(["pass", "fail A", "pass again"]);
  });

  it("are not said from a reading asked for before the last said of them, which answers late", async () => {
    const { task } = await taskInWorktree();
    await record(task, [pr({ checks: passed })]);
    const beforeFailure = asked();
    await record(task, [pr({ checks: failed })]);
    // Read while they still passed: that is no pass again.
    expect(await record(task, [pr({ checks: passed })], beforeFailure)).toBeUndefined();
    const beforePass = asked();
    await record(task, [pr({ checks: passed })]);
    // Read while they still failed, another way: that hides no newer pass.
    expect(await record(task, [pr({ checks: failedOther })], beforePass)).toBeUndefined();
    expect(await checksSaid(task)).toEqual(["pass", "fail A", "pass again"]);
  });

  it("start over on a new head, whose first pass is no pass again, and an old head's says nothing late", async () => {
    const { task } = await taskInWorktree();
    await record(task, [pr({ checks: passed })]);
    const early = asked();
    await record(task, [pr({ checks: failed })]);
    await record(task, [pr({ head: NEXT, checks: passed })]);
    await record(task, [pr({ checks: passed })], early);
    expect(await checksSaid(task)).toEqual(["pass", "fail A", "9e4db60 pass"]);
    expect((await said(task)).at(-1)?.content).toBe(`rubycatco/pier#210: checks pass at 9e4db60 (3/3).`);
  });

  it.each([["approval", 0], ["external", 0], ["external", 15]] as const)("come at once also while it waits (%s), and are only said at the limit of hops (%i before)", async (waiting_on, depth) => {
    const { task, run } = await taskInWorktree(depth);
    await record(task, [pr({ checks: passed })]);
    await record(task, [pr({ checks: failed })]);
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on, waiting_note: "May I merge?" })).status).toBe(200);
    await turnGiven(task);
    const wakes = depth === 0;
    expect((await record(task, [pr({ checks: passed })]))?.wakes).toBe(wakes);
    expect((await said(task)).at(-1)).toMatchObject({ key: expect.stringMatching(new RegExp(`^checks:${HEAD}:pass:`)), wakes: ["assignee"], depth: depth + 1 });
    expect(await needsIn(task)).toHaveLength(wakes ? 1 : 0);
  });
});

describe("two daemons that read the same Task's checks in one round", () => {
  it("say them from the reading asked for last, in the same millisecond or not, whichever answers first", async () => {
    const outcomes: string[] = [];
    for (const sameMs of [false, true]) {
      for (const lastAnswersFirst of [false, true]) {
        for (const lastSees of ["fail A", "pass"] as const) {
          const task = await taskOnTwoMachines();
          // The round before said they failed, after they had passed.
          await record(task, [pr({ checks: passed })]);
          await record(task, [pr({ checks: failed })]);
          const before = (await said(task)).length;
          const [firstReads, lastReads] = lastSees === "pass" ? [failed, passed] : [passed, failed];
          const at = asked();
          await round(
            answering(task, [
              { prs: [pr({ checks: firstReads })], after: lastAnswersFirst ? 40 : 0 },
              { prs: [pr({ checks: lastReads })], after: lastAnswersFirst ? 0 : 40 },
            ]),
            sameMs ? () => at : asked,
          );
          const added = await checksSaid(task, before);
          outcomes.push(`${sameMs ? "same ms" : "apart"}, ${lastAnswersFirst ? "last" : "first"} asked answers first, last asked sees ${lastSees}: ${added.join(", ") || "nothing"}`);
        }
      }
    }
    expect(outcomes).toEqual([
      "apart, first asked answers first, last asked sees fail A: nothing",
      "apart, first asked answers first, last asked sees pass: pass again",
      "apart, last asked answers first, last asked sees fail A: nothing",
      "apart, last asked answers first, last asked sees pass: pass again",
      "same ms, first asked answers first, last asked sees fail A: nothing",
      "same ms, first asked answers first, last asked sees pass: pass again",
      "same ms, last asked answers first, last asked sees fail A: nothing",
      "same ms, last asked answers first, last asked sees pass: pass again",
    ]);
  });

  it("say nothing of them when the reading asked for last saw no result yet, and take the other's when it does not answer", async () => {
    const pending = await taskOnTwoMachines();
    await record(pending, [pr({ checks: failed })]);
    await round(answering(pending, [{ prs: [pr({ checks: passed })] }, { prs: [pr()] }]));
    expect(await checksSaid(pending)).toEqual(["fail A"]);

    const gone = await taskOnTwoMachines();
    await record(gone, [pr({ checks: failed })]);
    await round(answering(gone, [{ prs: [pr({ checks: passed })] }, { gone: true, after: 20 }]));
    expect(await checksSaid(gone)).toEqual(["fail A", "pass"]);
  });

  it("hold up neither another Task's results nor the merge of the Task's other pull request", async () => {
    const solo = (await taskInWorktree()).task;
    const both = await taskOnTwoMachines();
    const merged = pr({ number: 211, url: "https://github.com/rubycatco/pier/pull/211", state: "merged", merge_commit: MERGE });
    const slow = Promise.withResolvers<void>();
    let answered = 0;
    const taskPrs: TaskPrs = {
      ...answering(both, []),
      watch: async (_runnerId, request) => {
        const refs = new Set(request.tasks.map((each) => each.task_ref));
        if (!refs.has(both.ref)) return { type: "task:pr_watch", request_id: "w", tasks: [] };
        // The machine that holds only the shared Task answers when let.
        if (!refs.has(solo.ref)) await slow.promise;
        answered += 1;
        const prs = refs.has(solo.ref) ? [pr({ checks: passed }), merged] : [pr({ checks: passed })];
        return { type: "task:pr_watch", request_id: "w", tasks: request.tasks.map((each) => ({ task_ref: each.task_ref, prs: each.task_ref === both.ref ? prs : each.task_ref === solo.ref ? [pr({ checks: passed })] : [] })) };
      },
    };
    const going = round(taskPrs);
    await vi.waitFor(async () => expect(await checksSaid(solo)).toEqual(["pass"]));
    expect((await said(both)).map((each) => each.key)).toEqual(["watching", `merged:${MERGE}`]);
    expect(answered).toBe(1);
    slow.resolve();
    await going;
    expect(await checksSaid(both)).toEqual(["pass"]);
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

  it("says nothing of a shared Task's checks when it stops before every daemon has answered", async () => {
    const task = await taskOnTwoMachines();
    await record(task, [pr({ checks: passed })]);
    await record(task, [pr({ checks: failed })]);
    const firstAnswered = Promise.withResolvers<void>();
    const never = Promise.withResolvers<void>();
    let calls = 0;
    const taskPrs: TaskPrs = {
      ...answering(task, []),
      watch: async (_runnerId, request) => {
        if (!request.tasks.some((each) => each.task_ref === task.ref)) return { type: "task:pr_watch", request_id: "w", tasks: [] };
        if ((calls += 1) > 1) await never.promise;
        setTimeout(() => firstAnswered.resolve(), 20);
        return { type: "task:pr_watch", request_id: "w", tasks: request.tasks.map((each) => ({ task_ref: each.task_ref, prs: each.task_ref === task.ref ? [pr({ checks: passed })] : [] })) };
      },
    };
    const watching = startPrWatch({ db: database.db, taskPrs, wakeDepthLimit: 4, now: () => new Date(), onWritten: () => {}, intervalMs: 5 });
    await firstAnswered.promise;
    await watching.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await checksSaid(task)).toEqual(["pass", "fail A"]);
  }, 20_000);
});

/** What a merge says, and what it adds where Pier can be expected to see the release. */
const merged = (name: string, commit = "86f61be") => `${name} merged as ${commit}. If that was all of T-1's work: pier task done T-1 "…"`;
const alsoLive = (number: number) =>
  `. To see it live first, end your turn instead of polling: Pier wakes you here when it sees it go live. If only that is left and it takes over 30 minutes: pier task block T-1 --on external --reason "PR #${number} goes live"`;

describe("the words", () => {
  it("say what a review found, and what to do once merged", () => {
    const watched = { asked_at: "2026-12-10T15:01:00.000Z", marks: [{ pr: "rubycatco/pier#210", key: "watching", head: HEAD, asked_at: "2026-12-10T15:00:00.000Z" }] };
    const review = (findings: boolean | null) => resultsOf(pr({ reviews: [{ kind: "code", status: "completed", findings }] }), "T-1", watched).map((each) => each.content);
    expect(review(true)).toEqual(["rubycatco/pier#210: Codex code review at 6f5f4fc found something, read it with gh pr view 210 --comments."]);
    expect(review(null)).toEqual(["rubycatco/pier#210: Codex code review at 6f5f4fc is done."]);
    // Merged: its checks and reviews are no news any more.
    expect(resultsOf(pr({ state: "merged", checks: passed }), "T-1", { asked_at: watched.asked_at, marks: [] }).map((each) => each.key)).toEqual([`merged:${HEAD}`]);
  });

  it("say of a merge that the release wakes too, only where Pier can be expected to see it", () => {
    const release: RuntimeRelease = {
      build: { commit: NEXT },
      repo: "RubyCatCo/pier",
      previous_commit: null,
      added_pr_count: 0,
      pull_requests: [{ number: 200, commit: MERGE, notes: [] }],
      checkpoints: {},
    };
    const live = createLiveReleases(release);
    live.setOthers(new Map([["acme/shop", new Map([[`12:${MERGE}`, true]])]]));
    const words = (overrides: Partial<PrStatusDto>, known: LiveReleases | undefined = live.current()) =>
      resultsOf(pr({ state: "merged", merge_commit: MERGE, ...overrides }), "T-1", { asked_at: "2026-12-10T15:01:00.000Z", marks: [] }, undefined, known).map((each) => each.content);

    // Its own repository, and another with a deployment seen: not live yet.
    expect(words({})).toEqual([merged("rubycatco/pier#210") + alsoLive(210)]);
    expect(words({ repo: "Acme/Shop", number: 13 })).toEqual([merged("Acme/Shop#13") + alsoLive(13)]);
    // Live already, so no release to come tells of it.
    expect(words({ number: 200 })).toEqual([merged("rubycatco/pier#200")]);
    expect(words({ repo: "acme/shop", number: 12 })).toEqual([merged("acme/shop#12")]);
    // No deployment seen of that repository, no merge commit to look for, or nothing known.
    expect(words({ repo: "acme/blog" })).toEqual([merged("acme/blog#210")]);
    expect(words({ merge_commit: undefined })).toEqual([merged("rubycatco/pier#210", "6f5f4fc")]);
    expect(resultsOf(pr({ state: "merged", merge_commit: MERGE }), "T-1", { asked_at: "2026-12-10T15:01:00.000Z", marks: [] }).map((each) => each.content)).toEqual([merged("rubycatco/pier#210")]);
  });

  it("count the checks GitHub listed, and say a pass after a failure is one again", () => {
    const at = "2026-12-10T15:02:00.000Z";
    const mark = (key: string) => ({ pr: "rubycatco/pier#210", key, head: HEAD, asked_at: "2026-12-10T15:01:00.000Z" });
    const one = { signature: "pass", total: 1, failed: [] };
    expect(resultsOf(pr({ checks: one }), "T-1", { asked_at: at, marks: [mark("watching")] }).map((each) => each.content)).toEqual([
      `rubycatco/pier#210: checks pass at 6f5f4fc (1/1).`,
    ]);
    const after = resultsOf(pr({ checks: one }), "T-1", { asked_at: at, marks: [mark(`checks:${HEAD}:pass`), mark(`checks:${HEAD}:${failed.signature}`)] });
    expect(after.map((each) => [each.key, each.content])).toEqual([
      [`checks:${HEAD}:pass:${at}`, `rubycatco/pier#210: checks pass again at 6f5f4fc (1/1), after failing.`],
    ]);
  });

  it("name the checks that failed, with how they ended unless they plainly failed", () => {
    const named = { signature: "fail-0123456789abcdef", total: 4, failed: ["check (failure)", "e2e (node_24) (timed_out)", "1 check reported by other apps"] };
    const watched = { asked_at: "2026-12-10T15:01:00.000Z", marks: [{ pr: "rubycatco/pier#210", key: "watching", head: HEAD, asked_at: "2026-12-10T15:00:00.000Z" }] };
    expect(resultsOf(pr({ checks: named }), "T-1", watched).map((each) => each.content)).toEqual([
      "rubycatco/pier#210: checks fail at 6f5f4fc. Failed: check, e2e (node_24) (timed out), 1 check reported by other apps.",
    ]);
  });
});

const numberedPr = (index: number, checks: PrStatusDto["checks"] = passed): PrStatusDto =>
  pr({ number: 500 + index, url: `https://github.com/rubycatco/pier/pull/${500 + index}`, checks });

describe("lock-free pre-check on steady-state rounds (T-1741)", () => {
  it("opens zero write transactions and takes zero workroom locks when nothing changed, while running reviewOpenPrs and sayChecks", async () => {
    const soloTasks: TaskDto[] = [];
    for (let i = 0; i < 6; i += 1) soloTasks.push((await taskInWorktree()).task);
    const sharedTask = await taskOnTwoMachines();
    const allTasks = [...soloTasks, sharedTask];
    const byRef = new Map(allTasks.map((task, i) => [task.ref, numberedPr(i)]));

    const panelsService = createPanels({
      db: database.db,
      send: () => false,
      isRunnerOnline: () => true,
      acceptsWork: () => true,
      wakeDepthLimit: 4,
      sweepEveryMs: 60_000,
    });
    const openPrCallbacks: string[] = [];
    const makeTaskPrs = (overrideShared?: PrStatusDto): TaskPrs => ({
      ask: () => Promise.reject(new Error("not asked here")),
      canAsk: () => true,
      watch: async (_runnerId, request) => ({
        type: "task:pr_watch",
        request_id: "w",
        tasks: request.tasks.map((each) => {
          const matched = each.task_ref === sharedTask.ref && overrideShared !== undefined ? overrideShared : byRef.get(each.task_ref);
          return { task_ref: each.task_ref, prs: matched === undefined ? [] : [matched] };
        }),
      }),
      canWatch: () => true,
      ready: () => {},
      answered: () => {},
      disconnected: () => {},
    });

    try {
      // Round 1: initial recording writes `watching` and `checks:pass` for all Tasks.
      await watchOnce({
        db: database.db,
        taskPrs: makeTaskPrs(),
        wakeDepthLimit: 4,
        now: asked,
        onWritten: () => {},
        onOpenPrs: async (taskId, prs) => {
          await panelsService.reviewOpenPrs(taskId, prs);
        },
      });

      // Round 2: steady state — nothing changed on any Task's PRs.
      const client = (database.db as unknown as {
        $client: { query: (...args: unknown[]) => Promise<unknown>; transaction: (run: (tx: object) => Promise<unknown>) => Promise<unknown> };
      }).$client;
      const origQuery = client.query.bind(client);
      const origTransaction = client.transaction.bind(client);
      const executedSql: string[] = [];
      let txCount = 0;
      client.query = (...args: unknown[]) => {
        executedSql.push(String(args[0]));
        return origQuery(...args);
      };
      client.transaction = (run) => {
        txCount += 1;
        return origTransaction(run);
      };
      try {
        await watchOnce({
          db: database.db,
          taskPrs: makeTaskPrs(),
          wakeDepthLimit: 4,
          now: asked,
          onWritten: () => {},
          onOpenPrs: async (taskId, prs) => {
            openPrCallbacks.push(taskId);
            await panelsService.reviewOpenPrs(taskId, prs);
          },
        });
      } finally {
        client.query = origQuery;
        client.transaction = origTransaction;
      }

      expect(txCount).toBe(0);
      expect(executedSql.filter((sqlText) => sqlText.includes("pg_advisory_xact_lock"))).toEqual([]);
      expect(executedSql.filter((sqlText) => /\bFOR SHARE\b/i.test(sqlText))).toEqual([]);
      expect(new Set(openPrCallbacks)).toEqual(new Set(allTasks.map((task) => task.id)));

      // Round 3: shared Task's checks fail — sayChecks still aggregates and records it.
      await watchOnce({
        db: database.db,
        taskPrs: makeTaskPrs(numberedPr(soloTasks.length, failed)),
        wakeDepthLimit: 4,
        now: asked,
        onWritten: () => {},
      });
      expect(await checksSaid(sharedTask)).toEqual(["pass", "fail A"]);
    } finally {
      panelsService.close();
    }
  });
});
