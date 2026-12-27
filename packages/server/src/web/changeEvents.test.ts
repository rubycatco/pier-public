/**
 * What an open page is told of each change that shows on a Task or changes a wake (T-2118), by the whole server: that it
 * names the Tasks it is about, that it never says no wake changed when one did, and that what the page then reads is as
 * the change left it.
 */

import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import {
  DAEMON_CONNECT_PATH,
  SESSION_KEY_HEADER,
  TASK_PR_WATCH_FEATURE,
  WEB_SOCKET_PATH,
  type ConversationUpdatedEvent,
  type DaemonFrame,
  type PrStatusDto,
  type ServerFrame,
  type TasksResponse,
  type TaskUpdatedEvent,
  type WebServerFrame,
} from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, emptyDatabase, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { startServer, type PierServer } from "../server.ts";

let database: Database;
let workspace: Workspace;
let server: PierServer;
let api: ApiClient;
let now: Date;
/** A person in no private channel but those a test puts them in. */
let guest: TestActor;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  guest = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
  now = new Date();
  server = await start();
  api = apiClient({ request } as unknown as Hono);
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await server.close();
});

const start = (options: { readonly prWatchIntervalMs?: number } = {}) =>
  startServer({ db: database.db, port: 0, hostname: "127.0.0.1", orchestrator: { now: () => now }, ...options });

/** A connection of its own for each request: one kept open may be closed by the server just as the next request goes out on it. */
function request(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(server.url + path, { ...init, headers });
}

interface Page {
  /** What it was told since the last `forget`. */
  frames: WebServerFrame[];
}

async function open(actor: TestActor): Promise<Page> {
  const socket = new WebSocket(server.url.replace("http", "ws") + WEB_SOCKET_PATH);
  sockets.push(socket);
  const page: Page = { frames: [] };
  socket.on("message", (data) => page.frames.push(JSON.parse(data.toString()) as WebServerFrame));
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "auth", token: actor.token }));
  await expect.poll(() => page.frames.some((frame) => frame.type === "ready"), { timeout: 10_000 }).toBe(true);
  page.frames = [];
  return page;
}

/** The Tasks a page was told of, each once; `any` when told that any may have changed. */
const named = (page: Page): string[] =>
  [...new Set(page.frames.filter((frame): frame is TaskUpdatedEvent => frame.type === "task:updated").flatMap((frame) => frame.task_refs ?? ["any"]))].toSorted();

/** What the page was told of wakes with the messages in a conversation: `may have changed`, or `unchanged`. */
const wakesTold = (page: Page, conversationId: string): string[] =>
  page.frames
    .filter((frame): frame is ConversationUpdatedEvent => frame.type === "conv:updated" && frame.conversation_id === conversationId)
    .map((frame) => (frame.wakes_changed === false ? "unchanged" : "may have changed"));

/** Does it, and waits until what it leads to was told: `until` holds, and no more comes for a while. */
async function after(pages: readonly Page[], work: () => Promise<unknown>, until: () => boolean = () => pages.every((page) => page.frames.length > 0)): Promise<void> {
  for (const page of pages) page.frames = [];
  await work();
  await expect.poll(until, { timeout: 10_000 }).toBe(true);
  let count = -1;
  const told = () => pages.reduce((sum, page) => sum + page.frames.length, 0);
  while (count !== told()) {
    count = told();
    // oxlint-disable-next-line no-await-in-loop -- Waits for quiet.
    await sleep(100);
  }
}

const ok = async <T extends { readonly status: number; readonly error?: unknown }>(sent: Promise<T>): Promise<T> => {
  const answer = await sent;
  expect(answer.status, JSON.stringify(answer.error)).toBeLessThan(300);
  return answer;
};

const make = async (body: Record<string, unknown>) => (await ok(api.createTask(workspace.owner, body))).body.task;

/** A private channel the owner is in, with a Task, and a Task everyone sees that depends on it. */
async function hiddenAndOpen() {
  const channel = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
  const hidden = await make({ title: "Sell the harbour", home: `#${channel.name}` });
  const shown = await make({ title: "Paint the boats", home: null, depends_on: [hidden.ref] });
  return { channel: { id: channel.id, name: channel.name as string }, hidden, shown };
}

const rowsOf = async (reader: TestActor, ...refs: string[]) =>
  (await ok(api.call<TasksResponse>(reader.token, "GET", `/api/tasks?status=all&ref=${refs.join(",")}`))).body.tasks;

describe("a change to a Task", () => {
  it("names it, and with its status or title those that depend on it, to each who may see them", async () => {
    const { hidden, shown } = await hiddenAndOpen();
    const [owner, outside] = [await open(workspace.owner), await open(guest)];
    const both = [hidden.ref, shown.ref].toSorted();

    // Its status shows on the other, also to who is not told which Task that is about.
    await after([owner, outside], () => ok(api.updateTask(workspace.owner, hidden.ref, { status: "in_progress" })));
    expect([named(owner), named(outside)]).toEqual([both, [shown.ref]]);
    expect((await rowsOf(guest, hidden.ref, shown.ref)).map((task) => task.depends_on)).toEqual([[{ ref: hidden.ref, title: null, status: "in_progress" }]]);

    // Its title shows there only to who sees it too, and its labels nowhere.
    await after([owner], () => ok(api.updateTask(workspace.owner, hidden.ref, { title: "Sell the pier" })));
    expect([named(owner), named(outside)]).toEqual([both, [shown.ref]]);
    outside.frames = [];
    await after([owner], () => ok(api.updateTask(workspace.owner, hidden.ref, { labels: { area: "port" } })));
    expect([named(owner), named(outside)]).toEqual([[hidden.ref], []]);

    // Done, it holds the other up no more, whose workroom says so.
    await after([owner, outside], () => ok(api.updateTask(workspace.owner, hidden.ref, { status: "done", result: "Sold." })));
    expect([named(owner), named(outside)]).toEqual([both, [shown.ref]]);
    await after([owner, outside], () => ok(api.call(workspace.owner.token, "POST", `/api/tasks/${hidden.ref}/reopen`, { body: { note: "Again." } })));
    expect([named(owner), named(outside)]).toEqual([both, [shown.ref]]);
  });

  it("names a new one, and one whose dependencies changed, alone", async () => {
    const { hidden, shown } = await hiddenAndOpen();
    const [owner, outside] = [await open(workspace.owner), await open(guest)];
    let made = "";
    await after([owner], async () => {
      made = (await make({ title: "Count the boats", home: hidden.home?.target })).ref;
    });
    expect([named(owner), named(outside)]).toEqual([[made], []]);
    await after([owner, outside], () => ok(api.updateTask(workspace.owner, shown.ref, { remove_dependencies: [hidden.ref] })));
    expect([named(owner), named(outside)]).toEqual([[shown.ref], [shown.ref]]);
  });

  it("names the one put off, and brought back, as what waits on its person", async () => {
    const { hidden, shown } = await hiddenAndOpen();
    await ok(api.updateTask(workspace.owner, hidden.ref, { status: "in_progress" }));
    const asked = (await ok(api.updateTask(workspace.owner, hidden.ref, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "To whom?" }))).body.task;
    const web = await api.webLogin(workspace.owner, new URL(server.url).host);
    const headers = { cookie: web.cookie, [SESSION_KEY_HEADER]: web.sessionKey, origin: server.url };
    const [owner, outside] = [await open(workspace.owner), await open(guest)];
    const later = `/api/inbox/later/${asked.workroom_conversation_id}`;

    await after([owner], () => ok(api.call(undefined, "PUT", later, { body: { for: "someday", waiting_event_id: asked.waiting_event_id }, headers })));
    expect([named(owner), named(outside)]).toEqual([[hidden.ref], []]);
    await after([owner], () => ok(api.call(undefined, "DELETE", later, { headers })));
    expect([named(owner), named(outside)]).toEqual([[hidden.ref], []]);
    expect(shown.ref).not.toBe(hidden.ref);
  });

  it("names the one an agent has yet to come to, and what waits elsewhere names none", async () => {
    const owner = await open(workspace.owner);
    let ref = "";
    // Its agent's machine is not connected.
    await after([owner], async () => {
      ref = (await make({ title: "Wind the clock", home: null, assignee: workspace.agent.handle })).ref;
      await server.orchestrator.reconcile();
    });
    expect(named(owner)).toEqual([ref]);
    expect((await rowsOf(workspace.owner, ref))[0]?.queued_wake?.reason).toBe("runner_offline");

    await after([owner], async () => {
      await ok(api.send(workspace.owner, `#${workspace.channelName}`, { content: `@${workspace.agent.handle} hello` }));
      await server.orchestrator.reconcile();
    }, () => owner.frames.some((frame) => frame.type === "run:status"));
    expect(named(owner)).toEqual([]);
  });
});

describe("news of a pull request", () => {
  it("names the Task, whose row shows the ones watched, though nothing but its workroom changed (T-2122)", async () => {
    await server.close();
    server = await start({ prWatchIntervalMs: 20 });
    const task = await make({ title: "Mend the crane", home: null, assignee: workspace.agent.handle });
    const run = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: task.workroom_conversation_id, taskId: task.id }));
    await ok(api.recordWorkspace(run.asRun, task.ref, { repo_path: "/home/alice/harbour", path: `/home/alice/worktrees/${task.ref}`, branch: `pier/${task.ref}` }));
    await ok(api.updateTask(run.asRun, task.ref, { status: "in_progress" }));

    let prs: PrStatusDto[] = [];
    let asked = 0;
    const daemon = new WebSocket(server.url.replace("http", "ws") + DAEMON_CONNECT_PATH, { headers: { authorization: `Bearer ${workspace.runnerToken}` } });
    sockets.push(daemon);
    const say = (frame: DaemonFrame): void => daemon.send(JSON.stringify(frame));
    daemon.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      if (frame.type !== "task:pr_watch_request") return;
      asked += 1;
      say({ type: "task:pr_watch", request_id: frame.request_id, tasks: [{ task_ref: task.ref, prs }] });
    });
    await once(daemon, "open");
    const owner = await open(workspace.owner);
    // What its coming online alone changes is told first.
    await after([owner], async () => say({ type: "runner:ready", runner_version: "test", active_run_ids: [run.id], features: [TASK_PR_WATCH_FEATURE] }), () => asked > 1);

    const pr: PrStatusDto = { repo: "example/harbour", number: 7, url: "https://github.com/example/harbour/pull/7", state: "open", head: "a".repeat(40) };
    for (const [state, watched] of [["open", ["example/harbour#7"]], ["closed", []]] as const) {
      // oxlint-disable-next-line no-await-in-loop -- It is open, and then closed.
      await after([owner], async () => {
        // Asked for later than the last, as what a reading says of one asked for before is old.
        now = new Date(now.getTime() + 1_000);
        prs = [{ ...pr, state }];
      }, () => wakesTold(owner, task.workroom_conversation_id).length > 0);
      expect(named(owner), state).toEqual([task.ref]);
      // oxlint-disable-next-line no-await-in-loop -- As the change left it.
      expect((await rowsOf(workspace.owner, task.ref))[0]?.watched_prs?.map((each) => each.pr)).toEqual(watched);
    }
  });
});

/** What the guest reads of the two Tasks and the agent's wake in the channel. */
const read = async (hidden: string, shown: string) => ({
  tasks: (await rowsOf(guest, hidden, shown)).map((task) => [task.ref, task.depends_on.map((link) => link.title)]).toSorted(),
  wakes: (await ok(api.wakes(guest))).body.wakes.map((wake) => wake.reason),
});

async function withWake() {
  const world = await hiddenAndOpen();
  await database.db.transaction((tx) => joinConversation(tx, world.channel.id, workspace.agentId));
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: world.channel.id }));
  await ok(api.setWake(run.asRun, { in_seconds: 3_600, reason: "look at the tide" }));
  return {
    ...world,
    inside: { tasks: [[world.hidden.ref, []], [world.shown.ref, [world.hidden.title]]].toSorted(), wakes: ["look at the tide"] },
    outside: { tasks: [[world.shown.ref, [null]]], wakes: [] },
  };
}

describe("a change to who is in a channel", () => {
  it("has whoever was added or removed read all Tasks and wakes again, and nobody else", async () => {
    const { channel, hidden, shown, inside, outside } = await withWake();
    const [owner, theirs] = [await open(workspace.owner), await open(guest)];
    expect(await read(hidden.ref, shown.ref)).toEqual(outside);

    const members = `/api/channels/${encodeURIComponent(channel.name)}/members`;
    await after([owner, theirs], () => ok(api.call(workspace.owner.token, "POST", members, { body: { handles: [guest.handle] } })));
    expect([named(owner), named(theirs)]).toEqual([[], ["any"]]);
    expect(await read(hidden.ref, shown.ref)).toEqual(inside);

    await after([owner, theirs], () => ok(api.call(workspace.owner.token, "DELETE", `${members}/${guest.handle}`)));
    expect([named(owner), named(theirs)]).toEqual([[], ["any"]]);
    expect(await read(hidden.ref, shown.ref)).toEqual(outside);
  });

  it("does so for one the owner's mention put there, from the channel or a thread in it", async () => {
    const { channel, hidden, shown, inside } = await withWake();
    const [owner, theirs] = [await open(workspace.owner), await open(guest)];
    const { body } = await ok(api.send(workspace.owner, `#${channel.name}`, { content: "Who sails?" }));

    await after([owner, theirs], () => ok(api.send(workspace.owner, `#${channel.name}:${body.message.conv_seq}`, { content: `@${guest.handle} do you?` })));
    expect([named(owner), named(theirs)]).toEqual([[], ["any"]]);
    expect(await read(hidden.ref, shown.ref)).toEqual(inside);
  });

  it("tells everyone when the channel is archived: its Tasks show it, and its wakes are off", async () => {
    const { channel, hidden } = await withWake();
    const owner = await open(workspace.owner);
    await after([owner], () => ok(api.archiveChannel(workspace.owner, channel.id)));
    expect(named(owner)).toEqual(["any"]);
    expect(wakesTold(owner, channel.id)).not.toContain("unchanged");
    expect((await rowsOf(workspace.owner, hidden.ref))[0]?.home?.archived_at).toBeDefined();
    expect((await ok(api.wakes(workspace.owner))).body.wakes).toEqual([]);
  });
});

const list = async () => (await ok(api.wakes(workspace.owner))).body.wakes.map((wake) => wake.number);
const runIn = async (targetConversationId: string, taskId?: string) =>
  (await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId, ...(taskId === undefined ? {} : { taskId }) }))).asRun;

describe("a message says that no wake changed", () => {
  it("when it is only a message, or a change to a Task that closes none with wakes", async () => {
    const owner = await open(workspace.owner);
    await after([owner], () => ok(api.send(workspace.owner, `#${workspace.channelName}`, { content: "Good morning." })));
    expect(wakesTold(owner, workspace.channelId)).toEqual(["unchanged"]);

    const task = await make({ title: "Sweep the deck", home: null });
    for (const body of [{ title: "Sweep both decks" }, { status: "in_progress" }, { status: "done", result: "Swept." }]) {
      // oxlint-disable-next-line no-await-in-loop -- One change after another.
      await after([owner], () => ok(api.updateTask(workspace.owner, task.ref, body)), () => wakesTold(owner, task.workroom_conversation_id).length > 0);
      expect(new Set(wakesTold(owner, task.workroom_conversation_id))).toEqual(new Set(["unchanged"]));
    }
  });

  it("never when one was set, called off, came due, or ended with its Task", async () => {
    const owner = await open(workspace.owner);
    const inChannel = await runIn(workspace.channelId);
    const told = () => wakesTold(owner, workspace.channelId);

    await after([owner], () => ok(api.setWake(inChannel, { in_seconds: 600, reason: "one" })));
    expect(told()).toEqual(["may have changed"]);
    const [first] = await list();
    await after([owner], () => ok(api.cancelWake(workspace.owner, first ?? 0)));
    expect([told(), await list()]).toEqual([["may have changed"], []]);

    // One with a rule stays listed and moves on, also when the last return is still to be done and nothing is posted.
    await ok(api.setWake(inChannel, { every: "1h", reason: "again and again" }));
    for (let hour = 1; hour <= 2; hour += 1) {
      now = new Date(now.getTime() + 61 * 60_000);
      // oxlint-disable-next-line no-await-in-loop -- Each hour comes after the one before.
      await after([owner], () => server.orchestrator.reconcile(), () => told().length > 0);
      expect(told()).toContain("may have changed");
    }

    const task = await make({ title: "Mind the lamp", home: null, assignee: workspace.agent.handle });
    await ok(api.setWake(await runIn(task.workroom_conversation_id, task.id), { in_seconds: 600, reason: "is it lit" }));
    expect(await list()).toHaveLength(2);
    await after([owner], () => ok(api.updateTask(workspace.owner, task.ref, { status: "canceled", result: "It broke." })));
    expect(wakesTold(owner, task.workroom_conversation_id)).toContain("may have changed");
    expect(await list()).toHaveLength(1);
  });

  it("nor when one ended with nothing said: where its agent no longer is, come due or called off", async () => {
    const { channel } = await hiddenAndOpen();
    await database.db.transaction((tx) => joinConversation(tx, channel.id, workspace.agentId));
    const run = await runIn(channel.id);
    await ok(api.setWake(run, { in_seconds: 600, reason: "due" }));
    const { body } = await ok(api.setWake(run, { in_seconds: 6_000, reason: "called off" }));
    await ok(api.call(workspace.owner.token, "DELETE", `/api/channels/${encodeURIComponent(channel.name)}/members/${workspace.agent.handle}`));
    expect(await list()).toHaveLength(2);
    const owner = await open(workspace.owner);

    await after([owner], () => ok(api.cancelWake(workspace.agent, body.wake.number)));
    expect([wakesTold(owner, channel.id), await list()]).toEqual([["may have changed"], [body.wake.number - 1]]);

    now = new Date(now.getTime() + 11 * 60_000);
    await after([owner], () => server.orchestrator.reconcile(), () => wakesTold(owner, channel.id).length > 0);
    expect([wakesTold(owner, channel.id), await list()]).toEqual([["may have changed"], []]);
  });
});
