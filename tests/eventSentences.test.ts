/**
 * The server records what happens to a Task, a wake, a Doc or a channel as a sentence, and reads some of them back
 * for the Board's trends (`tasks/taskFlow.ts`); the page reads them for its cards and pairs (T-1599). A sentence
 * reworded, or a new one, has to be read on both sides. So here the server writes each as it does for a request, and
 * both read the same event. Pull requests' sentences are in `prEvents.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TASK_TRANSITIONS, type MessageDto, type TaskDto, type TaskFlowChange, type TaskStatus } from "../packages/shared/src/protocol/index.ts";
import type { Database } from "../packages/server/src/db/client.ts";
import { closeWithMergedPrs, createActor, createPgliteDatabase, seedWorkspace, setRunStatus, startRun, type Workspace } from "../packages/server/src/db/testing.ts";
import { createApp } from "../packages/server/src/http/app.ts";
import { apiClient, type ApiClient } from "../packages/server/src/http/testing.ts";
import { recordFailure } from "../packages/server/src/runs/failures.ts";
import { endRun, keepForRetry } from "../packages/server/src/runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT } from "../packages/server/src/runs/wake.ts";
import { readEvent } from "../packages/server/src/tasks/taskFlow.ts";
import type { PrCheck, TaskPrs } from "../packages/server/src/tasks/taskPrs.ts";
import { workspaceSettled } from "../packages/server/src/tasks/workspaces.ts";
import { fireDueWakes } from "../packages/server/src/wakes/wakes.ts";
import { buildTimelineItems, describeActivityGroup, parseJoinEvent, type EventEntry } from "../packages/web/src/messages/activity.ts";

type Merged = Extract<PrCheck, { kind: "checked" }>["merged"];
/** What the daemon holding a Task's worktree says of its pull requests; `able` is false for one too old to say. */
const daemon: { able: boolean; merged: Merged; merged_error?: string | undefined } = { able: true, merged: [] };
const taskPrs: TaskPrs = {
  ask: () => Promise.resolve({ type: "task:prs", request_id: "r", open_prs: [], merged_prs: [...daemon.merged], ...(daemon.merged_error === undefined ? {} : { merged_error: daemon.merged_error }) }),
  canAsk: () => daemon.able,
  watch: () => Promise.reject(new Error("not asked here")),
  canWatch: () => false,
  ready: () => {},
  answered: () => {},
  disconnected: () => {},
};

let database: Database;
let api: ApiClient;
let world: Workspace;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs }));
  world = await database.db.transaction((tx) => seedWorkspace(tx, { owner: "alice", agent: "bob", channel: "dev" }));
  await database.db.transaction((tx) => createActor(tx, "agent", { handle: "kim", defaultRunnerId: world.runnerId, runtime: "claude" }));
});
afterAll(async () => {
  await database.close();
});

type Caller = Parameters<ApiClient["updateTask"]>[0];

/** The numbers differ with every run of these tests: only what they are numbers of is compared. */
const plain = (text: string): string => text.replace(/\bT-\d+/g, "T-n").replace(/\bD-\d+/g, "D-n").replace(/\bwakes? \d+/g, "wake n");

/** What a change says, short: its kind and what it is about. */
function serverSays(change: TaskFlowChange): string {
  switch (change.kind) {
    case "status":
      return `${change.from} → ${change.to}`;
    case "asked":
      return `asked ${change.whom ?? "nobody"} (${change.waiting_on}): ${change.note ?? ""}`;
    case "created":
      return `created for ${change.assignee ?? "nobody"}`;
    case "assigned":
      return `given to ${change.to ?? "nobody"}`;
    case "took":
      return `taken by ${change.who}`;
    case "needs":
    case "no_longer_needs":
      return `${change.kind} ${change.tasks.join(", ")}`;
    case "unblocked":
      return `unblocked by ${change.task}`;
    case "merged_recorded":
      return `merged ${change.prs}`;
    case "result":
    case "answered":
      return `${change.kind} ${change.text}`;
    case "decided":
      return change.decision;
    default:
      return change.kind;
  }
}

/** What the server reads in the event: each change it says, or that it is about no change to a Task. */
function onServer(content: string): string[] {
  const read = readEvent(content, {});
  expect(read.effects.filter((effect) => effect.kind === "unknown"), content).toEqual([]);
  return read.about ? read.changes.map((change) => plain(serverSays(change))) : ["no change to a Task"];
}

/** What the page makes of the event, among the messages it is with: each thing one of its readers found in it. */
function onPage(messages: readonly MessageDto[], event: MessageDto): string[] {
  // Drawn as the first new message, no event is left to the row of the one before it.
  const items = buildTimelineItems(messages, { newFrom: event.conv_seq, myHandle: "alice", tasksByRef: new Map() });
  const entries = items.flatMap((item) => (item.kind === "activity" ? [item.entry] : item.kind === "activity_group" ? item.entries : []));
  const entryOf = (seq: number | undefined) => entries.find((entry): entry is EventEntry => entry.kind === "event" && entry.message.conv_seq === seq);
  const entry = entryOf(event.conv_seq);
  if (entry === undefined) throw new Error(`The page draws no row for: ${event.content}`);
  const { wait, handoff, follow, failure, said } = entry;
  const ended = messages.flatMap((message) => {
    const before = entryOf(message.conv_seq);
    return [
      ...(before?.handoff?.ended?.seq === event.conv_seq ? [`ends the request (${before.handoff.ended.why})`] : []),
      ...(before?.follow?.ends ?? []).flatMap(({ task, outcome }) => (outcome?.seq === event.conv_seq ? [`ends ${task ?? "wake n"} (${outcome.kind})`] : [])),
      ...(before?.follow?.backs?.last.seq === event.conv_seq ? ["wake n came back"] : []),
    ];
  });
  const folded = describeActivityGroup([entry]);
  const joined = parseJoinEvent(event.content);
  return [
    ...(wait === undefined ? [] : [wait.action, ...(wait.transition === undefined ? [] : [`${wait.transition.from} → ${wait.transition.to}`])]),
    ...(handoff?.request === undefined ? [] : ["answers the request"]),
    ...(follow?.start === undefined ? [] : [follow.start.kind === "wake" ? `wake n set${follow.start.every === undefined ? "" : ` ${follow.start.every}`}` : `needs ${follow.start.tasks.join(", ")}`]),
    ...ended,
    ...(failure === undefined ? [] : [`run failed (${failure})`]),
    ...(said === undefined ? [] : [said]),
    ...(joined === undefined ? [] : [`${joined.handles.join(", ")} in ${joined.channel}`]),
    ...(wait !== undefined || said !== undefined || folded === "1 events" ? [] : [folded]),
  ].map(plain);
}

interface Read {
  readonly sentence: string;
  readonly server: string[];
  readonly page: string[];
}

/** The last event of a conversation, and what each side reads in it. */
async function lastOf(target: string): Promise<Read> {
  const { messages } = (await api.read(world.owner, target, "?limit=100")).body;
  const event = messages.findLast((message) => message.kind === "event");
  if (event === undefined) throw new Error(`No event in ${target}`);
  return { sentence: plain(event.content), server: onServer(event.content), page: onPage(messages, event) };
}

/** A Task of bob's at `status`, with his Run there, and a wake of his still to come when `waking`. */
async function taskAt(status: TaskStatus, { waking = false }: { readonly waking?: boolean } = {}) {
  const made = await api.createTask(world.owner, { title: "Move the importer", assignee: "bob", ...(status === "backlog" ? { backlog: true } : {}) });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const { task } = made.body;
  const run = await database.db.transaction((tx) => startRun(tx, world, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  if (waking) expect((await api.setWake(run.asRun, { in_seconds: 3_600, reason: "look at the queue" })).status).toBe(201);
  const steps: Partial<Record<TaskStatus, readonly Record<string, unknown>[]>> = {
    in_progress: [{ status: "in_progress" }],
    waiting: [{ status: "in_progress" }, { status: "waiting", waiting_on: "answer", waiting_for: "kim", waiting_note: "which bucket?" }],
    done: [{ status: "in_progress" }, { status: "done" }],
    canceled: [{ status: "canceled" }],
  };
  for (const step of steps[status] ?? []) await update(run.asRun, task, step);
  return { task, run };
}

async function update(caller: Caller, task: TaskDto, body: Record<string, unknown>): Promise<Read> {
  const changed = await api.updateTask(caller, task.ref, body);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  return lastOf(task.ref);
}

const spoken = (status: TaskStatus): string => status.replace("_", " ");
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

describe("a Task's change of status", () => {
  const TRANSITIONS = Object.entries(TASK_TRANSITIONS).flatMap(([from, all]) => all.map((to) => ({ from: from as TaskStatus, to })));

  it.each(TRANSITIONS)("$from → $to is read on both sides, with the wake that closing it calls off", async ({ from, to }) => {
    const closing = to === "done" || to === "canceled";
    const { task, run } = await taskAt(from, { waking: closing });
    const asks = to === "waiting" ? { waiting_on: "external", waiting_note: "the release" } : {};
    // Its own Run closes it, as a person's change would end the Run first; it makes no difference to the words.
    expect(await update(run.asRun, task, { status: to, ...asks })).toEqual({
      sentence: `${spoken(from)} → ${spoken(to)}${closing ? "; called off @bob's wake n" : ""}${to === "waiting" ? "; waits for something outside Pier: the release" : ""}`,
      server: [`${from} → ${to}`, ...(to === "waiting" ? ["asked nobody (external): the release"] : [])],
      page: [
        ...(to === "waiting" ? ["waited on something outside Pier"] : []),
        ...(to === "waiting" ? [`${spoken(from)} → ${spoken(to)}`] : []),
        ...(closing ? ["ends wake n (closed)"] : []),
        ...(from === "waiting" ? ["ends the request (moved_on)"] : []),
        ...(to === "waiting" ? [] : [capital(`${spoken(from)} → ${spoken(to)}`)]),
      ],
    });
  });
});

describe("a Task's other changes", () => {
  it("says who has it", async () => {
    const { task } = await taskAt("todo");
    expect((await lastOf(task.ref)).server).toEqual(["created for bob"]);
    expect(await update(world.owner, task, { assignee: "kim" })).toEqual({ sentence: "gave it to @kim", server: ["given to kim"], page: [] });
    expect(await update(world.owner, task, { assignee: null })).toEqual({ sentence: "left it to nobody", server: ["given to nobody"], page: [] });
    expect(await update(world.owner, task, { status: "in_progress" })).toEqual({
      sentence: "todo → in progress; @alice took it",
      server: ["todo → in_progress", "taken by alice"],
      page: ["Todo → in progress"],
    });
  });

  it("says what it needs first, and when that is done", async () => {
    for (const status of ["todo", "backlog"] as const) {
      const [{ task }, first, second] = [await taskAt(status), await taskAt("in_progress"), await taskAt("in_progress")];
      expect(await update(world.owner, task, { add_dependencies: [first.task.ref, second.task.ref] })).toEqual({
        sentence: "now needs T-n, T-n first",
        server: ["needs T-n, T-n"],
        page: ["needs T-n, T-n"],
      });
      expect(await update(world.owner, task, { remove_dependencies: [second.task.ref] })).toEqual({
        sentence: "no longer needs T-n",
        server: ["no_longer_needs T-n"],
        page: ["ends T-n (dropped)"],
      });
      await update(first.run.asRun, first.task, { status: "done" });
      const { server, page, sentence } = await lastOf(task.ref);
      expect(sentence).toMatch(/^T-n, which this needed first, is done\. /);
      expect({ server, page }).toEqual({ server: ["unblocked by T-n"], page: ["ends T-n (done)"] });
    }
  });

  it("says its title, labels and result", async () => {
    const { task, run } = await taskAt("in_progress");
    const nothing = { server: [], page: [] };
    expect(await update(world.owner, task, { title: "Move it; done → todo" })).toEqual({ sentence: "renamed to: Move it; done → todo", ...nothing });
    expect(await update(world.owner, task, { labels: { area: "build" } })).toEqual({ sentence: "changed its labels", ...nothing });
    expect(await update(run.asRun, task, { status: "done", result: "Shipped; todo → canceled" })).toEqual({
      sentence: "in progress → done; result: Shipped; todo → canceled",
      server: ["in_progress → done", "result Shipped; todo → canceled"],
      page: ["In progress → done · Shipped; todo → canceled"],
    });
  });

  it("says what became of its pull requests as it is done", async () => {
    const pr = { repo: "acme/app", number: 9, url: "https://github.com/acme/app/pull/9", merge_commit: "abc1234".padEnd(40, "0") };
    const cases = [
      [{ able: true, merged: [pr] }, "in progress → done; merged: acme/app#9 (abc1234)", ["in_progress → done", "merged acme/app#9 (abc1234)"]],
      [{ able: true, merged: [], merged_error: "gh said no" }, /; its merged pull requests were not all recorded: .*gh said no/, ["in_progress → done"]],
      [{ able: false, merged: [] }, /; its pull requests were not checked: .*too old/, ["in_progress → done"]],
    ] as const;
    for (const [says, sentence, server] of cases) {
      const { task, run } = await taskAt("in_progress");
      await api.recordWorkspace(run.asRun, task.ref, { repo_path: "/r/app", path: `/w/${task.ref}/app`, branch: `pier/${task.ref}` });
      Object.assign(daemon, { merged_error: undefined }, says);
      const read = await update(run.asRun, task, { status: "done" });
      Object.assign(daemon, { able: true, merged: [], merged_error: undefined });
      if (typeof sentence === "string") expect(read.sentence).toBe(sentence);
      else expect(read.sentence).toMatch(sentence);
      expect([read.server, read.page]).toEqual([[...server], ["In progress → done"]]);
    }
  });
});

describe("what a Task waits for", () => {
  const ASKS = [
    { body: { waiting_on: "answer", waiting_for: "kim", waiting_note: "which env?" }, whom: "kim", says: "waits for an answer from @kim: which env?", server: "asked kim (answer): which env?", page: "asked @kim for an answer" },
    { body: { waiting_on: "answer", waiting_for: "alice", waiting_note: "which env?" }, whom: "alice", says: "waits for a person's answer from @alice: which env?", server: "asked alice (answer): which env?", page: "asked @alice for an answer" },
    { body: { waiting_on: "approval", waiting_note: "ship?" }, whom: "alice", says: "waits for a person's approval from @alice: ship?", server: "asked alice (approval): ship?", page: "asked @alice for approval" },
    { body: { waiting_on: "external", waiting_note: "the release" }, whom: null, says: "waits for something outside Pier: the release", server: "asked nobody (external): the release", page: "waited on something outside Pier" },
  ];

  it.each(ASKS)("is read when it starts to wait, and when it is handed on meanwhile: $says", async ({ body, says, server, page }) => {
    const { task, run } = await taskAt("in_progress");
    expect(await update(run.asRun, task, { status: "waiting", ...body })).toEqual({
      sentence: `in progress → waiting; ${says}`,
      server: ["in_progress → waiting", server],
      page: [page, "in progress → waiting"],
    });
    const pat = await database.db.transaction((tx) => createActor(tx, "agent"));
    // What it waits for stays as it is, but for an approval: that is asked for the one who had it, and ends.
    const ends = body.waiting_on === "approval";
    expect(await update(world.owner, task, { assignee: pat.handle })).toEqual({
      sentence: `gave it to @${pat.handle}${ends ? "; waiting → in progress" : ""}`,
      server: [`given to ${pat.handle}`, ...(ends ? ["waiting → in_progress"] : [])],
      page: ends ? ["ends the request (moved_on)"] : [],
    });
  });

  it("is read when it is handed on and starts to wait in one change", async () => {
    const { task } = await taskAt("in_progress");
    expect(await update(world.owner, task, { assignee: "kim", status: "waiting", waiting_on: "approval", waiting_note: "ship?" })).toEqual({
      sentence: "gave it to @kim; in progress → waiting; waits for a person's approval from @alice: ship?",
      server: ["given to kim", "in_progress → waiting", "asked alice (approval): ship?"],
      page: ["gave it to @kim and asked @alice for approval", "in progress → waiting"],
    });
  });

  it("is read with the questions of a card", async () => {
    const { task, run } = await taskAt("in_progress");
    const waiting_questions = [{ text: "Which env?", options: [{ text: "staging" }, { text: "production" }] }];
    const read = await update(run.asRun, task, { status: "waiting", waiting_on: "answer", waiting_for: "alice", waiting_note: "Before I start.", waiting_questions });
    expect(read.server[0]).toBe("in_progress → waiting");
    expect(read.server[1]).toMatch(/^asked alice \(answer\): Before I start\./);
    expect(read.page).toEqual(["asked @alice 1 question", "in progress → waiting"]);
  });

  it("is read when it is answered, approved, declined or talked over", async () => {
    const back = "waiting → in progress";
    const asking = async (on: "answer" | "approval") => {
      const { task, run } = await taskAt("in_progress");
      const asked = await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: on, waiting_for: "alice", waiting_note: "ship?" });
      return { task, event: asked.body.task.waiting_event_id };
    };
    const answered = await asking("answer");
    expect((await api.answerTask(world.owner, answered.task.ref, { answer: "yes; todo → done" })).status).toBe(200);
    expect(await lastOf(answered.task.ref)).toEqual({
      sentence: `answered: yes; todo → done; ${back}`,
      server: ["answered yes; todo → done", "waiting → in_progress"],
      page: ["answered", back, "answers the request"],
    });
    for (const [verb, decision, note] of [["approve", "approved", "(note: today)"], ["decline", "declined", "(reason: today)"]] as const) {
      const { task } = await asking("approval");
      expect((await api.decideTask(world.owner, task.ref, verb, { note: "today" })).status).toBe(200);
      expect(await lastOf(task.ref)).toEqual({ sentence: `${decision}: ship? ${note}; ${back}`, server: [decision, "waiting → in_progress"], page: [decision, back, "answers the request"] });
    }
    const discussed = await asking("approval");
    expect((await api.answerTask(world.owner, discussed.task.ref, { answer: "Why now?", waiting_event_id: discussed.event })).status).toBe(200);
    const read = await lastOf(discussed.task.ref);
    expect([read.server.at(-1), read.page]).toEqual(["waiting → in_progress", ["wants to discuss it first, not approved", back, "answers the request"]]);
  });
});

describe("what is about no change to a Task", () => {
  const none = ["no change to a Task"];
  const ofDoc = (sentence: string, page = "1 Doc updates") => ({ sentence, server: none, page: [page] });

  it("a wake set, come back, called off, or found with its Task closed", async () => {
    const { task, run } = await taskAt("in_progress");
    const set = async (body: Record<string, unknown>) => {
      const made = await api.setWake(run.asRun, { reason: "look; todo → done", ...body });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.wake;
    };
    const once = await set({ in_seconds: 600 });
    expect(await lastOf(task.ref)).toMatchObject({ server: none, page: ["wake n set", "Wake set"] });
    await fireDueWakes(database.db, new Date(once.due_at));
    expect(await lastOf(task.ref)).toMatchObject({ sentence: expect.stringMatching(/^is back, as it said at /), server: none, page: ["ends wake n (back)", "Came back 1 times · wake n"] });

    const own = await set({ in_seconds: 600 });
    expect((await api.cancelWake(run.asRun, own.number)).status).toBe(200);
    expect(await lastOf(task.ref)).toMatchObject({ sentence: expect.stringMatching(/^called off its return at /), server: none, page: ["ends wake n (called_off)"] });

    const daily = await set({ every: "day@00:20" });
    expect(await lastOf(task.ref)).toMatchObject({ server: none, page: ["wake n set every day at 00:20 UTC", "Wake set"] });
    await fireDueWakes(database.db, new Date(daily.due_at));
    expect(await lastOf(task.ref)).toMatchObject({ sentence: expect.stringMatching(/^is back, as it comes every day /), server: none, page: ["wake n came back", "Came back 1 times · wake n"] });
    expect((await api.cancelWake(world.owner, daily.number)).status).toBe(200);
    expect(await lastOf(task.ref)).toMatchObject({ sentence: expect.stringMatching(/^called off @bob's return every day /), server: none, page: ["ends wake n (called_off)"] });

    // One that comes due as its Task is closed, before the closing called it off.
    const late = await set({ in_seconds: 600 });
    await closeWithMergedPrs(database.db, Number(task.ref.slice(2)), []);
    await fireDueWakes(database.db, new Date(late.due_at));
    expect(await lastOf(task.ref)).toEqual({ sentence: "does not come back as it said (wake n): the Task is closed", server: none, page: ["ends wake n (closed)"] });
  });

  it("where a Task is worked on", async () => {
    for (const [outcome, page] of [["removed", "removed the worktree · branch pier/T-n stays"], ["kept", "left the worktree in place: it has changes"]] as const) {
      const { task, run } = await taskAt("in_progress");
      const path = `/w/${task.ref}/app`;
      await api.recordWorkspace(run.asRun, task.ref, { repo_path: "/r/app", path, branch: `pier/${task.ref}` });
      expect(await lastOf(task.ref)).toMatchObject({ server: none, page: ["started coding · branch pier/T-n"] });
      await update(run.asRun, task, { status: "canceled" });
      await setRunStatus(database.db, run.id, "stopped");
      await database.db.transaction((tx) => workspaceSettled(tx, world.runnerId, { type: "workspace:settled", task_ref: task.ref, path, outcome, reason: "it has changes" }));
      expect(await lastOf(task.ref)).toMatchObject({ server: none, page: [page] });
    }
  });

  it("a Doc made, changed, settled, archived and taken up again, and its comments resolved", async () => {
    const { doc } = (await api.createDoc(world.owner, { title: "Plan", content: "# Plan\n\nMove it." })).body;
    const put = async (body: Record<string, unknown>) => {
      expect((await api.updateDoc(world.owner, doc.ref, body)).status).toBe(200);
      return lastOf(doc.ref);
    };
    expect(await lastOf(doc.ref)).toEqual(ofDoc("Created D-n: Plan"));
    expect(await put({ status: "settled" })).toEqual(ofDoc("Settled D-n at version 1"));
    expect(await put({ status: "working" })).toEqual(ofDoc("D-n is working again"));
    expect(await put({ archived: true })).toEqual(ofDoc("Archived D-n"));
    expect(await put({ archived: false })).toEqual(ofDoc("D-n is working again"));
    const edited = await api.submitDoc(world.owner, doc.ref, { base_version: 1, content: "# Plan\n\nMove it today.", summary: "Say when" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await lastOf(doc.ref)).toEqual(ofDoc("Changed D-n to version 2: Say when", "1 Doc edits (v2)"));
    const commented = await api.comment(world.owner, doc.ref, { body: "Which one?" });
    expect(commented.status, JSON.stringify(commented.body)).toBe(201);
    for (const [resolved, word] of [[true, "Resolved"], [false, "Reopened"]] as const) {
      expect((await api.resolveComment(world.owner, doc.ref, commented.body.comment.number, resolved)).status).toBe(200);
      expect(await lastOf(doc.ref)).toEqual(ofDoc(`${word} comment [1] on D-n`));
    }
  });

  it("a Run that failed, to be tried again and given up on", async () => {
    const policy = { giveUpAfterFailures: 2, backoffBaseMs: 1_000, backoffMaxMs: 1_000, wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT };
    const { task } = (await api.createTask(world.owner, { title: "Move the importer", assignee: "bob" })).body;
    const room = task.workroom_conversation_id;
    const { message } = (await api.send(world.owner, task.ref, "Use the staging bucket.")).body;
    const fail = async () => {
      await database.db.transaction(async (tx) => {
        const run = await startRun(tx, world, { taskId: task.id, targetConversationId: room, pendingDeliveries: { [room]: { delivered: message.conv_seq } } });
        const ended = await endRun(tx, run.id, "failed", new Date());
        if (ended === undefined) throw new Error("The Run had ended");
        await keepForRetry(tx, ended, "failed");
        expect(await recordFailure(tx, ended, "its runtime exited", policy, new Date())).toBe(true);
      });
      return lastOf(task.ref);
    };
    expect(await fail()).toMatchObject({ sentence: expect.stringMatching(/^Run failed \(/), server: none, page: ["run failed (retrying)"] });
    expect(await fail()).toMatchObject({ sentence: expect.stringMatching(/^Run failed 2 times in a row/), server: none, page: ["run failed (stopped)"] });
  });

  it("whom a message did not wake", async () => {
    const pat = await database.db.transaction((tx) => createActor(tx, "agent"));
    expect((await api.call(world.owner.token, "POST", `/api/agents/${pat.handle}/archive`, { body: {} })).status).toBe(200);
    const { task } = await taskAt("in_progress");
    await api.send(world.owner, task.ref, `@${pat.handle} have a look`);
    expect(await lastOf(task.ref)).toMatchObject({ server: none, page: [`did not wake @${pat.handle} (archived)`] });
    const far = await database.db.transaction((tx) => startRun(tx, world, { taskId: null, wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT - 1 }));
    await api.send(far.asRun, task.ref, { content: "@kim have a look", force: true });
    expect(await lastOf(task.ref)).toMatchObject({ server: none, page: [`did not wake @kim (hop ${DEFAULT_WAKE_DEPTH_LIMIT})`] });
  });

  it("who a person's mention put in a channel", async () => {
    expect((await api.send(world.owner, "#dev", "@kim have a look")).status).toBe(201);
    expect(await lastOf("#dev")).toEqual({ sentence: "added @kim to #dev", server: none, page: ["kim in dev"] });
  });
});
