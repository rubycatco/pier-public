import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { PrStatusDto, TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { messages, tasks } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findOwed } from "../obligations/owed.ts";
import type { RuntimeRelease } from "../release.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { announceRelease, tellShipped } from "./announceRelease.ts";
import { recordPrResults } from "./prWatch.ts";

const LIMIT = 4;
const REPO = "acme/pier";
const HEAD = "a".repeat(40);

let database: Database;
let api: ApiClient;
let workspace: Workspace;
beforeEach(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction((tx) => seedWorkspace(tx));
});
afterEach(async () => {
  await database.close();
});

/** The Task's pull request, the commit it was merged as, and the commit of the build that brought it in. */
const number = 7;
const MERGED = "1".repeat(40);
const BUILT = "b".repeat(40);

/** A build that brought in the pull request. */
const build = (hour = 12): RuntimeRelease => ({
  build: { version: "0.0.0", commit: BUILT, built_at: `2026-12-22T${hour}:00:00.000Z` },
  repo: REPO,
  previous_commit: null,
  added_pr_count: 1,
  pull_requests: [{ number, commit: MERGED, notes: [] }],
  checkpoints: {},
});
const announce = (release = build(), told: [string, boolean][] = []) =>
  announceRelease(database.db, release, { wakeDepthLimit: LIMIT, onWritten: (id, wakes) => told.push([id, wakes]) });

/** The agent's Task, in progress, whose last Run was `depth` hops from a person's message. */
async function working(depth = 0, depends_on?: readonly string[]) {
  const body = { title: "Ship it", home: `#${workspace.channelName}`, assignee: workspace.agent.handle, ...(depends_on === undefined ? {} : { depends_on }) };
  const created = await api.createTask(workspace.owner, body);
  expect(created.status).toBe(201);
  const { task } = created.body;
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id, wakeDepth: depth }));
  if (depends_on === undefined) expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  return { task, run };
}

const merge = (task: TaskDto, values: Partial<PrStatusDto> = {}) =>
  recordPrResults(database.db, {
    taskId: task.id,
    prs: [{ repo: "Acme/Pier", number, url: `https://github.com/acme/pier/pull/${number}`, state: "merged", head: HEAD, merge_commit: MERGED, ...values }],
    askedAt: new Date("2026-12-22T11:00:00.000Z"),
    wakeDepthLimit: LIMIT,
  });

const LINE = `is live at bbbbbbb, with PR #${number} of this Task.`;
/** What was said in the Task's workroom of releases, oldest first. */
const live = (task: TaskDto) =>
  database.db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`${messages.metadata} ? 'release_build'`))
    .orderBy(messages.convSeq);
/** The agents who are to be handed the message now. */
const owedNow = async (messageId: string) =>
  (await findOwed(database.db, LIMIT)).filter((owed) => owed.causes.some((cause) => cause.id === messageId)).map((owed) => owed.agentId);

describe("a release with a pull request of a Task still open", () => {
  it("is said in its workroom once, wakes its agent one hop further, and is in its Home's summary", async () => {
    const { task } = await working(2);
    await merge(task);
    const told: [string, boolean][] = [];
    await announce(build(), told);

    const [line, ...more] = await live(task);
    expect(more).toEqual([]);
    expect(line).toMatchObject({ kind: "event", content: LINE, senderId: workspace.agentId, wakeDepth: 3, countsUnread: false, breaksFreshness: false });
    expect(line!.metadata).toMatchObject({ by_server: true, wakes_assignee: true });
    expect(line!.metadata).not.toHaveProperty("self_wake");
    expect(await owedNow(line!.id)).toEqual([workspace.agentId]);
    // The page of each is told, and only the workroom's message wakes.
    expect(told).toEqual([[task.workroom_conversation_id, true], [workspace.channelId, false]]);
    const [summary] = await database.db.select().from(messages).where(and(eq(messages.conversationId, workspace.channelId), sql`${messages.metadata} ? 'release_build'`));
    expect(summary).toMatchObject({ content: expect.stringMatching(new RegExp(`From Tasks here: ${task.ref} \\(PR #${number}\\)\\.$`)), senderId: workspace.ownerId, wakeDepth: 0, countsUnread: true });
    expect(await owedNow(summary!.id)).toEqual([]);

    const delivery = await composeDelivery(database.db, { id: workspace.agentId, handle: workspace.agent.handle }, task.workroom_conversation_id, { wakeDepthLimit: LIMIT, firstOfRun: false });
    expect(delivery?.text).toContain(`Pier server (event)`);
    expect(delivery?.text).toContain(LINE);

    // The same image started again.
    expect(await announce()).toEqual([]);
    expect(await live(task)).toHaveLength(1);
  });

  it("says it and wakes again when it goes live again after a rollback", async () => {
    const { task } = await working();
    await merge(task);
    await announce(build(12));
    await announce(build(15));
    const lines = await live(task);
    expect(lines).toHaveLength(2);
    expect(await owedNow(lines[1]!.id)).toEqual([workspace.agentId]);
  });

  it("comes at once to a Task that waits for something outside Pier, which still waits", async () => {
    const { task, run } = await working();
    await merge(task);
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external", waiting_note: `PR #${number} goes live` })).status).toBe(200);
    await announce();
    const [line] = await live(task);
    expect(line!.metadata).toMatchObject({ wakes_assignee: true, self_wake: true });
    expect(await owedNow(line!.id)).toEqual([workspace.agentId]);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "waiting", waiting_on: "external" });
  });

  it.each(["answer", "approval"] as const)("waits with a Task that waits for an %s, and comes once the Task is back", async (waiting_on) => {
    const { task, run } = await working();
    await merge(task);
    expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on, waiting_note: "Go on?" })).status).toBe(200);
    await announce();
    const [line] = await live(task);
    expect(await owedNow(line!.id)).toEqual([]);
    const back = waiting_on === "answer" ? api.answerTask(workspace.owner, task.ref, { answer: "Yes" }) : api.decideTask(workspace.owner, task.ref, "approve");
    expect((await back).status).toBe(200);
    expect(await owedNow(line!.id)).toEqual([workspace.agentId]);
  });

  it("waits with a Task held up by another, and comes once nothing holds it up", async () => {
    const first = await working();
    const { task } = await working(0, [first.task.ref]);
    await merge(task);
    await announce();
    const [line] = await live(task);
    expect(await owedNow(line!.id)).toEqual([]);
    expect((await api.updateTask(first.run.asRun, first.task.ref, { status: "done", result: "Done." })).status).toBe(200);
    expect(await owedNow(line!.id)).toEqual([workspace.agentId]);
  });

  it.each([["in progress", false], ["waiting for something outside Pier", true]] as const)("is only said at the limit on hops, %s", async (_, waits) => {
    const { task, run } = await working(4 * LIMIT - 1);
    await merge(task);
    if (waits) expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "Live" })).status).toBe(200);
    const told: [string, boolean][] = [];
    await announce(build(), told);
    const [line] = await live(task);
    expect(line).toMatchObject({ content: LINE, wakeDepth: 4 * LIMIT });
    expect(line!.metadata).not.toHaveProperty("self_wake");
    expect(told[0]).toEqual([task.workroom_conversation_id, false]);
    expect(await owedNow(line!.id)).toEqual([]);
  });
});

describe("a release that wakes nobody", () => {
  it("is a record in a Task closed since the build found it", async () => {
    const { task, run } = await working();
    await merge(task);
    expect((await api.updateTask(run.asRun, task.ref, { status: "done", result: "Merged." })).status).toBe(200);
    await tellShipped(database.db, [{ task_id: task.id, prs: [number] }], "a build", { workroom: (prs) => `is live, with ${prs}.`, home: (listed) => listed }, { wakeDepthLimit: LIMIT });
    const [line] = await live(task);
    expect(line).toMatchObject({ content: `is live, with PR #${number}.`, senderId: workspace.ownerId, wakeDepth: 0 });
    expect(line!.metadata).not.toHaveProperty("wakes_assignee");
    expect(await owedNow(line!.id)).toEqual([]);
  });

  it.each(["a person", "nobody"])("is a record in an open Task of %s", async (whose) => {
    const { task } = await working();
    await merge(task);
    await database.db.update(tasks).set({ status: "todo", assigneeId: whose === "nobody" ? null : workspace.ownerId }).where(eq(tasks.id, task.id));
    await announce();
    const [line] = await live(task);
    expect(line).toMatchObject({ content: LINE, senderId: workspace.ownerId, wakeDepth: 0 });
    expect(line!.metadata).not.toHaveProperty("wakes_assignee");
    expect(await owedNow(line!.id)).toEqual([]);
  });

  it("is not said of a pull request whose commit is not the one released, or was said with its head", async () => {
    const other = await working();
    await merge(other.task, { merge_commit: "c".repeat(40) });
    const fallback = await working();
    // GitHub named no merge commit, and the head happens to be what the build lists.
    await merge(fallback.task, { merge_commit: undefined, head: MERGED });
    expect(await announce()).toEqual([]);
    expect(await live(other.task)).toEqual([]);
    expect(await live(fallback.task)).toEqual([]);
  });
});
