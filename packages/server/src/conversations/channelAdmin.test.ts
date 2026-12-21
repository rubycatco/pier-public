import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ChannelMembershipResponse, ManagedAgentsResponse, MessageDto, RunnersResponse, TaskDto } from "@pier/shared/protocol";

import { addToChannel, createAgent, createChannel, moveAgent, removeFromChannel, setAgentModel, setAgentRole } from "../admin.ts";
import { approvePairing } from "../auth/runnerPairing.ts";
import { createBackgroundRegistry } from "../background/backgroundRegistry.ts";
import type { Database } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, readStates, runners } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { ForbiddenError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type ApiResult } from "../http/testing.ts";
import { createRunLogs } from "../runs/runLogs.ts";
import { createRuntimeUsage } from "../runs/runtimeUsage.ts";
import { createSideQuestions } from "../runs/sideQuestions.ts";
import { carryOut, prepareAction } from "../tasks/waitingAction.ts";
import { renameChannel } from "./channelNames.ts";
import { setChannelGuide } from "./guides.ts";

let database: Database;
let api: ApiClient;
let announced: MessageDto[];
let workspace: Workspace;
/** An agent the owner made an admin; in no channel. */
let admin: TestActor;
/** Another agent, a member, in the workspace's public channel. */
let peer: TestActor;
/** The workspace's public channel, which the admin is not in. */
let open: string;
/** A private channel of the owner and the workspace's agent, which the admin is not in. */
let secret: { readonly id: string; readonly name: string };
let memoryRoot: string;
let app: ReturnType<typeof createApp>;
/** Daemons that take every request, and never answer. */
const send = (): boolean => true;

beforeAll(async () => {
  database = await createPgliteDatabase();
  memoryRoot = await mkdtemp(join(tmpdir(), "pier-channel-admin-"));
  app = createApp({
      db: database.db,
      isDraining: () => false,
      memoryRoot,
      onMessageSent: (message) => announced.push(message),
      background: createBackgroundRegistry({ db: database.db, send }),
      runLogs: createRunLogs({ db: database.db, send, timeoutMs: 50 }),
      sideQuestions: createSideQuestions({ db: database.db, send, isRunnerOnline: () => true, sweepEveryMs: 0 }),
      runtimeUsage: createRuntimeUsage({ db: database.db, send, isRunnerOnline: () => true, readWaitMs: 50, resetWaitMs: 50 }),
  });
  api = apiClient(app);
});
afterAll(async () => {
  await database.close();
  await rm(memoryRoot, { recursive: true, force: true });
});
beforeEach(async () => {
  announced = [];
  workspace = await database.db.transaction(seedWorkspace);
  ({ admin, peer, secret } = await database.db.transaction(async (tx) => {
    const made = await createActor(tx, "agent", { role: "admin" });
    const other = await createActor(tx, "agent");
    await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: other.id });
    const hidden = await createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]);
    return { admin: made, peer: other, secret: { id: hidden.id, name: hidden.name ?? "" } };
  }));
  open = workspace.channelName;
});

let counter = 0;
const fresh = (stem: string): string => `${stem}-${(counter += 1)}-${Date.now() % 100000}`;

const as = (caller: { token: string }) => ({
  create: (body: unknown) => api.call(caller.token, "POST", "/api/channels", { body }),
  rename: (channel: string, name: string) => api.call(caller.token, "PATCH", `/api/channels/${encodeURIComponent(channel)}`, { body: { name } }),
  add: (channel: string, handles: string[]) =>
    api.call<ChannelMembershipResponse>(caller.token, "POST", `/api/channels/${encodeURIComponent(channel)}/members`, { body: { handles } }),
  remove: (channel: string, handle: string) =>
    api.call<ChannelMembershipResponse>(caller.token, "DELETE", `/api/channels/${encodeURIComponent(channel)}/members/${handle}`),
  guide: (channel: string, doc: string | null) => api.setGuide(caller, `#${channel}`, doc),
  watch: (target: string, on: boolean, handle?: string) => api.watch(caller, target, on, handle),
  members: (channel: string) => api.call(caller.token, "GET", `/api/channels/${encodeURIComponent(channel)}/members`),
});

/** The newest message in the conversation, as stored. */
const newest = async (conversationId: string) => {
  const [row] = await database.db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.convSeq))
    .limit(1);
  return row;
};

const eventCount = async (conversationId: string): Promise<number> =>
  (await database.db.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.kind, "event")))).length;

/** Expects a record of the change, from `sender`, that is no news and asks nobody to read on. */
const expectRecord = async (conversationId: string, senderId: string, content: string) => {
  expect(await newest(conversationId)).toMatchObject({ kind: "event", senderId, content, countsUnread: false, breaksFreshness: false, mentions: [] });
  expect(announced.at(-1)).toMatchObject({ kind: "event", content, conversation_id: conversationId });
};

/** What a caller is told, with the name it asked for taken out: so that two answers about two names compare. */
const told = (result: ApiResult<unknown>, name: string) => [result.status, result.error?.code, result.error?.message.replaceAll(name, "<name>")];

describe("making an agent an admin", () => {
  it("is for owners alone, on the agent's settings, and takes effect for the agent's next request", async () => {
    const pick = workspace.agent;
    const setRole = (caller: { token: string }, handle: string, role: string) =>
      api.call<ManagedAgentsResponse>(caller.token, "PATCH", `/api/agents/${handle}`, { body: { role } });

    // No agent changes its own role or another's, an admin agent included.
    expect((await setRole(pick, pick.handle, "admin")).status).toBe(403);
    expect((await setRole(admin, pick.handle, "admin")).status).toBe(403);
    expect((await setRole(admin, admin.handle, "member")).status).toBe(403);
    expect((await setRole(workspace.owner, pick.handle, "owner")).status).toBe(400);
    expect((await setRole(workspace.owner, workspace.owner.handle, "admin")).error?.message).toBe(`No agent is called @${workspace.owner.handle}.`);

    expect((await as(pick).create({ name: fresh("before"), private: false })).status).toBe(403);
    const made = await setRole(workspace.owner, pick.handle, "admin");
    expect(made.status).toBe(200);
    expect(made.body.agents.find((agent) => agent.handle === pick.handle)).toMatchObject({ role: "admin" });
    expect((await api.actors(peer)).body.actors.find((actor) => actor.handle === pick.handle)).toMatchObject({ role: "admin" });
    expect((await api.actors(peer)).body.actors.find((actor) => actor.handle === workspace.owner.handle)).toMatchObject({ role: "owner" });

    // The same Run, before and after: the role is read on every request.
    const run = await database.db.transaction((tx) => startRun(tx, workspace));
    const asRun = { token: run.asRun.token };
    const viaRun = (name: string) =>
      api.call(asRun.token, "POST", "/api/channels", { body: { name, private: false }, headers: { "x-pier-run-id": run.asRun.runId } });
    const allowed = await viaRun(fresh("granted"));
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);

    expect((await setRole(workspace.owner, pick.handle, "member")).body.agents.find((agent) => agent.handle === pick.handle)).toMatchObject({
      role: "member",
    });
    const refused = await viaRun(fresh("revoked"));
    expect([refused.status, refused.error?.message]).toEqual([403, "Only an owner, or an agent an owner made an admin, may do that. Ask an admin agent (pier actors marks them) or the owner: pier manual owner says how."]);
  });
});

describe("what an agent that is only a member may do", () => {
  it("is what it could before: no channel is created or changed by it", async () => {
    const member = as(workspace.agent);
    expect((await member.create({ name: fresh("nope"), private: false })).status).toBe(403);
    expect((await member.rename(open, fresh("nope"))).status).toBe(403);
    expect((await member.add(open, [admin.handle])).status).toBe(403);
    expect((await member.remove(open, peer.handle)).status).toBe(403);
    expect((await member.guide(open, null)).status).toBe(403);
    expect((await member.watch(`#${open}`, true, peer.handle)).status).toBe(403);
    expect((await member.members(open)).status).toBe(200);
    expect(await eventCount(workspace.channelId)).toBe(0);
  });
});

describe("an admin agent managing a channel it can see", () => {
  it("creates one, and is in it, the owner too, and it is recorded there", async () => {
    const name = fresh("made");
    const made = await as(admin).create({ name, private: true, members: [`@${peer.handle}`] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ channel: { name, private: true } });
    // The owner joins, as one does any channel made this way. This database holds an owner for each workspace
    // seeded in it, of which one joins.
    const members = (made.body as { channel: { members: string[] } }).channel.members;
    expect(members).toHaveLength(3);
    expect(members).toEqual(expect.arrayContaining([admin.handle, peer.handle]));
    const owners = await database.db
      .select({ handle: actors.handle })
      .from(actors)
      .where(and(inArray(actors.handle, members), eq(actors.kind, "human"), eq(actors.role, "owner")));
    expect(owners).toHaveLength(1);
    const [row] = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.name, name));
    await expectRecord(row?.id ?? "", admin.id, `created #${name} (private) with @${peer.handle}`);
    expect((await as(admin).members(name)).status).toBe(200);
  });

  it("puts agents in a public channel it is not in, takes them out, renames it and binds its guide, each recorded once", async () => {
    const channel = as(admin);
    expect((await channel.members(open)).status).toBe(200);

    const added = await channel.add(open, [admin.handle, peer.handle]);
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ channel: `#${open}`, added: [admin.handle], already_in: [peer.handle] });
    await expectRecord(workspace.channelId, admin.id, `added @${admin.handle} to #${open}`);
    // Done again, it changes nothing and records nothing.
    const events = await eventCount(workspace.channelId);
    expect((await channel.add(open, [admin.handle])).body).toMatchObject({ added: [], already_in: [admin.handle] });
    expect(await eventCount(workspace.channelId)).toBe(events);

    const removed = await channel.remove(open, peer.handle);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.removed).toBe(peer.handle);
    expect(removed.body.members?.map((member) => member.handle).toSorted()).toEqual([admin.handle, workspace.agent.handle, workspace.owner.handle].toSorted());
    await expectRecord(workspace.channelId, admin.id, `removed @${peer.handle} from #${open}`);

    const doc = await api.createDoc(workspace.owner, { title: "How we work", content: "# Rules\n", home: `#${open}` });
    expect(doc.status).toBe(201);
    const ref = doc.body.doc.ref;
    expect((await channel.guide(open, ref)).status).toBe(200);
    await expectRecord(workspace.channelId, admin.id, `set ${ref} as the guide of #${open}`);
    const afterGuide = await eventCount(workspace.channelId);
    expect((await channel.guide(open, ref)).status).toBe(200);
    expect(await eventCount(workspace.channelId)).toBe(afterGuide);
    expect((await channel.guide(open, null)).body).toMatchObject({ guide: null });
    await expectRecord(workspace.channelId, admin.id, `removed the guide of #${open}`);

    const to = fresh("renamed");
    expect((await channel.rename(open, to)).status).toBe(200);
    // Renaming keeps what it meant before (T-96): news to whoever is in the channel.
    expect(await newest(workspace.channelId)).toMatchObject({ senderId: admin.id, content: `renamed #${open} to #${to}`, countsUnread: true });
  });

  it("sets what another agent in the channel watches, recorded only when it changes, and not in a thread", async () => {
    const watching = await as(admin).watch(`#${open}`, true, workspace.agent.handle);
    expect(watching.status, JSON.stringify(watching.body)).toBe(200);
    expect(watching.body).toEqual({ target: `#${open}`, handle: workspace.agent.handle, watching: true });
    await expectRecord(workspace.channelId, admin.id, `set @${workspace.agent.handle} to watch #${open}`);
    const events = await eventCount(workspace.channelId);
    expect((await as(admin).watch(`#${open}`, true, workspace.agent.handle)).status).toBe(200);
    expect(await eventCount(workspace.channelId)).toBe(events);
    expect((await as(admin).watch(`#${open}`, false, workspace.agent.handle)).body).toMatchObject({ watching: false });
    await expectRecord(workspace.channelId, admin.id, `set @${workspace.agent.handle} to standby in #${open}`);

    // An agent watching for itself is no change to the channel to record, as before.
    const own = await eventCount(workspace.channelId);
    expect((await as(workspace.agent).watch(`#${open}`, true)).status).toBe(200);
    expect(await eventCount(workspace.channelId)).toBe(own);

    // Only an agent that is in the channel watches it: an admin puts it in first.
    expect((await as(admin).watch(`#${open}`, true, admin.handle)).error?.code).toBe("INVALID_REQUEST");

    const root = await api.send(workspace.owner, `#${open}`, `@${workspace.agent.handle} look`);
    const thread = `#${open}:${root.body.message.conv_seq}`;
    expect((await api.send(workspace.agent, thread, "looking")).status).toBe(201);
    expect((await as(admin).watch(thread, false, workspace.agent.handle)).status).toBe(403);
    // Named by its id, it is still a thread.
    const threadId = (await api.read(workspace.agent, thread)).body.conversation.id;
    const byId = await as(admin).watch(threadId, false, workspace.agent.handle);
    expect([byId.status, byId.error?.message]).toEqual([
      403,
      "An admin agent changes what another agent watches in a channel, not in a thread: the agent follows a thread itself.",
    ]);
    const [state] = await database.db
      .select({ following: readStates.following })
      .from(readStates)
      .where(and(eq(readStates.actorId, workspace.agentId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, threadId)));
    expect(state?.following).toBe(true);
    // The owner still may, as before.
    expect((await as(workspace.owner).watch(thread, false, workspace.agent.handle)).status).toBe(200);
  });

  it("takes out another admin agent but never an owner, and may leave a private channel, whose members it then no longer sees", async () => {
    const other = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    await database.db.insert(conversationMembers).values([
      { conversationId: secret.id, actorId: admin.id },
      { conversationId: secret.id, actorId: other.id },
    ]);
    expect((await as(admin).remove(secret.name, other.handle)).status).toBe(200);
    const owner = await as(admin).remove(secret.name, workspace.owner.handle);
    expect([owner.status, owner.error?.message]).toEqual([403, `@${workspace.owner.handle} is an owner. Only an owner takes an owner out of a channel.`]);

    const left = await as(admin).remove(secret.name, admin.handle);
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body).toEqual({ channel: `#${secret.name}`, removed: admin.handle, members: null });
    await expectRecord(secret.id, admin.id, `left #${secret.name}`);
    // Gone: the channel is now one it cannot see.
    expect(told(await as(admin).members(secret.name), secret.name)).toEqual(told(await as(admin).members("no-such-channel"), "no-such-channel"));
  });
});

describe("an admin agent and a private channel it is not in", () => {
  it("is answered as about a channel that does not exist, by its name or a former one, whatever it asks", async () => {
    const former = secret.name;
    const renamed = fresh("hidden");
    expect((await as(workspace.owner).rename(former, renamed)).status).toBe(200);
    const missing = "no-such-channel";
    const doc = await api.createDoc(workspace.owner, { title: "Open rules", content: "# Rules\n" });
    const ref = doc.body.doc.ref;
    const asks: [string, (name: string) => Promise<ApiResult<unknown>>][] = [
      ["members", (name) => as(admin).members(name)],
      ["add itself", (name) => as(admin).add(name, [admin.handle])],
      ["add another", (name) => as(admin).add(name, [peer.handle])],
      ["remove", (name) => as(admin).remove(name, workspace.agent.handle)],
      ["rename", (name) => as(admin).rename(name, fresh("taken"))],
      ["guide", (name) => as(admin).guide(name, ref)],
      ["unbind guide", (name) => as(admin).guide(name, null)],
      ["watch", (name) => as(admin).watch(`#${name}`, true, workspace.agent.handle)],
    ];
    for (const [what, ask] of asks) {
      const expected = told(await ask(missing), missing);
      expect(told(await ask(renamed), renamed), `${what} by its name`).toEqual(expected);
      expect(told(await ask(former), former), `${what} by a former name`).toEqual(expected);
    }
    // Nothing changed and nothing was recorded.
    expect(await database.db.select().from(conversationMembers).where(eq(conversationMembers.conversationId, secret.id))).toHaveLength(2);
    expect(await eventCount(secret.id)).toBe(1);
  });

  it("binds no Doc it cannot see, answering as about a Doc that does not exist", async () => {
    const hidden = await api.createDoc(workspace.owner, { title: "Kept private", content: "# Secret\n", home: `#${secret.name}` });
    expect(hidden.status).toBe(201);
    const ref = hidden.body.doc.ref;
    const refused = await as(admin).guide(open, ref);
    const missing = await as(admin).guide(open, "D-99999");
    expect(told(refused, ref)).toEqual(told(missing, "D-99999"));
    expect(refused.error?.message).not.toContain(secret.name);
  });
});

/** An agent's memory over git, whose own route answers in plain text. */
async function git(caller: { readonly token: string }, handle: string): Promise<ApiResult<unknown>> {
  const response = await app.request(`/git/memory/${handle}.git/info/refs?service=git-upload-pack`, {
    headers: { authorization: `Basic ${Buffer.from(`pier:${caller.token}`).toString("base64")}` },
  });
  return { status: response.status, body: undefined, error: { code: "INVALID_REQUEST", message: await response.text() } };
}

describe("what being an admin gives an agent besides channels", () => {
  it("is nothing more: on every other check that lets an owner or admin through, an admin agent fares as a member agent", async () => {
    const member = await database.db.transaction((tx) => createActor(tx, "agent"));
    const run = await database.db.transaction((tx) => startRun(tx, workspace));
    const task = await api.createTask(workspace.owner, { title: "Deploy it", assignee: workspace.agent.handle });
    expect(task.status).toBe(201);
    const ref = task.body.task.ref;
    expect((await api.updateTask(workspace.agent, ref, { status: "in_progress" })).status).toBe(200);
    expect((await api.updateTask(workspace.agent, ref, { status: "waiting", waiting_on: "approval", waiting_note: "Deploy?" })).status).toBe(200);

    const checks: [string, (caller: TestActor) => Promise<ApiResult<unknown>>][] = [
      ["stop a Run", (caller) => api.call(caller.token, "POST", `/api/runs/${run.id}/stop`)],
      ["ask a side question", (caller) => api.call(caller.token, "POST", `/api/runs/${run.id}/side-questions`, { body: { question: "Hi?" } })],
      ["spend a limit reset", (caller) => api.call(caller.token, "POST", `/api/runners/${workspace.runnerId}/runtime-usage/codex/limit-reset`, { body: { idempotency_key: randomUUID() } })],
      ["approve a Task", (caller) => api.decideTask(caller, ref, "approve")],
      ["read another agent's memory", (caller) => api.call(caller.token, "GET", `/api/agents/${workspace.agent.handle}/memory`)],
      ["fetch another agent's memory", (caller) => git(caller, workspace.agent.handle)],
      ["list background processes", (caller) => api.call(caller.token, "GET", "/api/background")],
      ["list agents to manage", (caller) => api.call(caller.token, "GET", "/api/agents")],
    ];
    for (const [what, check] of checks) {
      const byMember = await check(member);
      const byAdmin = await check(admin);
      expect([byAdmin.status, byAdmin.error], what).toEqual([byMember.status, byMember.error]);
      expect(byAdmin.status, what).toBeGreaterThanOrEqual(400);
    }
    // Each reads its own memory, as before.
    expect((await api.call(admin.token, "GET", `/api/agents/${admin.handle}/memory`)).status).toBe(
      (await api.call(member.token, "GET", `/api/agents/${member.handle}/memory`)).status,
    );
  });
});

describe("one admin agent, from what it may do to what it may not (D-40 C)", () => {
  it("lists machines, reads their usage and Runs' transcripts, manages a channel it sees and asks for a change, but decides, reads and spends nothing else of the owner's", async () => {
    const run = await database.db.transaction((tx) => startRun(tx, workspace));
    const [runner] = await database.db.select({ name: runners.name }).from(runners).where(eq(runners.id, workspace.runnerId));

    // What it may do: list the machines, manage a channel it sees, ask the owner for a change in a Task of its own.
    const listed = await api.call<RunnersResponse>(admin.token, "GET", "/api/runners");
    expect(listed.status).toBe(200);
    expect(listed.body.runners.map((machine) => machine.id)).toContain(workspace.runnerId);
    expect((await as(admin).add(open, [admin.handle])).status).toBe(200);
    expect((await as(admin).watch(`#${open}`, true, peer.handle)).status).toBe(200);
    const created = await api.createTask(workspace.owner, { title: "Set up a helper", home: `#${open}`, assignee: admin.handle });
    expect(created.status).toBe(201);
    const ref = created.body.task.ref;
    expect((await api.updateTask(admin, ref, { status: "in_progress" })).status).toBe(200);
    const handle = fresh("helper");
    const asked = await api.updateTask(admin, ref, {
      status: "waiting",
      waiting_on: "approval",
      waiting_action: { kind: "create_agent", handle, runtime: "codex", runner: runner?.name, channels: [open] },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    const request: TaskDto = asked.body.task;
    expect(request.waiting_action).toMatchObject({ kind: "create_agent" });

    // It reads the machine's runtime usage, as it lists the machines (T-407): past the check, to a daemon that never answers.
    const usage = await api.call(admin.token, "GET", `/api/runners/${workspace.runnerId}/runtime-usage/codex`);
    expect(usage.error?.code).not.toBe("FORBIDDEN");
    expect(usage.error?.message).toMatch(/did not report Codex's usage in time/);
    const byMember = await api.call(workspace.agent.token, "GET", `/api/runners/${workspace.runnerId}/runtime-usage/codex`);
    expect([byMember.status, byMember.error?.code]).toEqual([403, "FORBIDDEN"]);

    // It reads another agent's Run transcript (T-408): past the check, to a daemon that never answers. A member
    // agent may not, its own Run's included.
    const logs = await api.call(admin.token, "GET", `/api/runs/${run.id}/logs`);
    expect(logs.error?.code).not.toBe("FORBIDDEN");
    expect(logs.error?.message).toMatch(/did not answer in time/);
    const ownLogs = await api.call(workspace.agent.token, "GET", `/api/runs/${run.id}/logs`);
    expect([ownLogs.status, ownLogs.error?.code]).toEqual([403, "FORBIDDEN"]);

    // What it may not: decide the request, spend a limit reset, read another agent's memory.
    const seen = { waiting_event_id: request.waiting_event_id };
    expect((await api.decideTask(admin, ref, "approve", seen)).status).toBe(403);
    const reset = await api.call(admin.token, "POST", `/api/runners/${workspace.runnerId}/runtime-usage/codex/limit-reset`, {
      body: { idempotency_key: randomUUID() },
    });
    expect(reset.status).toBe(403);
    expect((await api.call(admin.token, "GET", `/api/agents/${workspace.agent.handle}/memory`)).status).toBe(403);
    expect((await git(admin, workspace.agent.handle)).status).toBe(403);

    // Made a member before the owner approves what it asked as an admin: the decision is recorded, nothing is done.
    await database.db.update(actors).set({ role: "member" }).where(eq(actors.id, admin.id));
    const approved = await api.decideTask(workspace.owner, ref, "approve", seen);
    expect(approved.status).toBe(200);
    expect(await database.db.select().from(actors).where(eq(actors.handle, handle))).toEqual([]);
    const [event] = await database.db
      .select({ content: messages.content })
      .from(messages)
      .where(and(eq(messages.conversationId, request.workroom_conversation_id), eq(messages.kind, "event")))
      .orderBy(desc(messages.convSeq))
      .limit(1);
    expect(event?.content).toContain(`Not done: @${admin.handle} is no admin any more, so nothing was done.`);
  });

  it("leaves the owner's API token unable to do what only the signed-in owner may, and memory read where it was", async () => {
    const trends = await api.call(workspace.owner.token, "GET", "/api/tasks/day/trends?day=2026-12-01&tz=UTC");
    expect([trends.status, trends.error?.message]).toEqual([403, "Only the signed-in owner can read Task trends."]);

    // An agent reads its own memory; the daemon of its machine and the owner reach it too; another machine's does not.
    expect((await api.call(workspace.agent.token, "GET", `/api/agents/${workspace.agent.handle}/memory`)).status).toBe(200);
    expect((await git(workspace.agent, workspace.agent.handle)).status).toBe(200);
    expect((await git({ token: workspace.runnerToken }, workspace.agent.handle)).status).toBe(200);
    expect((await api.call(workspace.owner.token, "GET", `/api/agents/${workspace.agent.handle}/memory`)).status).toBe(200);
    const elsewhere = await database.db.transaction(seedWorkspace);
    expect((await git({ token: elsewhere.runnerToken }, workspace.agent.handle)).status).toBe(403);
  });
});

describe("the scope of workspace roles", () => {
  it("lets an owner outside a private channel manage members, guides and an agent's watch, but cannot resolve its name for renaming", async () => {
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [peer.id]));
    const name = hidden.name!;
    const owner = as(workspace.owner);
    expect((await owner.members(name)).status).toBe(200);
    expect((await owner.rename(name, fresh("new"))).error?.message).toBe(`No channel named #${name}.`);
    expect((await owner.guide(name, null)).status).toBe(200);
    expect((await owner.watch(`#${name}`, true, peer.handle)).status).toBe(200);
    expect((await owner.add(name, [admin.handle])).status).toBe(200);
    expect((await owner.remove(name, admin.handle)).status).toBe(200);
  });

  it("shows a public roster to a nonmember admin agent and adds membership hints to actor suggestions only after it joins", async () => {
    expect((await as(admin).members(open)).status).toBe(200);
    const before = await api.actors(admin, `#${open}`);
    expect(before.status).toBe(200);
    expect(before.body.actors.find((actor) => actor.id === peer.id)).not.toHaveProperty("in_channel");
    expect((await as(admin).add(open, [admin.handle])).status).toBe(200);
    expect((await api.actors(admin, `#${open}`)).body.actors.find((actor) => actor.id === peer.id)).toMatchObject({
      in_channel: true, joins_on_mention: false,
    });
  });

  it("refuses malformed privileged requests before validating their contents for human members, human admins and member agents", async () => {
    const human = await database.db.transaction((tx) => createActor(tx, "human"));
    const humanAdmin = await database.db.transaction((tx) => createActor(tx, "human", { role: "admin" }));
    for (const caller of [human, humanAdmin, peer]) {
      expect((await as(caller).create({})).error?.message).toBe("Only an owner, or an agent an owner made an admin, may do that. Ask an admin agent (pier actors marks them) or the owner: pier manual owner says how.");
      expect((await api.call(caller.token, "PATCH", "/api/agents/missing", { body: {} })).error?.message).toBe("Only the owner may do that. An agent asks the owner from a Task it has: pier manual owner says how.");
    }
  });
});

describe("authorization at the operation", () => {
  it("requires a channel manager even when called directly on a public channel", async () => {
    const caller = { ...peer, kind: "agent", role: "member" } as const;
    await database.db.transaction(async (tx) => {
      await expect(createChannel(tx, caller, { name: fresh("nope"), private: false, members: [] })).rejects.toThrow(ForbiddenError);
      await expect(renameChannel(tx, caller, { channel: open, name: fresh("nope") })).rejects.toThrow(ForbiddenError);
      await expect(addToChannel(tx, caller, { channel: open, handles: [admin.handle] })).rejects.toThrow(ForbiddenError);
      await expect(removeFromChannel(tx, caller, { channel: open, handle: peer.handle })).rejects.toThrow(ForbiddenError);
      await expect(setChannelGuide(tx, caller, { channel: open, doc: null })).rejects.toThrow(ForbiddenError);
    });
    expect(await eventCount(workspace.channelId)).toBe(0);
  });

  it("requires the owner for agent and runner administration when called outside HTTP", async () => {
    const caller = { ...admin, kind: "agent", role: "admin" } as const;
    await database.db.transaction(async (tx) => {
      await expect(createAgent(tx, caller, { handle: fresh("nope"), runtime: "claude" })).rejects.toThrow(ForbiddenError);
      await expect(setAgentRole(tx, caller, { handle: peer.handle, role: "admin" })).rejects.toThrow(ForbiddenError);
      await expect(setAgentModel(tx, caller, { handle: peer.handle, model: "another" })).rejects.toThrow(ForbiddenError);
      await expect(moveAgent(tx, caller, { handle: peer.handle, runner: "missing" })).rejects.toThrow(ForbiddenError);
      await expect(carryOut(tx, {
        kind: "create_agent", handle: fresh("nope"), model: null, effort: null, runtime: "claude",
        runner: { id: workspace.runnerId, name: "local" }, channels: [],
      }, { approvedBy: caller, askedBy: peer.handle, eventId: randomUUID(), decisionId: randomUUID(), pausesRunners: false, now: new Date() })).rejects.toThrow(ForbiddenError);
      await expect(prepareAction(tx, { ...peer, kind: "agent", role: "member" }, {
        kind: "create_agent", handle: fresh("nope"), runtime: "claude",
      })).rejects.toThrow(ForbiddenError);
      await expect(approvePairing(tx, caller, { code: "missing", name: "another" })).rejects.toThrow(ForbiddenError);
    });
  });
});
