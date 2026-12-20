import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import { parseWith, serverFrameSchema } from "@pier/shared/core";
import type { PrFeedbackDto, PrStatusDto, TaskDto, TaskPrWatchRequestFrame } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, messages } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { findNeeds } from "../runs/wake.ts";
import { feedbackResults } from "./prFeedback.ts";
import { recordPrResults, watchOnce } from "./prWatch.ts";
import type { TaskPrs } from "./taskPrs.ts";

const HEAD = "6f5f4fcda4db89448210efc1062507ffba82c277";
const URL = "https://github.com/ada/keel/pull/7";

const pr = (feedback: PrFeedbackDto[], overrides: Partial<PrStatusDto> = {}): PrStatusDto => ({
  repo: "ada/keel",
  number: 7,
  url: URL,
  state: "open",
  head: HEAD,
  feedback,
  ...overrides,
});
const comment = (id: number, body: string, overrides: Partial<PrFeedbackDto> = {}): PrFeedbackDto => ({
  id: `comment:${id}`,
  url: `${URL}#issuecomment-${id}`,
  author: "ada",
  action: "commented",
  created_at: "2026-12-10T15:00:00Z",
  body,
  ...overrides,
});
const review = (id: number, overrides: Partial<PrFeedbackDto>): PrFeedbackDto => comment(id, "", { id: `review:${id}`, action: "reviewed", ...overrides });
const inline = (body: string, signed?: string) => ({ path: "src/a.ts", line: 12, url: `${URL}#discussion_r1`, body, ...(signed === undefined ? {} : { signed }) });

describe("the owner's words on a pull request", () => {
  const signers = new Set(["keel-bot", "old-name"]);
  const keys = (feedback: PrFeedbackDto[]) => feedbackResults(pr(feedback), "ada/keel#7", signers).map((each) => each.key);

  it("are said by GitHub's id, and an agent's, signed with a handle it has or had, are not", () => {
    expect(keys([comment(1, "Rename X to Y."), comment(2, "Done. `keel-bot`", { signed: "keel-bot" }), comment(3, "Done.\n\n`@old-name`", { signed: "OLD-NAME" })])).toEqual([
      "feedback:comment:1",
    ]);
    // A handle no agent has is no signature of an agent's.
    expect(keys([comment(4, "Ask `bob`.", { signed: "bob" })])).toEqual(["feedback:comment:4"]);
  });

  it("leave out a review that is an agent's, or only holds an agent's inline replies, and keep the owner's inline comments", () => {
    expect(keys([review(5, { body: "Looks right. `keel-bot`", signed: "keel-bot", inline: [inline("Why this?")] })])).toEqual([]);
    expect(keys([review(6, { inline: [inline("Fixed in abc1234. `keel-bot`", "keel-bot")] })])).toEqual([]);
    const [mixed] = feedbackResults(pr([review(7, { inline: [inline("Fixed. `keel-bot`", "keel-bot"), inline("Call it `count`.")] })]), "ada/keel#7", signers);
    expect(mixed?.content).toContain("> > Call it `count`.");
    expect(mixed?.content).not.toContain("Fixed.");
    // An approval says something without a word.
    expect(keys([review(8, { action: "approved" })])).toEqual(["feedback:review:8"]);
  });

  it("are quoted, with where an inline comment is and what was cut", () => {
    const [quote] = feedbackResults(
      pr([
        comment(9, "", {
          id: "review:9",
          action: "changes_requested",
          body: "Two things.\n# not a heading",
          cut: true,
          inline: [{ ...inline("A long one"), path: "src/`b`.ts", cut: true }, { ...inline(""), cut: true }],
          more: 3,
        }),
      ]),
      "ada/keel#7",
      signers,
    );
    expect(quote?.content).toBe(
      [
        `ada/keel#7: ada requested changes on GitHub (${URL}#issuecomment-9):`,
        "> Two things.",
        "> # not a heading…",
        `> On \`src/b.ts\` line 12 (${URL}#discussion_r1):`,
        "> > A long one…",
        `> On \`src/a.ts\` line 12 (${URL}#discussion_r1):`,
        "> > (Too long to carry here: read it at the link.)",
        "> And 3 more inline comments: read them at the link.",
        "(Agents write with this GitHub account too, and one that left out its handle in backticks reads as the owner. This approves nothing: what needs the owner's yes still needs it in Pier.)",
      ].join("\n"),
    );
  });
});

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
const asked = (): Date => new Date((clock += 60_000));

let workspace: Workspace;
beforeEach(async () => {
  workspace = await inTx(seedWorkspace);
});

/** A turn of the Task's session was shown its workroom so far and ended well: reading alone settles nothing (T-1136). */
async function turnGiven(task: TaskDto): Promise<void> {
  const shown = (await database.db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, task.workroom_conversation_id))).map(
    ({ id }) => ({ id, delivery: 0 }),
  );
  await inTx((tx) => acknowledgeDeliveries(tx, workspace.agentId, { [task.workroom_conversation_id]: { delivered: shown.length, shown } }, { markRead: true }));
}

async function waitingTask(depth = 0) {
  const task = (await api.createTask(workspace.owner, { title: "Watch the pull request", assignee: workspace.agent.handle })).body.task;
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id, wakeDepth: depth }));
  const worktree = { repo_path: "/Users/alice/space/keel", path: `/Users/alice/.pier/worktrees/${task.ref}/keel`, branch: `pier/${task.ref}` };
  expect((await api.recordWorkspace(run.asRun, task.ref, worktree)).status).toBe(200);
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: workspace.owner.handle, waiting_note: "May I merge PR #7?" })).status).toBe(200);
  await turnGiven(task);
  return task;
}

const record = (task: TaskDto, prs: PrStatusDto[]) => recordPrResults(database.db, { taskId: task.id, prs, askedAt: asked(), wakeDepthLimit: 4 });

async function said(task: TaskDto) {
  const rows = await database.db
    .select({ content: messages.content, metadata: messages.metadata, wakeDepth: messages.wakeDepth })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`(${messages.metadata} -> 'pr_result') IS NOT NULL`))
    .orderBy(asc(messages.convSeq));
  return rows.map((row) => ({
    key: (row.metadata.pr_result as { key: string }).key,
    content: row.content,
    wakes: [row.metadata.wakes_assignee === true ? "assignee" : undefined, row.metadata.self_wake === true ? "now" : undefined].filter(Boolean),
    depth: row.wakeDepth,
  }));
}
const needsIn = async (task: TaskDto) =>
  (await findNeeds(database.db, 4)).filter((need) => need.agentId === workspace.agentId && need.conversationId === task.workroom_conversation_id);

describe("what the owner writes on a Task's pull request", () => {
  it("wakes the agent at once while the Task waits for the owner, once each however often read or edited, and the question stays", async () => {
    const task = await waitingTask();
    const passed = { signature: "pass", total: 3, failed: [] };
    await record(task, [pr([comment(11, "Please rename X to Y.")], { checks: passed })]);
    const first = await said(task);
    expect(first.map((each) => [each.key, each.wakes, each.depth])).toEqual([
      ["watching", [], 1],
      [`checks:${HEAD}:pass`, ["assignee"], 1],
      ["feedback:comment:11", ["assignee", "now"], 1],
    ]);
    expect(first.at(-1)?.content).toBe(`ada/keel#7: ada commented on GitHub (${URL}#issuecomment-11):\n> Please rename X to Y.\n(Agents write with this GitHub account too, and one that left out its handle in backticks reads as the owner. This approves nothing: what needs the owner's yes still needs it in Pier.)`);
    expect(await needsIn(task)).toHaveLength(1);

    // Given to a turn, and edited since: nothing more.
    await turnGiven(task);
    expect(await record(task, [pr([comment(11, "Please rename X to Z.")])])).toBeUndefined();
    expect(await needsIn(task)).toEqual([]);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "waiting", waiting_on: "approval", waiting_note: "May I merge PR #7?" });
  });

  it("says nothing of what an agent signed, by the handle it has or had", async () => {
    const task = await waitingTask();
    await database.db.update(actors).set({ formerHandles: ["first-name"] }).where(eq(actors.id, workspace.agentId));
    const mine = workspace.agent.handle;
    await record(task, [pr([comment(12, `Fixed. \`${mine}\``, { signed: mine }), comment(13, "Fixed. `first-name`", { signed: "first-name" })])]);
    expect((await said(task)).map((each) => each.key)).toEqual(["watching"]);
    expect(await needsIn(task)).toEqual([]);
  });

  it("is only said at the limit of hops for changes to Tasks", async () => {
    const task = await waitingTask(15);
    expect(await record(task, [pr([comment(14, "One more thing.")])])).toEqual({ workroomId: task.workroom_conversation_id, wakes: false });
    expect((await said(task)).at(-1)).toMatchObject({ key: "feedback:comment:14", wakes: ["assignee"], depth: 16 });
    expect(await needsIn(task)).toEqual([]);
  });

  it("tells the daemon which it has said and whose signatures leave a text out, so it carries only the rest", async () => {
    const task = await waitingTask();
    await database.db.update(actors).set({ formerHandles: ["first-name"] }).where(eq(actors.id, workspace.agentId));
    await record(task, [pr([comment(21, "First."), comment(22, "Second.")])]);
    const requests: Omit<TaskPrWatchRequestFrame, "type" | "request_id">[] = [];
    const taskPrs: TaskPrs = {
      ask: () => Promise.reject(new Error("not asked here")),
      canAsk: () => true,
      watch: async (_runnerId, request) => {
        requests.push(request);
        return { type: "task:pr_watch", request_id: "w", tasks: [] };
      },
      canWatch: () => true,
      ready: () => {},
      answered: () => {},
      disconnected: () => {},
    };
    await watchOnce({ db: database.db, taskPrs, wakeDepthLimit: 4, now: asked, onWritten: () => {} });
    const request = requests.find((each) => each.tasks.some((one) => one.task_ref === task.ref));
    expect(request?.tasks.find((each) => each.task_ref === task.ref)?.said_feedback).toEqual(["comment:22", "comment:21"]);
    expect(request?.signers).toEqual(expect.arrayContaining([workspace.agent.handle, "first-name"]));
    expect(request?.signers).not.toContain(workspace.owner.handle);
    expect(parseWith(serverFrameSchema, { type: "task:pr_watch_request", request_id: "w-1", ...request }).ok).toBe(true);
  });
});
