import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { desc, eq } from "drizzle-orm";

import { daemonFrameSchema, parseWith, serverFrameSchema } from "@pier/shared/core";
import type { PrNotMergedResponse, ServerFrame, TaskDto, TaskMergedPrDto, TaskPrsFrame, TaskPullRequestDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { conversations, messages, runners, tasks, taskWorkspaces } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  messagesOf,
  seedWorkspace,
  setRunStatus,
  startRun,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import type { RuntimeRelease } from "../release.ts";
import { readChange } from "./taskChange.ts";
import { createTaskPrs, type TaskPrs } from "./taskPrs.ts";
import { workspacesToSettle } from "./workspaces.ts";

/** The pull request of T-12 that was open when T-12 was closed (#dev:77). */
const pr33 = (overrides: Partial<TaskPullRequestDto> = {}): TaskPullRequestDto => ({
  repo: "rubycatco/pier",
  number: 33,
  url: "https://github.com/rubycatco/pier/pull/33",
  draft: false,
  mergeable: "CONFLICTING",
  head_ref: "pier/T-12",
  matched_by: "branch",
  ...overrides,
});

type Asked = Parameters<TaskPrs["ask"]>[1];
type Answer = Omit<TaskPrsFrame, "type" | "request_id"> | Error;

/** A daemon as the server sees it: whether it is there, whether it can read pull requests, and what it answers. */
const daemon: {
  online: boolean;
  /** Whether every daemon reads pull requests, or whether each does by its runner. */
  able: boolean | ((runnerId: string) => boolean);
  /** What every daemon answers, or what each answers by its runner. */
  answer: Answer | ((runnerId: string) => Answer);
  asked: { runnerId: string; request: Asked }[];
} = { online: true, able: true, answer: { open_prs: [], merged_prs: [] }, asked: [] };
const fakeTaskPrs: TaskPrs = {
  async ask(runnerId, request) {
    daemon.asked.push({ runnerId, request });
    const answer = typeof daemon.answer === "function" ? daemon.answer(runnerId) : daemon.answer;
    if (answer instanceof Error) throw answer;
    return { type: "task:prs", request_id: "r", ...answer };
  },
  canAsk: (runnerId) => (daemon.online ? (typeof daemon.able === "function" ? daemon.able(runnerId) : daemon.able) : undefined),
  watch: () => Promise.reject(new Error("not asked here")),
  canWatch: () => false,
  ready: () => {},
  answered: () => {},
  disconnected: () => {},
};

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs: fakeTaskPrs }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(() => {
  Object.assign(daemon, { online: true, able: true, answer: { open_prs: [], merged_prs: [] }, asked: [] });
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const events = async (task: TaskDto) => (await messagesOf(database.db, task.workroom_conversation_id)).map((message) => message.content);

/** A Task the agent works on in a worktree of `~/space/pier`, on its own branch, with a live Run of its own. */
async function taskInWorktree(workspace: Workspace) {
  const made = await api.createTask(workspace.owner, { title: "@ completion", assignee: workspace.agent.handle });
  const task = made.body.task;
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  const worktree = { repo_path: "/Users/luo/space/pier", path: `/Users/luo/.pier/worktrees/${task.ref}/pier`, branch: `pier/${task.ref}` };
  expect((await api.recordWorkspace(run.asRun, task.ref, worktree)).status).toBe(200);
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  return { task, run, worktree };
}

describe("a Task whose pull request is open", () => {
  it("is not done, from its own session, `update --status done` or the board, and says which pull request waits", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run, worktree } = await taskInWorktree(workspace);
    // Another Task waits for this one.
    const later = (await api.createTask(workspace.owner, { title: "After it", assignee: workspace.agent.handle, depends_on: [task.ref] })).body.task;
    daemon.answer = { open_prs: [pr33({ head_ref: `pier/${task.ref}` })] };

    // A long conclusion, as agents write them: only its links are sent on.
    const result = `Done. ${"Explained at length. ".repeat(40)}PR: ${pr33().url}, see also ${pr33().url} and https://github.com/rubycatco/pier/issues/4`;
    for (const [caller, body] of [
      [run.asRun, { status: "done", result }],
      [workspace.agent, { status: "done" }],
      [workspace.owner, { status: "done" }],
    ] as const) {
      const refused = await api.updateTask(caller, task.ref, body);
      expect(refused.status).toBe(409);
      expect(refused.error?.code).toBe("PR_NOT_MERGED");
      const said = refused.body as unknown as PrNotMergedResponse;
      expect(said.open_prs.map((pr) => pr.number)).toEqual([33]);
      expect(said.error.message).toContain(`${task.ref} is not done: its pull request is not merged yet:`);
      expect(said.error.message).toContain("rubycatco/pier#33 (open, has conflicts) https://github.com/rubycatco/pier/pull/33");
      expect(said.error.message).toContain(`pier task block ${task.ref} --on approval --reason "May I merge PR #33 (https://github.com/rubycatco/pier/pull/33)? Approve and I merge it." --approve-option "Merge now" --decline-option "Not yet"`);
    }
    // The daemon holding the worktree was asked about its branch, and about the link in the conclusion.
    expect(daemon.asked[0]).toEqual({
      runnerId: workspace.runnerId,
      request: { task_ref: task.ref, workspaces: [{ repo_path: worktree.repo_path, branch: worktree.branch }], links: [pr33().url], since: task.created_at },
    });
    // What the daemon is sent is a frame it reads.
    expect(parseWith(serverFrameSchema, { type: "task:prs_request", request_id: "r-1", ...daemon.asked[0]!.request }).ok).toBe(true);

    // Nothing changed: the Task is at work, its worktree is not given up, and what waits for it still waits.
    const now = (await api.task(workspace.owner, task.ref)).body.task;
    expect(now.status).toBe("in_progress");
    expect(now.result).toBeNull();
    expect(now.workspaces).toEqual([{ ...worktree, computer: `laptop-${workspace.owner.handle}` }]);
    expect((await events(task)).some((content) => content.includes("→ done"))).toBe(false);
    await setRunStatus(database.db, run.id, "stopped");
    expect(await workspacesToSettle(database.db, [workspace.runnerId])).toEqual([]);
    expect((await api.updateTask(workspace.agent, later.ref, { status: "in_progress" })).error?.code).toBe("TASK_BLOCKED");

    // Merged: the same request goes through.
    daemon.answer = { open_prs: [] };
    const done = await api.updateTask(workspace.owner, task.ref, { status: "done", result: "Merged as #33." });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.task.status).toBe("done");
    expect((await api.updateTask(workspace.agent, later.ref, { status: "in_progress" })).status).toBe(200);
  });

  it("names every open one, a draft among them", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [pr33({ mergeable: "MERGEABLE" }), pr33({ repo: "botiverse/oar", number: 7, url: "https://github.com/botiverse/oar/pull/7", draft: true, mergeable: null, matched_by: "trailer" })] };
    const refused = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect(refused.error?.code).toBe("PR_NOT_MERGED");
    const message = (refused.body as unknown as PrNotMergedResponse).error.message;
    expect(message).toContain("its pull requests are not merged yet:");
    expect(message).toContain("rubycatco/pier#33 (open, mergeable)");
    expect(message).toContain("botiverse/oar#7 (draft) https://github.com/botiverse/oar/pull/7");
    // The command it offers asks for all of them in one line, each with its link.
    expect(message).toContain(
      `--reason "May I merge PR #33 (https://github.com/rubycatco/pier/pull/33) and PR #7 (https://github.com/botiverse/oar/pull/7)? Approve and I merge them."`,
    );
  });

  it("is canceled without asking, whatever its pull requests", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [pr33()] };
    expect((await api.updateTask(run.asRun, task.ref, { status: "canceled" })).status).toBe(200);
    expect(daemon.asked).toEqual([]);
  });
});

describe("a Task whose pull requests cannot be read", () => {
  it("is not done while the daemon holding its worktree is away or cannot ask GitHub, and nothing changes", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);

    daemon.online = false;
    let refused = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect([refused.status, refused.error?.code]).toEqual([409, "PR_CHECK_FAILED"]);
    expect(refused.error?.message).toContain(`which holds ${task.ref}'s worktree, is not ready`);
    expect(refused.error?.message).toContain("try again");
    expect(daemon.asked).toEqual([]);

    daemon.online = true;
    daemon.answer = { open_prs: [], error: "gh said: To get started with GitHub CLI, please run:  gh auth login" };
    refused = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect([refused.status, refused.error?.code]).toEqual([409, "PR_CHECK_FAILED"]);
    expect(refused.error?.message).toContain("gh auth login");

    daemon.answer = new Error("its daemon did not answer in time");
    refused = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect([refused.status, refused.error?.code]).toEqual([409, "PR_CHECK_FAILED"]);
    expect(refused.error?.message).toContain("did not answer in time");

    expect((await api.task(workspace.owner, task.ref)).body.task.status).toBe("in_progress");
  });

  it("is not done while its daemon has just connected and has yet to say whether it reads them", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    const asked: ServerFrame[] = [];
    const prs: TaskPrs = createTaskPrs({
      send: (runnerId, frame) => {
        asked.push(frame);
        if (frame.type === "task:prs_request") queueMicrotask(() => prs.answered(runnerId, { type: "task:prs", request_id: frame.request_id, open_prs: [], merged_prs: [] }));
        return true;
      },
      isRunnerOnline: () => true,
    });
    const connecting = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs: prs }));

    const refused = await connecting.updateTask(run.asRun, task.ref, { status: "done" });
    expect([refused.status, refused.error?.code]).toEqual([409, "PR_CHECK_FAILED"]);
    expect(asked).toEqual([]);

    prs.ready(workspace.runnerId, ["task_prs"]);
    expect((await connecting.updateTask(run.asRun, task.ref, { status: "done" })).status).toBe(200);
    expect(asked).toHaveLength(1);
    expect((await events(task)).at(-1)).toBe("in progress → done");
  });

  it("is done when its daemon predates the check, and its record says the pull requests were not checked", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    daemon.able = false;
    const done = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(daemon.asked).toEqual([]);
    expect((await events(task)).at(-1)).toContain("its pull requests were not checked: the daemon on");
  });
});

/** A pull request of the Task's found merged (T-108). */
const merged = (number: number, overrides: Partial<TaskMergedPrDto> = {}): TaskMergedPrDto => ({
  repo: "rubycatco/pier",
  number,
  url: `https://github.com/rubycatco/pier/pull/${number}`,
  merge_commit: `${number}`.padStart(7, "0").padEnd(40, "e"),
  ...overrides,
});

describe("a Task whose pull requests are merged", () => {
  it("keeps them once done, says so in its record, keeps them when reopened and adds those merged since", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    expect((await api.task(workspace.owner, task.ref)).body.task.merged_prs).toEqual([]);
    daemon.answer = { open_prs: [], merged_prs: [merged(117), merged(113)] };

    const done = await api.updateTask(run.asRun, task.ref, { status: "done", result: "Merged." });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // By repository and number, whatever order the daemon said them in.
    expect(done.body.task.merged_prs).toEqual([merged(113), merged(117)]);
    expect((await events(task)).at(-1)).toContain(`merged: rubycatco/pier#113 (0000113), rubycatco/pier#117 (0000117)`);
    expect((await events(task)).at(-1)).not.toContain("not all recorded");

    // Reopened, they stay: they are its work all the same.
    expect((await api.updateTask(workspace.owner, task.ref, { status: "todo" })).body.task.merged_prs).toHaveLength(2);
    expect((await api.updateTask(workspace.owner, task.ref, { status: "in_progress" })).status).toBe(200);
    // Done again: one more is merged; one from before is not found this time and is kept all the same.
    daemon.answer = { open_prs: [], merged_prs: [merged(117), merged(120, { repo: "botiverse/oar", url: "https://github.com/botiverse/oar/pull/120" })] };
    const again = await api.updateTask(workspace.owner, task.ref, { status: "done" });
    expect(again.body.task.merged_prs?.map((pr) => `${pr.repo}#${pr.number}`)).toEqual(["botiverse/oar#120", "rubycatco/pier#113", "rubycatco/pier#117"]);
    const record = (await events(task)).at(-1)!;
    expect(record).toContain("merged: botiverse/oar#120 (0000120)");
    expect(record).not.toContain("#117");
    // In the list of Tasks too.
    expect((await api.tasks(workspace.owner, "?status=done")).body.tasks.find((each) => each.ref === task.ref)?.merged_prs).toHaveLength(3);
  });

  it("are not kept when the daemon predates them, and the record says why; the Task is done all the same", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [] };
    const done = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.task.merged_prs).toEqual([]);
    expect((await events(task)).at(-1)).toContain("its merged pull requests were not all recorded: the daemon on");
    expect((await events(task)).at(-1)).toContain("is too old to read merged ones");
  });

  it("are kept as far as they were read, and the record says what was missing", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [], merged_prs: [merged(33)], merged_error: "git could not fetch main of rubycatco/pier: Could not resolve host" };
    const done = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect(done.body.task.merged_prs).toEqual([merged(33)]);
    expect((await events(task)).at(-1)).toContain("could not read all merged ones: git could not fetch main of rubycatco/pier: Could not resolve host");
  });

  it("are kept from one machine when the other's daemon predates the check altogether", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    const [second] = await database.db
      .insert(runners)
      .values({ name: "desktop", kind: "local_daemon", tokenHash: `unused-merged-${task.ref}`, ownerActorId: workspace.ownerId })
      .returning({ id: runners.id });
    await database.db.insert(taskWorkspaces).values({
      taskId: task.id,
      runnerId: second!.id,
      repoPath: "/Users/luo/space/oar",
      path: `/Users/luo/.pier/worktrees/${task.ref}/oar`,
      branch: `pier/${task.ref}`,
      madeBy: workspace.agentId,
    });
    daemon.able = (runnerId) => runnerId === workspace.runnerId;
    daemon.answer = { open_prs: [], merged_prs: [merged(117)] };

    const done = await api.updateTask(run.asRun, task.ref, { status: "done" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.task.merged_prs).toEqual([merged(117)]);
    const [record] = await database.db
      .select({ content: messages.content, metadata: messages.metadata })
      .from(messages)
      .where(eq(messages.conversationId, task.workroom_conversation_id))
      .orderBy(desc(messages.convSeq))
      .limit(1);
    expect(record!.content).toContain("its pull requests were not checked: the daemon on desktop");
    expect(record!.content).toContain("merged: rubycatco/pier#117 (0000117)");
    // What the Board's trends count, whatever else the sentence says before it.
    expect(readChange(record!).merged).toEqual(["rubycatco/pier#117"]);
  });

  it("come in a frame that a daemon from before them still sends", () => {
    const frame = { type: "task:prs", request_id: "r-1", open_prs: [] };
    expect(parseWith(daemonFrameSchema, frame).ok).toBe(true);
    const reported = { ...frame, merged_prs: [merged(117)], merged_error: "partly" };
    expect(parseWith(daemonFrameSchema, { ...reported, merged_prs: [merged(117, { deployed: true })] })).toEqual({
      ok: true,
      value: reported,
    });
    expect(parseWith(daemonFrameSchema, { ...frame, merged_prs: [merged(117, { merge_commit: "not a commit" })] }).ok).toBe(false);
  });
});

describe("a Task with worktrees on two machines", () => {
  it("is not done when one daemon finds its pull request merged and the other does not answer: everything stays", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run, worktree } = await taskInWorktree(workspace);
    // The same Task also works in a repository on a second machine of the owner's.
    const [second] = await database.db
      .insert(runners)
      .values({ name: "desktop", kind: "local_daemon", tokenHash: `unused-${task.ref}`, ownerActorId: workspace.ownerId })
      .returning({ id: runners.id });
    const elsewhere = { repo_path: "/Users/luo/space/oar", path: `/Users/luo/.pier/worktrees/${task.ref}/oar`, branch: `pier/${task.ref}` };
    await database.db.insert(taskWorkspaces).values({ taskId: task.id, runnerId: second!.id, repoPath: elsewhere.repo_path, path: elsewhere.path, branch: elsewhere.branch, madeBy: workspace.agentId });
    const later = (await api.createTask(workspace.owner, { title: "After it", assignee: workspace.agent.handle, depends_on: [task.ref] })).body.task;
    // A finds #33 merged, so nothing open; B never answers.
    daemon.answer = (runnerId) => (runnerId === workspace.runnerId ? { open_prs: [] } : new Error("its daemon did not answer in time"));

    const refused = await api.updateTask(run.asRun, task.ref, { status: "done", result: `Merged: ${pr33().url}` });
    expect([refused.status, refused.error?.code]).toEqual([409, "PR_CHECK_FAILED"]);
    expect(refused.error?.message).toContain("did not answer in time");
    // Both machines were asked, each about its own worktree.
    expect(daemon.asked.map((each) => [each.runnerId, each.request.workspaces])).toEqual(
      expect.arrayContaining([
        [workspace.runnerId, [{ repo_path: worktree.repo_path, branch: worktree.branch }]],
        [second!.id, [{ repo_path: elsewhere.repo_path, branch: elsewhere.branch }]],
      ]),
    );
    const now = (await api.task(workspace.owner, task.ref)).body.task;
    expect(now.status).toBe("in_progress");
    expect(now.workspaces).toHaveLength(2);
    await setRunStatus(database.db, run.id, "stopped");
    expect(await workspacesToSettle(database.db, [workspace.runnerId])).toEqual([]);
    expect(await workspacesToSettle(database.db, [second!.id])).toEqual([]);
    expect((await api.updateTask(workspace.agent, later.ref, { status: "in_progress" })).error?.code).toBe("TASK_BLOCKED");
  });
});

describe("a request that may not make the Task done", () => {
  it("is refused as before, and no daemon is asked on its behalf", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task } = await taskInWorktree(workspace);
    const other = await inTx(seedWorkspace);
    // Another agent, which can see the Task (it has no Home) but does not have it.
    const theirs = await api.updateTask(other.agent, task.ref, { status: "done" });
    expect([theirs.status, theirs.error?.code]).toEqual([409, "TASK_CONFLICT"]);
    // A Task that cannot become done from where it is.
    const fresh = (await api.createTask(workspace.owner, { title: "Not started" })).body.task;
    expect((await api.updateTask(workspace.owner, fresh.ref, { status: "done" })).error?.code).toBe("TASK_CONFLICT");
    expect(daemon.asked).toEqual([]);
  });
});

describe("a Task without a worktree", () => {
  it("is done as before, and no daemon is asked", async () => {
    const workspace = await inTx(seedWorkspace);
    const task = (await api.createTask(workspace.owner, { title: "Read up on it", assignee: workspace.agent.handle })).body.task;
    daemon.online = false;
    expect((await api.updateTask(workspace.agent, task.ref, { status: "in_progress" })).status).toBe(200);
    const done = await api.updateTask(workspace.agent, task.ref, { status: "done", result: `See ${pr33().url}` });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(daemon.asked).toEqual([]);
    expect((await events(task)).at(-1)).not.toContain("pull requests");
  });
});

describe("asking a daemon", () => {
  const sent: { runnerId: string; frame: ServerFrame }[] = [];
  const online = new Set(["machine"]);
  const make = (timeoutMs = 1_000) =>
    createTaskPrs({
      send: (runnerId, frame) => {
        if (!online.has(runnerId)) return false;
        sent.push({ runnerId, frame });
        return true;
      },
      isRunnerOnline: (runnerId) => online.has(runnerId),
      timeoutMs,
    });
  const request = { task_ref: "T-12", workspaces: [{ repo_path: "/r", branch: "pier/T-12" }], links: [] };
  const requestId = () => (sent.at(-1)!.frame as Extract<ServerFrame, { type: "task:prs_request" }>).request_id;

  it("can ask a connected daemon that says it reads pull requests, and takes the answer only from it", async () => {
    sent.length = 0;
    const prs = make();
    // Connected, and has yet to say what it can be asked: no more known of it than of one that is not there.
    expect(prs.canAsk("machine")).toBeUndefined();
    expect(prs.canAsk("elsewhere")).toBeUndefined();
    prs.ready("machine", ["task_prs"]);
    expect(prs.canAsk("machine")).toBe(true);

    const answer = prs.ask("machine", request);
    expect(sent.at(-1)).toEqual({ runnerId: "machine", frame: { type: "task:prs_request", request_id: requestId(), ...request } });
    prs.answered("elsewhere", { type: "task:prs", request_id: requestId(), open_prs: [pr33()] });
    prs.answered("machine", { type: "task:prs", request_id: requestId(), open_prs: [] });
    expect((await answer).open_prs).toEqual([]);

    // A daemon that reconnects without saying it can is not asked.
    prs.ready("machine", undefined);
    expect(prs.canAsk("machine")).toBe(false);
  });

  it("gives up when the daemon disconnects, is not there, or does not answer in time", async () => {
    const prs = make(50);
    prs.ready("machine", ["task_prs"]);
    const dropped = prs.ask("machine", request);
    prs.disconnected("machine");
    await expect(dropped).rejects.toThrow("disconnected");
    // Connected again: what the connection before it could do says nothing of this one.
    expect(prs.canAsk("machine")).toBeUndefined();
    await expect(prs.ask("elsewhere", request)).rejects.toThrow("not connected");
    await expect(prs.ask("machine", request)).rejects.toThrow("in time");
  });
});

const releaseWith = (pullRequests: RuntimeRelease["pull_requests"], repo?: string): RuntimeRelease => {
  const commit = pullRequests.at(-1)?.commit ?? "a".repeat(40);
  return {
    build: { version: `0.0.0-${commit}`, commit, built_at: "2026-12-08T10:00:00.000Z" },
    ...(repo === undefined ? {} : { repo }),
    previous_commit: null,
    added_pr_count: pullRequests.length,
    pull_requests: pullRequests,
    checkpoints: {},
  };
};

describe("matching a Task's merged pull requests against the server's release manifest (T-109)", () => {

  it("omits deployed status and answers no undeployed Tasks when the server lacks a manifest or a manifest repo", async () => {
    await emptyDatabase(database.db);
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [], merged_prs: [merged(118)] };
    expect((await api.updateTask(run.asRun, task.ref, { status: "done" })).status).toBe(200);

    // Default test server has no release manifest (`release: undefined`).
    const withoutManifest = await api.tasks(workspace.owner, "?status=done");
    expect(withoutManifest.body.release_tracked).toBe(false);
    expect(withoutManifest.body.tasks[0]?.merged_prs).toEqual([merged(118)]);
    expect((await api.tasks(workspace.owner, "?status=done&undeployed=true")).body).toEqual({
      tasks: [],
      truncated: false,
      release_tracked: false,
    });

    // An older manifest without `repo` also cannot judge pull requests.
    const legacyApi = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        taskPrs: fakeTaskPrs,
        release: releaseWith([{ number: 118, commit: merged(118).merge_commit, notes: [] }]),
      }),
    );
    expect((await legacyApi.task(workspace.owner, task.ref)).body.task.merged_prs).toEqual([merged(118)]);
    expect((await legacyApi.tasks(workspace.owner, "?status=done&undeployed=true")).body).toEqual({
      tasks: [],
      truncated: false,
      release_tracked: false,
    });
  });

  it("annotates Pier PRs, ignores external repos, updates across rollbacks and reopens, and scopes undeployed queries by visibility", async () => {
    await emptyDatabase(database.db);
    const workspace = await inTx(seedWorkspace);
    const outsider = await inTx((tx) => createActor(tx, "human"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));

    const v22 = releaseWith(
      [{ number: 113, commit: merged(113).merge_commit, notes: [] }],
      "rubycatco/pier",
    );
    const v23 = releaseWith(
      [
        { number: 113, commit: merged(113).merge_commit, notes: [] },
        { number: 117, commit: merged(117).merge_commit, notes: [] },
        { number: 118, commit: merged(118).merge_commit, notes: [] },
      ],
      "rubycatco/pier",
    );
    const v22Client = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs: fakeTaskPrs, release: v22 }));
    const v23Client = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs: fakeTaskPrs, release: v23 }));

    // 1. Partial deployment (#113 on v22, #117 not yet) + external repo PR (web-fly#113, same number as Pier's #113!).
    const partial = await taskInWorktree(workspace);
    const externalPr = merged(113, {
      repo: "rubycatco/web-fly",
      url: "https://github.com/rubycatco/web-fly/pull/113",
      merge_commit: "f".repeat(40),
    });
    daemon.answer = { open_prs: [], merged_prs: [merged(113), merged(117), externalPr] };
    const partialDone = await v22Client.updateTask(partial.run.asRun, partial.task.ref, { status: "done" });
    expect(partialDone.status).toBe(200);
    expect(partialDone.body.task.merged_prs).toEqual([
      { ...merged(113), deployed: true },
      { ...merged(117), deployed: false },
      externalPr,
    ]);

    // External-only Task: Pier does not know web-fly's deployment, so nothing is marked undeployed.
    const externalOnly = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [], merged_prs: [externalPr] };
    expect((await v22Client.updateTask(externalOnly.run.asRun, externalOnly.task.ref, { status: "done" })).status).toBe(200);

    // Two visible done Tasks sharing the same undeployed PR (#118), plus one hidden done Task in a private channel (#119).
    const sharedOne = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [], merged_prs: [merged(118)] };
    expect((await v22Client.updateTask(sharedOne.run.asRun, sharedOne.task.ref, { status: "done" })).status).toBe(200);

    const sharedTwo = await taskInWorktree(workspace);
    daemon.answer = { open_prs: [], merged_prs: [merged(118, { repo: "RubyCatCo/Pier" })] };
    expect((await v22Client.updateTask(sharedTwo.run.asRun, sharedTwo.task.ref, { status: "done" })).status).toBe(200);

    const hiddenTask = (await v22Client.createTask(workspace.owner, { title: "Private fix", home: `#${secret.name}` })).body.task;
    await database.db
      .update(tasks)
      .set({ status: "done", mergedPrs: [merged(119)] })
      .where(eq(tasks.id, hiddenTask.id));

    // Outsider sees the 3 public undeployed Tasks (partial + two sharing #118) and never the private one.
    const outsiderUndeployed = await v22Client.tasks(outsider, "?status=done&undeployed=true");
    expect(outsiderUndeployed.body.release_tracked).toBe(true);
    expect(outsiderUndeployed.body.tasks.map((t) => t.ref)).toEqual([
      sharedTwo.task.ref,
      sharedOne.task.ref,
      partial.task.ref,
    ]);
    // Owner is in the private channel and sees `hiddenTask` too.
    expect((await v22Client.tasks(workspace.owner, "?status=done&undeployed=true")).body.tasks.map((t) => t.ref)).toContain(hiddenTask.ref);

    // Reopening `sharedTwo` removes it from `status=done&undeployed=true`, while `status=all&undeployed=true` still includes it.
    expect((await v22Client.updateTask(workspace.owner, sharedTwo.task.ref, { status: "todo" })).status).toBe(200);
    expect((await v22Client.tasks(outsider, "?status=done&undeployed=true")).body.tasks.map((t) => t.ref)).toEqual([
      sharedOne.task.ref,
      partial.task.ref,
    ]);
    expect((await v22Client.tasks(outsider, "?status=all&undeployed=true")).body.tasks.map((t) => t.ref)).toContain(sharedTwo.task.ref);
    // Omitting `status` keeps the existing default of open Tasks only.
    expect((await v22Client.tasks(outsider, "?undeployed=true")).body.tasks.map((t) => t.ref)).toEqual([sharedTwo.task.ref]);

    // Forward deployment to v23 (#117 and #118 now in manifest) flips them to `deployed: true`, and rolling back to v22 flips them back.
    expect((await v23Client.tasks(outsider, "?status=done&undeployed=true")).body.tasks).toEqual([]);
    expect((await v23Client.task(outsider, sharedOne.task.ref)).body.task.merged_prs).toEqual([{ ...merged(118), deployed: true }]);
    expect((await v22Client.task(outsider, sharedOne.task.ref)).body.task.merged_prs).toEqual([{ ...merged(118), deployed: false }]);
  });

  it("filters by undeployed PRs in SQL before applying the page limit, finding an older Task behind >200 deployed ones", async () => {
    await emptyDatabase(database.db);
    const workspace = await inTx(seedWorkspace);
    const deployedPr = merged(100);
    const undeployedPr = merged(200);
    const release = releaseWith([{ number: 100, commit: deployedPr.merge_commit, notes: [] }], "rubycatco/pier");
    const releasedApi = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs: fakeTaskPrs, release }));

    // Insert 1 older undeployed done Task, followed by 205 newer deployed done Tasks.
    const oldestUndeployedRef = await inTx(async (tx) => {
      const workrooms = await tx
        .insert(conversations)
        .values(Array.from({ length: 206 }, () => ({ kind: "task" as const, parentConversationId: workspace.channelId })))
        .returning({ id: conversations.id });
      const [first] = await tx
        .insert(tasks)
        .values({
          workroomConversationId: workrooms[0]!.id,
          title: "Oldest undeployed",
          status: "done",
          mergedPrs: [undeployedPr],
          createdBy: workspace.ownerId,
        })
        .returning({ number: tasks.taskNumber });
      await tx.insert(tasks).values(
        workrooms.slice(1).map((workroom, index) => ({
          workroomConversationId: workroom.id,
          title: `Deployed ${index}`,
          status: "done" as const,
          mergedPrs: [deployedPr],
          createdBy: workspace.ownerId,
        })),
      );
      return `T-${first!.number}`;
    });

    const answer = await releasedApi.tasks(workspace.owner, "?status=done&undeployed=true&limit=200");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      truncated: false,
      release_tracked: true,
    });
    expect(answer.body.tasks.map((t) => t.ref)).toEqual([oldestUndeployedRef]);
  });
});
