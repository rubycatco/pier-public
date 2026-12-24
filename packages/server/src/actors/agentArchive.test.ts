import { and, eq, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ActorsResponse, ArchiveAgentResponse, ManagedAgentsResponse, RunStartFrame, ServerFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors, conversationMembers, runs, wakes } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  insertTask,
  joinConversation,
  messagesOf,
  seedWorkspace,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator, type Orchestrator } from "../runs/orchestrator.ts";
import { findNeeds } from "../runs/wake.ts";
import { DEFAULT_WAKE_LIMITS } from "../wakes/wakes.ts";

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let orchestrator: Orchestrator;
let sent: ServerFrame[];
let channel: string;
/** The agent that is archived: in the channel with the workspace's agent and the owner. */
let magpie: TestActor;
/** How often open pages were told the actors changed. */
let actorsChanged: number;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  channel = `#${workspace.channelName}`;
  sent = [];
  actorsChanged = 0;
  orchestrator = createOrchestrator({ db: database.db, send: (_runnerId, frame) => sent.push(frame) > 0 });
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => orchestrator.messageSent(message),
      onTaskChanged: () => orchestrator.taskChanged(),
      onActorsChanged: () => (actorsChanged += 1),
      wakeLimits: DEFAULT_WAKE_LIMITS,
    }),
  );
  await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
  // The pass that begins is over before a test puts anything there for it to find.
  await orchestrator.reconcile();
  magpie = await database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude", model: "opus" });
    await joinConversation(tx, workspace.channelId, agent.id);
    return agent;
  });
});
afterEach(async () => {
  await orchestrator.stop();
});

const archive = (handle = magpie.handle, caller: { readonly token: string } = workspace.owner) =>
  api.call<ArchiveAgentResponse>(caller.token, "POST", `/api/agents/${handle}/archive`, { body: {} });
const unarchive = (handle = magpie.handle) => api.call<ArchiveAgentResponse>(workspace.owner.token, "POST", `/api/agents/${handle}/unarchive`, { body: {} });
const startsFor = (agent: TestActor) => sent.filter((frame): frame is RunStartFrame => frame.type === "run:start" && frame.agent_handle === agent.handle);
const handles = (response: ActorsResponse) => response.actors.map((actor) => actor.handle);
const lines = async (conversationId: string) => (await messagesOf(database.db, conversationId)).map((message) => `[${message.seq}] ${message.kind} ${message.content}`);

describe("archiving an agent", () => {
  it("is for owners only", async () => {
    const refused = await archive(magpie.handle, workspace.agent);
    expect(refused.status).toBe(403);
    expect((await api.call<ArchiveAgentResponse>(workspace.owner.token, "POST", "/api/agents/nobody-here/archive", { body: {} })).status).toBe(404);
  });

  it("leaves it out of the lists, and Manage → Agents and ?archived=include still have it", async () => {
    const archived = await archive();
    expect(archived.status).toBe(200);
    expect(archived.body).toMatchObject({ agent: { handle: magpie.handle }, ended_runs: 0, canceled_wakes: 0 });
    expect(archived.body.agent.archived_at).not.toBeNull();

    expect(handles((await api.actors(workspace.owner)).body)).not.toContain(magpie.handle);
    expect(handles((await api.actors(workspace.owner, channel)).body)).not.toContain(magpie.handle);
    const included = (await api.call<ActorsResponse>(workspace.owner.token, "GET", "/api/actors?archived=include")).body;
    expect(included.actors.find((actor) => actor.handle === magpie.handle)?.archived_at).toBe(archived.body.agent.archived_at);
    expect(included.actors.find((actor) => actor.handle === workspace.agent.handle)?.archived_at).toBeNull();
    const managed = (await api.call<ManagedAgentsResponse>(workspace.owner.token, "GET", "/api/agents")).body;
    expect(managed.agents.find((agent) => agent.handle === magpie.handle)).toMatchObject({ archived_at: archived.body.agent.archived_at, model: "opus" });
    expect((await api.agent(workspace.owner, magpie.handle)).body.agent.archived_at).toBe(archived.body.agent.archived_at);

    // Again: nothing changes, and it says so.
    expect((await archive()).body.agent.archived_at).toBe(archived.body.agent.archived_at);
  });

  it("wakes it for nothing, and tells whoever calls it: a mention, a direct message", async () => {
    await archive();

    const mentioned = await api.send(workspace.owner, channel, `@${magpie.handle} are you there?`);
    expect(mentioned.status).toBe(201);
    expect(mentioned.body.not_woken_archived).toEqual([magpie.handle]);
    expect(await lines(workspace.channelId)).toEqual([
      `[1] chat @${magpie.handle} are you there?`,
      `[2] event did not wake @${magpie.handle} with [1]: it is archived.`,
    ]);

    const direct = await api.send(workspace.owner, `@${magpie.handle}`, "hello");
    expect(direct.body.not_woken_archived).toEqual([magpie.handle]);

    // Said once only: the same request again leaves no second line.
    const body = { content: `@${magpie.handle} once`, idempotency_key: "k" };
    await api.send(workspace.owner, channel, body);
    const again = await api.send(workspace.owner, channel, body);
    expect(again.body).toMatchObject({ replayed: true });
    expect(again.body.not_woken_archived).toBeUndefined();
    expect(await lines(workspace.channelId)).toHaveLength(4);

    // Not of a message that does not call it.
    expect((await api.send(workspace.owner, channel, "nobody in particular")).body.not_woken_archived).toBeUndefined();

    await orchestrator.reconcile();
    expect(startsFor(magpie)).toEqual([]);
    expect((await findNeeds(database.db, DEFAULT_WAKE_LIMITS.depthLimit)).filter((need) => need.agentId === magpie.id)).toEqual([]);
  });

  it("is not put in a channel by an owner's mention", async () => {
    const elsewhere = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    await archive();

    const mentioned = await api.send(workspace.owner, `#${elsewhere.name}`, `@${magpie.handle} join us`);

    expect(mentioned.body.joined).toBeUndefined();
    const members = await database.db.select().from(conversationMembers).where(eq(conversationMembers.conversationId, elsewhere.id));
    expect(members.map((member) => member.actorId)).toEqual([workspace.ownerId]);
  });

  it("tells an owner who names it in a private channel it is not in, and leaves it out", async () => {
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    await archive();

    const mentioned = await api.send(workspace.owner, `#${hidden.name}`, `@${magpie.handle} come and look`);

    expect(mentioned.body.not_woken_archived).toEqual([magpie.handle]);
    expect(mentioned.body.joined).toBeUndefined();
    const members = await database.db.select().from(conversationMembers).where(eq(conversationMembers.conversationId, hidden.id));
    expect(members.map((member) => member.actorId)).toEqual([workspace.ownerId]);
  });

  it("says nothing of it where the mention would not have reached it anyway: a direct conversation of two others, an agent's mention in a private channel it is not in", async () => {
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agent.id, workspace.ownerId]));
    const beforeDirect = await api.send(workspace.owner, `@${workspace.agent.handle}`, { content: `ask @${magpie.handle} later`, force: true });
    expect(beforeDirect.body.not_woken_archived).toBeUndefined();
    await archive();

    // Mentions in a direct conversation reach only its two (docs/DESIGN.md §4.1): archived or not, nobody else is woken.
    const direct = await api.send(workspace.owner, `@${workspace.agent.handle}`, { content: `ask @${magpie.handle} later`, force: true });
    expect(direct.status).toBe(201);
    expect(direct.body.not_woken_archived).toBeUndefined();
    expect(await lines(direct.body.message.conversation_id)).toEqual([`[1] chat ask @${magpie.handle} later`, `[2] chat ask @${magpie.handle} later`]);

    // An agent's mention puts nobody in a private channel, so it never reached one outside it.
    const inPrivate = await api.send(workspace.agent, `#${hidden.name}`, { content: `@${magpie.handle} knows`, force: true });
    expect(inPrivate.status).toBe(201);
    expect(inPrivate.body.not_woken_archived).toBeUndefined();
    expect(await lines(hidden.id)).toEqual([`[1] chat @${magpie.handle} knows`]);

    // Where it would have been woken, the agent is still told: a channel the archived one sees.
    const inChannel = await api.send(workspace.agent, channel, { content: `@${magpie.handle} knows`, force: true });
    expect(inChannel.body.not_woken_archived).toEqual([magpie.handle]);
  });

  it("lists it for a conversation too when asked to include archived agents, and says no mention puts it there", async () => {
    const elsewhere = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    await archive();

    const listed = (await api.call<ActorsResponse>(workspace.owner.token, "GET", `/api/actors?target=${encodeURIComponent(`#${elsewhere.name}`)}&archived=include`)).body;

    expect(listed.actors.find((actor) => actor.handle === magpie.handle)).toMatchObject({ joins_on_mention: false });
    expect(listed.actors.find((actor) => actor.handle === magpie.handle)?.archived_at).not.toBeNull();
    expect(listed.actors.find((actor) => actor.handle === workspace.agent.handle)).toMatchObject({ archived_at: null, joins_on_mention: true });
    expect(handles((await api.actors(workspace.owner, `#${elsewhere.name}`)).body)).not.toContain(magpie.handle);
  });

  it("ends its Runs, drops its retries and calls off its returns", async () => {
    const [run] = await database.db
      .insert(runs)
      .values({ agentId: magpie.id, runnerId: workspace.runnerId, targetConversationId: workspace.channelId, status: "idle", retryThrough: 3 })
      .returning({ id: runs.id });
    await database.db.insert(wakes).values([
      { agentId: magpie.id, conversationId: workspace.channelId, wakeNumber: 1, dueAt: new Date(Date.now() + 60_000), reason: "later", setSeq: 0, wakeDepth: 0 },
      { agentId: magpie.id, conversationId: workspace.channelId, wakeNumber: 2, dueAt: new Date(Date.now() - 60_000), reason: "due", setSeq: 0, wakeDepth: 0 },
    ]);

    const archived = await archive();

    expect(archived.body).toMatchObject({ ended_runs: 1, canceled_wakes: 2 });
    const [ended] = await database.db.select({ status: runs.status, retryThrough: runs.retryThrough }).from(runs).where(eq(runs.id, run?.id ?? ""));
    expect(ended).toEqual({ status: "stopped", retryThrough: null });
    expect(await database.db.select().from(wakes).where(and(eq(wakes.agentId, magpie.id), isNull(wakes.canceledAt)))).toEqual([]);
  });

  it("is refused while it has a Task or a Task waits for its answer, naming those the owner sees and counting the others", async () => {
    const held = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { assigneeId: magpie.id, status: "in_progress", homeId: workspace.channelId }));
    const asking = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { assigneeId: workspace.agentId, status: "waiting", waitingOn: "answer", waitingForId: magpie.id }),
    );
    const hiddenHome = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId, magpie.id]));
    await database.db.transaction((tx) => insertTask(tx, workspace.agentId, { assigneeId: magpie.id, status: "todo", homeId: hiddenHome.id }));
    // A closed one holds nothing up.
    await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { assigneeId: magpie.id, status: "done" }));

    const refused = await archive();

    expect(refused.status).toBe(409);
    expect(refused.error?.code).toBe("TASK_CONFLICT");
    expect(refused.error?.message).toBe(
      [
        `@${magpie.handle} cannot be archived while it has work:`,
        `  it has T-${held.number} (in progress)`,
        `  T-${asking.number} waits for its answer`,
        "  and 1 more Task you cannot see, for someone who sees it to settle",
        "Give its Tasks to someone else or close them, and have its questions answered or asked of someone else; then archive it.",
      ].join("\n"),
    );
    const [row] = await database.db.select({ archivedAt: actors.archivedAt }).from(actors).where(eq(actors.id, magpie.id));
    expect(row?.archivedAt).toBeNull();
  });

  it("refuses to give it a Task, have it claim one, reopen one it had, or ask it for an answer", async () => {
    const open = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { status: "todo" }));
    const had = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { assigneeId: magpie.id, status: "done" }));
    const mine = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { assigneeId: workspace.agentId, status: "in_progress" }));
    await archive();

    const created = await api.createTask(workspace.owner, { title: "For an archived agent", assignee: magpie.handle });
    expect(created.status).toBe(400);
    expect(created.error?.message).toBe(`@${magpie.handle} is archived: nobody can give it a Task. An owner can unarchive it in Manage → Agents.`);

    const given = await api.updateTask(workspace.owner, `T-${open.number}`, { assignee: magpie.handle });
    expect(given.status).toBe(400);
    expect(given.error?.message).toContain(`@${magpie.handle} is archived`);

    const claimed = await api.updateTask(magpie, `T-${open.number}`, { status: "in_progress" });
    expect(claimed.status).toBe(400);

    const reopened = await api.updateTask(workspace.owner, `T-${had.number}`, { status: "todo" });
    expect(reopened.status).toBe(400);

    const asked = await api.updateTask(workspace.agent, `T-${mine.number}`, { status: "waiting", waiting_on: "answer", waiting_for: magpie.handle });
    expect(asked.status).toBe(400);
    expect(asked.error?.message).toContain(`@${magpie.handle} is archived`);

    // A closed Task it had can still be changed otherwise.
    expect((await api.updateTask(workspace.owner, `T-${had.number}`, { title: "Renamed" })).status).toBe(200);
  });

  it("unarchived, is as it was: listed, given Tasks, and woken by what was left for it meanwhile", async () => {
    await archive();
    await api.send(workspace.owner, `@${magpie.handle}`, "while you were away");
    await orchestrator.reconcile();
    expect(startsFor(magpie)).toEqual([]);

    expect(actorsChanged).toBe(1);
    const back = await unarchive();

    expect(back.status).toBe(200);
    // Open pages are told both times: their sidebars and mention lists go by it.
    expect(actorsChanged).toBe(2);
    expect(back.body.agent.archived_at).toBeNull();
    expect(handles((await api.actors(workspace.owner)).body)).toContain(magpie.handle);
    await orchestrator.reconcile();
    expect(startsFor(magpie)).toHaveLength(1);
    expect((await api.createTask(workspace.owner, { title: "Welcome back", assignee: magpie.handle })).status).toBe(201);
    const [row] = await database.db.select({ model: actors.model, runner: actors.defaultRunnerId }).from(actors).where(eq(actors.id, magpie.id));
    expect(row).toEqual({ model: "opus", runner: workspace.runnerId });
  });

  it("is for agents only: a person's row cannot be archived", async () => {
    expect((await archive(workspace.owner.handle)).status).toBe(404);
    await expect(database.db.update(actors).set({ archivedAt: new Date() }).where(eq(actors.id, workspace.ownerId))).rejects.toThrow();
  });
});
