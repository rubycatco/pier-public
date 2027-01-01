import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { RUNNER_PAUSE_LIMITS, type RunnersResponse, type TaskDto } from "@pier/shared/protocol";

import { createBackgroundRegistry } from "../background/backgroundRegistry.ts";
import type { Database } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, runners, runs, taskDecisions } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, firstRow, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import type { RunnerPauses } from "../http/runnerControl.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createRunLogs } from "../runs/runLogs.ts";
import type { PauseChange } from "../runs/runnerPause.ts";
import { createRuntimeUsage } from "../runs/runtimeUsage.ts";
import { createSideQuestions } from "../runs/sideQuestions.ts";

let database: Database;
let memoryRoot: string;
let workspace: Workspace;
/** An agent the owner made an admin, which asks; it has the Task. */
let admin: TestActor;
/** An agent that is no admin. */
let member: TestActor;
/** A second runner, to move agents to. */
let other: { readonly id: string; readonly name: string };
let task: TaskDto;
const send = (): boolean => true;

/** What the orchestrator was told once a pause committed, and how many times work ran in its queue. */
let pauseChanges: PauseChange[];
let queued: number;
let ended: string[];
const runnerPauses: RunnerPauses = {
  pauseRunner: () => Promise.reject(new Error("not used")),
  resumeRunner: () => Promise.reject(new Error("not used")),
  acceptsWork: () => true,
  changeRuntimeInOrder: (work) => work(),
  drainOf: () => undefined,
  defaultIdleStopMinutes: () => undefined,
  knowsClaudeAccounts: () => false,
  async changePauseInOrder(work) {
    queued += 1;
    const { value, pause } = await work();
    if (pause !== undefined) pauseChanges.push(pause);
    return value;
  },
};

const makeApp = (pauses: RunnerPauses | undefined): ApiClient =>
  apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      memoryRoot,
      onRunEnded: (run) => ended.push(run.id),
      background: createBackgroundRegistry({ db: database.db, send }),
      runLogs: createRunLogs({ db: database.db, send, timeoutMs: 50 }),
      sideQuestions: createSideQuestions({ db: database.db, send, isRunnerOnline: () => true, sweepEveryMs: 0 }),
      runtimeUsage: createRuntimeUsage({ db: database.db, send, isRunnerOnline: () => true, readWaitMs: 50, resetWaitMs: 50 }),
      ...(pauses === undefined ? {} : { runnerPauses: pauses }),
    }),
  );
let api: ApiClient;
let apiWithoutPauses: ApiClient;

beforeAll(async () => {
  database = await createPgliteDatabase();
  memoryRoot = await mkdtemp(join(tmpdir(), "pier-waiting-action-"));
  api = makeApp(runnerPauses);
  apiWithoutPauses = makeApp(undefined);
});
afterAll(async () => {
  await database.close();
  await rm(memoryRoot, { recursive: true, force: true });
});

let counter = 0;
const fresh = (stem: string): string => `${stem}-${(counter += 1)}-${Date.now() % 100000}`;

beforeEach(async () => {
  pauseChanges = [];
  queued = 0;
  ended = [];
  workspace = await database.db.transaction(seedWorkspace);
  ({ admin, member, other } = await database.db.transaction(async (tx) => {
    const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
    const plain = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
    const runner = firstRow(
      await tx.insert(runners).values({ name: fresh("mini"), kind: "local_daemon", tokenHash: fresh("hash"), ownerActorId: workspace.ownerId }).returning({ id: runners.id, name: runners.name }),
    );
    await tx.insert(conversationMembers).values([
      { conversationId: workspace.channelId, actorId: made.id },
      { conversationId: workspace.channelId, actorId: plain.id },
    ]);
    return { admin: made, member: plain, other: runner };
  }));
  // A Task the owner gives the admin agent, homed in the public channel, which it works on.
  const created = await api.createTask(workspace.owner, { title: "Set up an agent", home: `#${workspace.channelName}`, assignee: admin.handle });
  expect(created.status).toBe(201);
  const started = await api.updateTask(admin, created.body.task.ref, { status: "in_progress" });
  expect(started.status).toBe(200);
  task = started.body.task;
});

const ask = (caller: TestActor, action: unknown, extra: Record<string, unknown> = {}) =>
  api.updateTask(caller, task.ref, { status: "waiting", waiting_on: "approval", waiting_action: action, ...extra });
const approve = (caller: { token: string }, asked: TaskDto, via = api) =>
  via.decideTask(caller, task.ref, "approve", asked.waiting_event_id === null ? {} : { waiting_event_id: asked.waiting_event_id });

/** The newest event in the Task's workroom. */
const lastEvent = async (): Promise<string> => {
  const [row] = await database.db
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event")))
    .orderBy(desc(messages.convSeq))
    .limit(1);
  return row?.content ?? "";
};
const agentNamed = async (handle: string) => (await database.db.select().from(actors).where(eq(actors.handle, handle)))[0];
const createAgent = (handle: string, more: Record<string, unknown> = {}) => ({
  kind: "create_agent",
  handle,
  runtime: "codex",
  runner: other.name,
  channels: [workspace.channelName],
  ...more,
});

describe("asking an owner to approve what the server is to do", () => {
  it("is for admin agents alone, and waits for an owner, with every value written out", async () => {
    const handle = fresh("helper");
    expect((await ask(member, createAgent(handle))).status).toBe(409); // Not its Task: the Task is the admin's.
    // A member agent that has a Task of its own is refused for what it asks, not for whose Task it is.
    const own = await api.createTask(workspace.owner, { title: "Its own", assignee: member.handle });
    await api.updateTask(member, own.body.task.ref, { status: "in_progress" });
    const refused = await api.updateTask(member, own.body.task.ref, { status: "waiting", waiting_on: "approval", waiting_action: createAgent(handle) });
    expect(refused.status).toBe(403);
    expect(refused.error?.message).toContain("Only an agent an owner made an admin may ask for this");

    expect((await ask(admin, createAgent(handle), { waiting_options: [{ text: "Yes", decision: "approved" }] })).status).toBe(400);
    expect((await ask(admin, createAgent(handle), { waiting_on: "answer" })).status).toBe(400);
    expect((await ask(admin, createAgent(handle), { waiting_for: member.handle })).error?.message).toContain("is an agent. Only a person approves");
    // Only an owner who sees the Task can find the request: in a room without them, it is asked nowhere.
    const room = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [admin.id]));
    const unseenTask = (await api.createTask(admin, { title: "Out of sight", home: `#${room.name}`, assignee: admin.handle })).body.task;
    await api.updateTask(admin, unseenTask.ref, { status: "in_progress" });
    for (const extra of [{}, { waiting_for: workspace.owner.handle }]) {
      const asked = await api.updateTask(admin, unseenTask.ref, { status: "waiting", waiting_on: "approval", waiting_action: createAgent(handle), ...extra });
      expect([asked.status, asked.error?.message]).toEqual([400, `The owner does not see ${unseenTask.ref}, so cannot approve it here. Ask in a Task they see.`]);
    }

    const asked = await ask(admin, createAgent(handle, { model: "gpt-5", effort: "high" }), { waiting_note: "To review the web page.", waiting_for: workspace.owner.handle });
    expect(asked.status).toBe(200);
    expect(asked.body.task).toMatchObject({
      status: "waiting",
      waiting_on: "approval",
      waiting_for: workspace.owner.handle,
      waiting_action: { kind: "create_agent" },
      waiting_options: [
        { text: `Create @${handle}`, decision: "approved" },
        { text: "Don't", decision: "declined" },
      ],
    });
    expect(asked.body.task.waiting_note).toBe(
      [
        `Create agent @${handle}:`,
        "- runtime: codex",
        "- model: gpt-5",
        "- effort: high",
        `- runner: ${other.name}`,
        `- channels: #${workspace.channelName}`,
        "",
        "Why: To review the web page.",
      ].join("\n"),
    );
    // Nothing is made before an owner approves.
    expect(await agentNamed(handle)).toBeUndefined();
  });

  it("refuses values that do not stand, and a private channel it cannot see as one that does not exist", async () => {
    expect((await ask(admin, createAgent(workspace.agent.handle))).error?.message).toBe(`@${workspace.agent.handle} already exists.`);
    expect((await ask(admin, createAgent(fresh("a"), { runner: "nowhere" }))).error?.message).toContain('There is no runner named "nowhere"');

    const { hidden, seen } = await database.db.transaction(async (tx) => ({
      hidden: await createConversation(tx, { kind: "private" }, [workspace.ownerId]),
      seen: await createConversation(tx, { kind: "private" }, [workspace.ownerId, admin.id]),
    }));
    const unseen = await ask(admin, createAgent(fresh("a"), { channels: [hidden.name] }));
    const missing = await ask(admin, createAgent(fresh("a"), { channels: ["no-such-channel"] }));
    expect([unseen.status, unseen.error?.code, unseen.error?.message.replace(hidden.name ?? "", "<name>")]).toEqual([
      missing.status,
      missing.error?.code,
      missing.error?.message.replace("no-such-channel", "<name>"),
    ]);
    // A line of its own there could stand in for those the server writes after it.
    for (const more of [{ model: "gpt\n```mermaid" }, { effort: "high\r- runner: another" }, { model: "gpt\u2028x" }, { model: "gpt\u202ex" }]) {
      const [field] = Object.keys(more);
      for (const action of [createAgent(fresh("a"), more), { kind: "update_agent", handle: member.handle, ...more }]) {
        const refused = await ask(admin, action);
        expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining(field!)]);
      }
    }
    // One it sees is not named in a request that the Task's audience reads: it adds the agent itself afterwards.
    expect((await ask(admin, createAgent(fresh("a"), { channels: [seen.name] }))).error?.message).toContain("pier channels add");
  });

  it("has the server do it once an owner approves the request they saw, and says so in the Task", async () => {
    const handle = fresh("helper");
    const asked = (await ask(admin, createAgent(handle))).body.task;

    // Only an owner decides it, a person who is an admin or an agent not, and only on the request seen.
    const personAdmin = await database.db.transaction((tx) => createActor(tx, "human", { role: "admin" }));
    expect((await approve(personAdmin, asked)).status).toBe(403);
    expect((await approve(admin, asked)).status).toBe(403);
    const unnamed = await api.decideTask(workspace.owner, task.ref, "approve", {});
    expect(unnamed.status).toBe(409);
    expect(unnamed.error?.message).toContain("approve it on its page");

    const approved = await approve(workspace.owner, asked);
    expect(approved.status).toBe(200);
    expect(approved.body.task).toMatchObject({ status: "in_progress", waiting_action: null });
    const made = await agentNamed(handle);
    expect(made).toMatchObject({ kind: "agent", runtime: "codex", model: null, effort: null, defaultRunnerId: other.id, role: "member" });
    const [membership] = await database.db
      .select()
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, workspace.channelId), eq(conversationMembers.actorId, made?.id ?? "")));
    expect(membership).toBeDefined();
    expect(await lastEvent()).toContain(`Done: created @${handle} on ${other.name}, in #${workspace.channelName}.`);
    // The decision is recorded as any other; a second tap finds nothing to approve.
    const decisions = await database.db.select().from(taskDecisions).where(eq(taskDecisions.requestedBy, admin.id));
    expect(decisions.at(-1)).toMatchObject({ decision: "approved", decidedBy: workspace.ownerId });
    expect((await approve(workspace.owner, asked)).status).toBe(409);
    expect(queued).toBe(0);
  });

  it("does nothing when declined", async () => {
    const handle = fresh("helper");
    await ask(admin, createAgent(handle));
    const declined = await api.decideTask(workspace.owner, task.ref, "decline", { note: "Not now." });
    expect(declined.status).toBe(200);
    expect(await agentNamed(handle)).toBeUndefined();
    expect(await lastEvent()).not.toContain("Done:");
  });

  it("does nothing, and records no decision, when the owner answers it to discuss it first", async () => {
    const handle = fresh("helper");
    const asked = (await ask(admin, createAgent(handle))).body.task;
    const before = (await database.db.select().from(taskDecisions).where(eq(taskDecisions.requestedBy, admin.id))).length;
    const discussed = await api.answerTask(workspace.owner, task.ref, { answer: "Which runner, and why?", waiting_event_id: asked.waiting_event_id });
    expect(discussed.status).toBe(200);
    expect(discussed.body.task).toMatchObject({ status: "in_progress", waiting_action: null });
    expect(await agentNamed(handle)).toBeUndefined();
    expect(await lastEvent()).toContain("Not approved: the owner wants to discuss");
    expect(await lastEvent()).not.toContain("Done:");
    expect((await database.db.select().from(taskDecisions).where(eq(taskDecisions.requestedBy, admin.id))).length).toBe(before);
    expect(queued).toBe(0);
  });

  it("refuses approving a request asked again with other values, and approves only the new one", async () => {
    const first = fresh("first");
    const second = fresh("second");
    const old = (await ask(admin, createAgent(first))).body.task;
    const anew = (await ask(admin, createAgent(second))).body.task;
    expect(anew.waiting_event_id).not.toBe(old.waiting_event_id);
    expect((await approve(workspace.owner, old)).status).toBe(409);
    // Asked again with the same values, it is the same request.
    expect((await ask(admin, createAgent(second))).body.task.waiting_event_id).toBe(anew.waiting_event_id);
    // Asked anew without an action, approving it does nothing but record it.
    const plain = (await api.updateTask(admin, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: "Plain" })).body.task;
    expect(plain.waiting_action).toBeNull();
    expect((await approve(workspace.owner, plain)).status).toBe(200);
    expect(await agentNamed(first)).toBeUndefined();
    expect(await agentNamed(second)).toBeUndefined();
  });

  it("records the decision and says why when what it holds no longer stands, changing nothing", async () => {
    const handle = fresh("taken");
    const asked = (await ask(admin, createAgent(handle))).body.task;
    await database.db.transaction((tx) => createActor(tx, "agent").then((made) => tx.update(actors).set({ handle }).where(eq(actors.id, made.id))));
    const approved = await approve(workspace.owner, asked);
    expect(approved.status).toBe(200);
    expect(approved.body.task.status).toBe("in_progress");
    expect(await lastEvent()).toContain(`Not done: @${handle} already exists.`);
    expect((await database.db.select().from(actors).where(eq(actors.handle, handle))).length).toBe(1);

    // An admin no more by the time it is approved: nothing is done.
    const later = fresh("later");
    const again = (await ask(admin, createAgent(later))).body.task;
    await database.db.update(actors).set({ role: "member" }).where(eq(actors.id, admin.id));
    expect((await approve(workspace.owner, again)).status).toBe(200);
    expect(await agentNamed(later)).toBeUndefined();
    expect(await lastEvent()).toContain(`Not done: @${admin.handle} is no admin any more, so nothing was done.`);
  });

  it("does not put a new agent into a channel archived since, nor into one that took its name", async () => {
    const channel = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    const handle = fresh("helper");
    const asked = (await ask(admin, createAgent(handle, { channels: [channel.name] }))).body.task;
    await database.db.transaction(async (tx) => {
      await tx.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, channel.id));
      await createConversation(tx, { kind: "channel", name: channel.name }, [workspace.ownerId]);
    });
    await approve(workspace.owner, asked);
    expect(await agentNamed(handle)).toBeUndefined();
    expect(await lastEvent()).toContain(`Not done: #${channel.name} is archived or gone.`);
  });
});

describe("changing an agent", () => {
  it("checks the values shown, and does a move and a model change together or not at all", async () => {
    const target = workspace.agent;
    await database.db.update(actors).set({ model: "opus", effort: null }).where(eq(actors.id, target.id));
    const asked = (await ask(admin, { kind: "update_agent", handle: target.handle, model: "sonnet", effort: "high" })).body.task;
    expect(asked.waiting_note).toBe(`Change agent @${target.handle}:\n- model: opus → sonnet\n- effort: the runtime's default → high`);
    expect(asked.waiting_options?.[0]?.text).toBe(`Change @${target.handle}`);
    // The owner changes the model meanwhile: theirs is kept.
    await database.db.update(actors).set({ model: "haiku" }).where(eq(actors.id, target.id));
    await approve(workspace.owner, asked);
    expect(await lastEvent()).toContain(`Not done: @${target.handle}'s model is haiku now, not opus as when this was asked.`);
    expect(await agentNamed(target.handle)).toMatchObject({ model: "haiku", effort: null });

    // Moved and changed together: a Run it did not have when asked refuses the move, and the model stays too.
    const both = (await ask(admin, { kind: "update_agent", handle: target.handle, model: "sonnet", runner: other.name })).body.task;
    expect(both.waiting_note).toContain(`- runner: laptop-${workspace.owner.handle} → ${other.name}`);
    // What the move leaves behind, and that the computer left still reaches the memory for it, is there to approve.
    expect(both.waiting_note).toMatch(/- what stays on laptop-.*: the Tasks it has begun in a worktree there, .* still reads and saves its memory, until 7 days after /u);
    expect(both.waiting_note).toContain("- Runs it ends: none (it has no Run now).");
    const late = await database.db.transaction((tx) => startRun(tx, workspace, { status: "idle" }));
    await approve(workspace.owner, both);
    expect(await lastEvent()).toContain(`Not done: @${target.handle} has Run ${late.id} now, which the request did not list`);
    expect(await agentNamed(target.handle)).toMatchObject({ model: "haiku", defaultRunnerId: workspace.runnerId });
  });

  it("ends only the Runs listed, between turns, and refuses while one is at work", async () => {
    const target = workspace.agent;
    const idle = await database.db.transaction((tx) => startRun(tx, workspace, { status: "idle" }));
    const asked = (await ask(admin, { kind: "update_agent", handle: target.handle, runner: other.name })).body.task;
    expect(asked.waiting_note).toContain(`- Runs it ends: ${idle.id}, those between turns.`);
    expect(asked.waiting_options?.[0]?.text).toBe(`Move @${target.handle}`);

    await database.db.update(runs).set({ status: "running" }).where(eq(runs.id, idle.id));
    await approve(workspace.owner, asked);
    expect(await lastEvent()).toContain(`Not done: @${target.handle} is at work`);
    expect(await agentNamed(target.handle)).toMatchObject({ defaultRunnerId: workspace.runnerId });

    await database.db.update(runs).set({ status: "idle" }).where(eq(runs.id, idle.id));
    const again = (await ask(admin, { kind: "update_agent", handle: target.handle, runner: other.name }, { waiting_note: "again" })).body.task;
    await approve(workspace.owner, again);
    expect(await lastEvent()).toContain(`Done: changed @${target.handle}: moved it from laptop-${workspace.owner.handle} to ${other.name}, ending Run ${idle.id}.`);
    expect(await agentNamed(target.handle)).toMatchObject({ defaultRunnerId: other.id });
    expect(ended).toEqual([idle.id]);
  });

  it("renames it as shown, and not once it was renamed otherwise since", async () => {
    const target = workspace.agent;
    const old = target.handle;
    const asked = (await ask(admin, { kind: "update_agent", handle: old, new_handle: fresh("renamed") })).body.task;
    expect(asked.waiting_note).toContain(`- handle: @${old} → @`);
    expect(asked.waiting_note).toContain(`@${old} still names it`);
    expect(asked.waiting_options?.[0]?.text).toBe(`Rename @${old}`);
    // A name someone has is refused when asked.
    expect((await ask(admin, { kind: "update_agent", handle: old, new_handle: admin.handle }, { waiting_note: "taken" })).error?.message).toBe(`@${admin.handle} already exists.`);

    // The owner renames it meanwhile: approving the request would undo that, so it is refused.
    const meanwhile = fresh("meanwhile");
    const renamed = await api.call(workspace.owner.token, "PATCH", `/api/agents/${old}`, { body: { handle: meanwhile } });
    expect([renamed.status, renamed.error?.message]).toEqual([200, undefined]);
    await approve(workspace.owner, asked);
    expect(await lastEvent()).toContain(`Not done: @${old} is called @${meanwhile} now: ask again.`);

    // Asked again by its old handle: it is renamed, and both earlier handles still name it.
    const to = fresh("renamed");
    const again = (await ask(admin, { kind: "update_agent", handle: old, new_handle: to }, { waiting_note: "again" })).body.task;
    await approve(workspace.owner, again);
    expect(await lastEvent()).toContain(`Done: changed @${meanwhile}: handle @${to} (@${meanwhile} still names it).`);
    expect(await agentNamed(to)).toMatchObject({ id: target.id, formerHandles: [old, meanwhile] });
  });

  it("refuses a change to nothing", async () => {
    expect((await ask(admin, { kind: "update_agent", handle: workspace.agent.handle })).status).toBe(400);
    expect((await ask(admin, { kind: "update_agent", handle: workspace.agent.handle, runner: `laptop-${workspace.owner.handle}` })).error?.message).toContain("already");
  });
});

const pauseOf = async (id: string) =>
  (await database.db.select({ id: runners.pauseId, by: runners.pauseBy, reason: runners.pauseReason }).from(runners).where(eq(runners.id, id)))[0];

describe("pausing and resuming a runner", () => {
  it("pauses in the orchestrator's queue, in the decision's transaction, and says who asked and approved", async () => {
    const asked = (await ask(admin, { kind: "pause_runner", runner: other.name, reason: "Upgrading it" })).body.task;
    expect(asked.waiting_note).toContain(`Pause runner ${other.name}:\n- reason: Upgrading it\n- agents on it: none.`);
    expect(asked.waiting_note).not.toContain("which asks, is on it too");
    expect((await pauseOf(other.id))?.id).toBeNull();

    await approve(workspace.owner, asked);
    expect(queued).toBe(1);
    const pause = await pauseOf(other.id);
    expect(pause).toEqual({ id: `owner-${asked.waiting_event_id}`, by: "owner", reason: `Upgrading it (asked by @${admin.handle}, approved by @${workspace.owner.handle})` });
    expect(pauseChanges).toEqual([{ runnerId: other.id, kind: "paused", pause: expect.objectContaining({ id: pause?.id }) }]);
    expect(await lastEvent()).toContain(`Done: paused ${other.name}.`);
    expect((await ask(admin, { kind: "pause_runner", runner: other.name })).error?.message).toContain("is paused already");
  });

  it("keeps the reason it stores within the limit a daemon takes, however long the agent's", async () => {
    const asked = (await ask(admin, { kind: "pause_runner", runner: other.name, reason: "x".repeat(RUNNER_PAUSE_LIMITS.reason) })).body.task;
    await approve(workspace.owner, asked);
    const reason = (await pauseOf(other.id))?.reason ?? "";
    expect(reason.length).toBeLessThanOrEqual(RUNNER_PAUSE_LIMITS.reason);
    expect(reason).toMatch(new RegExp(`… \\(asked by @${admin.handle}, approved by @${workspace.owner.handle}\\)$`));
    expect(pauseChanges[0]).toMatchObject({ kind: "paused", pause: { reason } });
  });

  it("takes a reason of several lines, and still says after it whom the pause stops", async () => {
    const reason = "The disk is full:\n```mermaid\n%% nothing else";
    const { waiting_note: note } = (await ask(admin, { kind: "pause_runner", runner: other.name, reason })).body.task;
    expect(note).toContain(`- reason: ${reason}\n- agents on it: `);
    expect(note).toContain("\n- Runs on it now: ");
  });

  it("says when the agent that asks is on the runner it pauses", async () => {
    const asked = (await ask(admin, { kind: "pause_runner", runner: `laptop-${workspace.owner.handle}` })).body.task;
    expect(asked.waiting_note).toContain(`- @${admin.handle}, which asks, is on it too: it goes on only once`);
  });

  it("lifts the pause shown, keeps one that replaced it, and says when it was lifted already", async () => {
    const setPause = (id: string, by: "owner" | "upgrade") =>
      database.db.update(runners).set({ pauseId: id, pauseBy: by, pauseReason: "upgrade", pausedAt: new Date() }).where(eq(runners.id, other.id));
    await setPause("upgrade-a", "upgrade");
    const asked = (await ask(admin, { kind: "resume_runner", runner: other.name })).body.task;
    expect(asked.waiting_note).toContain(`Resume runner ${other.name}:\n- its pause: by upgrade, since`);
    await setPause("upgrade-b", "upgrade");
    await approve(workspace.owner, asked);
    expect((await pauseOf(other.id))?.id).toBe("upgrade-b");
    expect(pauseChanges).toEqual([]);
    expect(await lastEvent()).toContain("is held by another pause now");

    const again = (await ask(admin, { kind: "resume_runner", runner: other.name }, { waiting_note: "again" })).body.task;
    await approve(workspace.owner, again);
    expect((await pauseOf(other.id))?.id).toBeNull();
    expect(pauseChanges).toEqual([{ runnerId: other.id, kind: "lifted" }]);
    expect(await lastEvent()).toContain(`Done: resumed ${other.name}.`);

    await setPause("upgrade-c", "upgrade");
    const third = (await ask(admin, { kind: "resume_runner", runner: other.name }, { waiting_note: "third" })).body.task;
    await database.db.update(runners).set({ pauseId: null, pauseBy: null, pauseReason: null, pausedAt: null }).where(eq(runners.id, other.id));
    await approve(workspace.owner, third);
    expect(await lastEvent()).toContain(`Done: ${other.name} had been resumed already.`);
  });

  it("leaves no pause when the decision is refused, and none where the server pauses no runners", async () => {
    const asked = (await ask(admin, { kind: "pause_runner", runner: other.name })).body.task;
    // An agent's approval is refused inside the queue: nothing is paused, and the orchestrator hears nothing.
    expect((await approve(admin, asked)).status).toBe(403);
    expect((await pauseOf(other.id))?.id).toBeNull();
    expect(pauseChanges).toEqual([]);

    await approve(workspace.owner, asked, apiWithoutPauses);
    expect((await pauseOf(other.id))?.id).toBeNull();
    expect(await lastEvent()).toContain("Not done: This server pauses no runners.");
  });
});

describe("reading the runners", () => {
  it("is for owners and admin agents", async () => {
    const asAdmin = await api.call<RunnersResponse>(admin.token, "GET", "/api/runners");
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.runners.map((runner) => runner.name)).toContain(other.name);
    expect((await api.call(member.token, "GET", "/api/runners")).status).toBe(403);
    expect((await api.call(admin.token, "GET", "/api/agents")).status).toBe(403);
  });
});
