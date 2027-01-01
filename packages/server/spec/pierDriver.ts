/**
 * Speaks the driver protocol of the public spec's checks (checks/DRIVER.md) for Pier itself. The server's own code
 * runs in this process over a real Postgres, with this file in the place of the daemon.
 *
 * `openPierDriver` answers requests in the process that calls it. Run as a program, for the checks that kill the server,
 * it reads them from stdin: `SPEC_DATABASE_URL=… STATE_DIR=<dir> node packages/server/spec/pierDriver.ts`. Either way `setup`
 * empties the database it is given, which has to be one made for a test.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { eq, inArray, sql } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES, CLAUDE_ACCOUNT_UNCONFIRMED, CLAUDE_ACCOUNTS_FEATURE, outcomeOf, OWN_CLAUDE_ACCOUNT, REFS_PATH, SEEN_MESSAGE_IDS_HEADER, SEEN_PARENT_FROM_SEQ_HEADER, SEEN_UP_TO_SEQ_HEADER } from "@pier/shared/protocol";
import type { AgentMemoryFileResponse, AgentMemoryLogResponse, AgentMemoryResponse, DeliveredMessages, MessageDto, ReadMessagesResponse, RefsResponse, RunDeliverFrame, RunStartFrame, ServerFrame, TaskDto, TokenUsage, UnseenMessagesResponse } from "@pier/shared/protocol";

import { gitMemory, type AgentMemory } from "../../daemon/src/memory/agentMemory.ts";
import { SeenCursors } from "../../daemon/src/proxy/seenCursors.ts";
import { connectDatabase } from "../src/db/client.ts";
import { conversations, docComments, docs, messages, obligations, runners, runs, tasks, wakeTraces, wakeTraceSources, actors } from "../src/db/schema.ts";
import { createActor, createConversation, emptyDatabase, firstRow, localTestServerUrl, seedWorkspace } from "../src/db/testing.ts";
import { createApp } from "../src/http/app.ts";
import { apiClient, type ApiResult } from "../src/http/testing.ts";
import { createOrchestrator } from "../src/runs/orchestrator.ts";
import { createWaitingWakesRegistry } from "../src/runs/waitingWakes.ts";
import { calledModels, fullName } from "./pierModels.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };
/** What the spec calls Pier's reasons. */
const WHY: Readonly<Record<string, string>> = {
  question: "question", task_change: "task", workroom: "workroom", asked_chat: "asked", dm: "direct", mention: "mention", watched: "watched", follower: "followed", own_wake: "return",
};

const git = async (...args: readonly string[]): Promise<unknown> =>
  promisify(execFile)("git", args, { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

/** A delivery as `wakes` reports it, and its number in its Run. */
interface Handed {
  readonly seq: number;
  /** The ids of the messages it showed. */
  readonly shown: readonly string[];
  readonly text: string;
  readonly report: { readonly agent: string; readonly messages: readonly string[]; readonly [key: string]: unknown };
}
interface Turn {
  readonly runId: string;
  readonly number: number;
  open: boolean;
  /** What it was given, the oldest first. */
  readonly given: Handed[];
}
/** A Run the daemon has, and the session of the agent program it is in. */
interface KeptRun {
  readonly agent: string;
  session: string;
  /** The session has been given nothing yet. */
  awaitsFirstInput: boolean;
  /** What Pier calls the account it was told to use. */
  readonly account: string;
  /** It ends when its turn has: its agent is to use another account. */
  leaves?: true;
}
/** What the daemon would still know after the server died. */
interface Kept {
  /** Each agent's id, by handle. */
  readonly agents: Record<string, string>;
  readonly runs: Record<string, KeptRun>;
  /** The sessions the agent program has, by agent. */
  readonly sessions: Record<string, string[]>;
  /** What reached the daemon too late for the turn it was sent to: each begins a turn of its own. */
  late: { readonly runId: string; readonly handed: Handed }[];
  readonly runnerId: string;
  readonly runnerToken: string;
  readonly tokens: Record<string, string>;
  /** Messages that came from `send`. */
  readonly sent: string[];
  readonly turns: Record<string, Turn>;
  /** Who is signed in to each account of the machine, its own first; none for a scenario that has no accounts. */
  readonly accounts: Record<string, { who: string; gone: boolean }>;
  /** The models that can be called; none for a scenario that has none. */
  readonly models: readonly string[];
  /** The calls of models, by the line that records each. */
  readonly calls: Record<string, string>;
  /** How many seats an agent has for everything but its own Tasks, where the scenario says so. */
  talks?: number;
  /** How far the clock is ahead of the computer's, in ms: `pass` moves it. */
  ahead: number;
  /** What each Run saw, in order. */
  readonly seen: Record<string, ({ readonly delivered: DeliveredMessages } | { readonly read: string; readonly page: ReadMessagesResponse } | { readonly sent: string; readonly message: MessageDto } | { readonly held: string; readonly refusal: UnseenMessagesResponse })[]>;
}

type Caller = { readonly token: string; readonly runId?: string };
type Request = Readonly<Record<string, unknown>>;
const text = (value: unknown): string => {
  if (typeof value !== "string") throw new Error(`Expected a string, got ${JSON.stringify(value)}`);
  return value;
};

export interface PierDriver {
  /** Answers one request as DRIVER.md says, never by throwing. */
  call(request: Request): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** A rule of Pier's forbade it, and nothing changed. */
class Refused extends Error {}
const done = <T>(result: ApiResult<T>): T => {
  const said = `HTTP ${result.status}: ${JSON.stringify(result.error)}`;
  if (result.status >= 400 && result.status < 500) throw new Refused(said);
  if (result.status >= 300) throw new Error(said);
  return result.body;
};
/** Of all a Task asks, what it asked last. */
const askedLast = (task: TaskDto) => task.asks?.at(-1)?.waiting_event_id;
const notWoken = (body: { readonly not_woken?: { readonly handles: readonly string[] } | undefined }) => ({ not_woken: [...(body.not_woken?.handles ?? [])] });

const memoryFile = (request: Request): string => (request.file === "main" ? "MEMORY.md" : text(request.file));

/** Pier behind the driver protocol. It keeps what a daemon would in `stateFile`, when it has one, and goes on from there. */
export function openPierDriver(databaseUrl: string, stateFile?: string): PierDriver {
  if (!new URL(localTestServerUrl(databaseUrl)).pathname.startsWith("/pier_test_")) throw new Error("The checks empty the database they are given: it has to be one made for a test.");
  let kept: Kept | undefined = stateFile !== undefined && existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as Kept) : undefined;
  const world = (): Kept => {
    if (kept === undefined) throw new Error("Not set up yet");
    return kept;
  };

  /** Where the agents' memory is, the server's side of it and the machine's. It has to outlive a server that is killed. */
  const filesAt = stateFile === undefined ? mkdtempSync(path.join(tmpdir(), "pier-spec-")) : path.dirname(stateFile);
  const memoryRoot = path.join(filesAt, "memory");
  const directoryOf = (agent: string): string => path.join(filesAt, "agents", agent);

  let frames: ServerFrame[] = [];
  const clock = (): Date => new Date(Date.now() + (kept?.ahead ?? 0));
  const database = connectDatabase(databaseUrl, { maxConnections: 4 });
  const waitingWakes = createWaitingWakesRegistry();
  const orchestratorFor = (talks: number | undefined) => createOrchestrator({
    db: database.db,
    accountUsage: {
      // Every account has plenty left as far as it can be read: here the agent program alone says that one ran out.
      of: () => ({ last: { readAt: clock().getTime(), usage: { status: "available", rate_limited: false, windows: [{ id: "five_hour", label: "5 hours", used_ratio: 0.1 }] } } }),
      read: () => Promise.resolve(),
    },
    send: (_runner, frame) => {
      frames.push(frame);
      return true;
    },
    config: { backoffBaseMs: 1, backoffMaxMs: 1, defaultTaskSlots: 50, talksPerAgent: talks ?? 1, now: clock },
    waitingWakes,
  });
  let orchestrator = orchestratorFor(kept?.talks);
  const called = calledModels(database.db, clock);
  // Nothing asks for a pass here: `wakes` alone does, so that what is under way does not depend on timing.
  const apiFor = () => apiClient(createApp({ db: database.db, isDraining: () => false, waitingWakes, isRunnerOnline: () => true, runnerPauses: orchestrator, defaultTaskSlots: 50, memoryRoot, now: clock, execs: called.execs }));
  let api = apiFor();

  const liveRuns = async (): Promise<string[]> => (await database.db.select({ id: runs.id }).from(runs).where(inArray(runs.status, [...ACTIVE_RUN_STATUSES]))).map((run) => run.id);
  const hasAccounts = (): boolean => Object.keys(world().accounts).length > 0;
  const ready = (active: readonly string[]): Promise<void> => orchestrator.handleFrame(world().runnerId, { type: "runner:ready", runner_version: "spec", active_run_ids: active, ...(hasAccounts() ? { features: [CLAUDE_ACCOUNTS_FEATURE] } : {}) });
  /** The machine's own account has one name in Pier, whatever a scenario calls it. */
  const nameInPier = (account: string): string => (account === Object.keys(world().accounts)[0] ? OWN_CLAUDE_ACCOUNT : account);
  /** The daemon says who is signed in to its accounts. */
  const reportAccounts = async (): Promise<void> => {
    const accounts = Object.entries(world().accounts).map(([name, { who, gone }]) => ({ name: nameInPier(name), ...(gone ? { problem: "signed_out" as const } : { who }) }));
    await orchestrator.claudeAccountsReported(world().runnerId, { directory: "/accounts", accounts });
  };
  /**
   * The machine takes work only during `wakes`. A turn's end and a daemon that says it is ready make Pier look for work at
   * once, and what it began then would begin between two requests, sooner or later as the computer is less or more busy.
   */
  const takeWork = async (): Promise<void> => ready(await liveRuns());
  const takeNoWork = (): Promise<void> => orchestrator.handleFrame(world().runnerId, { type: "runner:draining" });

  const turnOf = (id: string): Turn => {
    const turn = world().turns[id];
    if (turn === undefined) throw new Error(`No turn ${id}`);
    return turn;
  };

  const callerOf = (request: Request): Caller => {
    if (request.turn === undefined) return { token: world().tokens[text(request.by)] ?? "" };
    return { token: world().runnerToken, runId: turnOf(text(request.turn)).runId };
  };

  const memories = new Map<string, AgentMemory>();
  /**
   * The agent's memory as the daemon keeps it, or undefined while nobody has written to it, which spares the scenarios
   * that have no memory a dozen processes a turn. The sessions there were until then have seen that there was nothing.
   */
  async function memoryOf(agent: string, { make = false } = {}): Promise<AgentMemory | undefined> {
    const known = memories.get(agent);
    if (known !== undefined) return known;
    const remoteUrl = path.join(memoryRoot, `${world().agents[agent]}.git`);
    const there = existsSync(remoteUrl);
    if (!there && !make) return undefined;
    if (!there) await git("init", "--quiet", "--bare", "--initial-branch=main", remoteUrl);
    const memory = gitMemory({ directory: directoryOf(agent), gitDirectory: path.join(filesAt, "git", agent), handle: agent, remoteUrl, tidyIntervalMs: 0 });
    memories.set(agent, memory);
    if (there) return memory;
    const atWork = new Set(Object.values(world().turns).flatMap((turn) => (turn.open ? [world().runs[turn.runId]?.session] : [])));
    for (const session of (world().sessions[agent] ?? []).toSorted((a, b) => Number(atWork.has(a)) - Number(atWork.has(b)))) {
      await memory.markSeen(session);
      if (!atWork.has(session)) await memory.afterTurn(session);
    }
    return memory;
  }
  /** What the session is shown of the agent's memory above the input its next turn begins with. */
  async function rememberedBy(run: KeptRun): Promise<string> {
    const memory = await memoryOf(run.agent);
    await memory?.bringUpToDate();
    const shown = await (run.awaitsFirstInput ? memory?.indexBlock() : memory?.updateBlockFor(run.session));
    await memory?.markSeen(run.session, shown?.asOf);
    run.awaitsFirstInput = false;
    return shown?.text ?? "";
  }
  /** Whether it is the agent itself that asks, in a turn: it uses the files in its directory, as any program would. */
  const isItself = (request: Request): boolean => request.turn !== undefined && world().runs[turnOf(text(request.turn)).runId]?.agent === request.agent;
  /** Reads through the API, which says who may see the memory. */
  const memoryApi = async <T>(request: Request, rest: string): Promise<T> => {
    const { token, runId } = callerOf(request);
    return done(await api.call<T>(token, "GET", `/api/agents/${text(request.agent)}/memory${rest}`, { headers: runId === undefined ? {} : { "x-pier-run-id": runId } }));
  };
  const seenBy = (runId: string): SeenCursors => {
    const cursors = new SeenCursors();
    for (const entry of world().seen[runId] ?? []) {
      if ("delivered" in entry) cursors.recordDelivered(entry.delivered);
      else if ("read" in entry) cursors.recordRead(entry.read, entry.page);
      else if ("held" in entry) cursors.recordRefusal(entry.held, entry.refusal);
      else cursors.recordSent(entry.sent, entry.message);
    }
    return cursors;
  };
  const saw = (runId: string, entry: Kept["seen"][string][number]): void => {
    (world().seen[runId] ??= []).push(entry);
  };

  async function placeOf(messageId: string): Promise<{ readonly target: string; readonly seq: number }> {
    const row = firstRow(await database.db.select({ name: conversations.name, seq: messages.convSeq }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(eq(messages.id, messageId)));
    return { target: `#${row.name}`, seq: row.seq };
  }
  /** A message named so that whoever cannot see it is refused by Pier and not by this file. */
  async function citedOf(messageId: string): Promise<{ readonly target: string; readonly seq: number }> {
    const row = firstRow(await database.db.select({ target: messages.conversationId, seq: messages.convSeq }).from(messages).where(eq(messages.id, messageId)));
    return { target: row.target, seq: row.seq };
  }
  const refOf = async (taskId: string): Promise<string> => `T-${firstRow(await database.db.select({ number: tasks.taskNumber }).from(tasks).where(eq(tasks.id, taskId))).number}`;
  const docRefOf = async (docId: string): Promise<string> => `D-${firstRow(await database.db.select({ number: docs.docNumber }).from(docs).where(eq(docs.id, docId))).number}`;
  const idOfDoc = async (ref: string): Promise<string> => firstRow(await database.db.select({ id: docs.id }).from(docs).where(eq(docs.docNumber, Number(ref.slice(2))))).id;
  async function targetOf(place: Record<string, string>): Promise<string> {
    if (place.channel !== undefined) return `#${place.channel}`;
    if (place.direct !== undefined) return `@${place.direct}`;
    if (place.task !== undefined) return refOf(place.task);
    if (place.doc !== undefined) return docRefOf(place.doc);
    const root = await placeOf(text(place.thread));
    return `${root.target}:${root.seq}`;
  }

  const idOfTask = async (ref: string): Promise<string> => firstRow(await database.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.taskNumber, Number(ref.slice(2))))).id;
  /** An entry of a conversation as DRIVER.md shows it. */
  async function itemOf(message: MessageDto): Promise<Record<string, unknown>> {
    const said = { by: message.sender_handle, text: message.content };
    if (message.kind === "chat") {
      const carried = (message.doc_changes ?? []).map(async (each) => {
        const doc = await idOfDoc(each.doc_ref);
        return each.spans.map(({ from, to }) => ({ doc, from: from ?? 0, to }));
      });
      return { kind: "message", id: message.id, ...said, ...(carried.length === 0 ? {} : { changed: (await Promise.all(carried)).flat() }) };
    }
    if (message.kind !== "projection") return { kind: "event", ...said };
    const state = [["waits for", "waiting"], ["is done", "done"], ["was canceled", "canceled"]].find(([words]) => message.content.startsWith(`${message.task_ref} ${words}`))?.[1] ?? "created";
    return { kind: "report", task: await idOfTask(text(message.task_ref)), state, ...said };
  }
  const idsOf = async (list: readonly MessageDto[]): Promise<unknown[]> => (await Promise.all(list.map(itemOf))).flatMap((item) => (item.kind === "event" ? [] : [item.id ?? item.task]));

  /** Where a turn is, as the spec names it. */
  async function whereIs(conversationId: string, agentId: string): Promise<Record<string, string>> {
    const place = firstRow(await database.db.select().from(conversations).where(eq(conversations.id, conversationId)));
    if (place.kind === "channel") return { channel: place.name ?? "" };
    if (place.kind === "thread") return { thread: place.parentMessageId ?? "" };
    if (place.kind === "dm") {
      const members = (await database.db.execute(sql`SELECT a.id, a.handle FROM conversation_members m JOIN actors a ON a.id = m.actor_id WHERE m.conversation_id = ${conversationId}`)) as unknown as { rows: { id: string; handle: string }[] };
      return { direct: members.rows.find((member) => member.id !== agentId)?.handle ?? "" };
    }
    if (place.kind === "doc") return { doc: firstRow(await database.db.select({ id: docs.id }).from(docs).where(eq(docs.conversationId, conversationId))).id };
    return { task: firstRow(await database.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.workroomConversationId, conversationId))).id };
  }

  /** A Task's session says it works on the Task before it does anything else with it. */
  async function startWork(request: Request, ref: string): Promise<void> {
    if (request.turn === undefined) return;
    const { task } = done(await api.task(callerOf(request), ref));
    if (task.status === "todo") done(await api.updateTask(callerOf(request), ref, { status: "in_progress" }));
  }

  const ops: Record<string, (request: Request) => Promise<Record<string, unknown>>> = {
    async setup(request) {
      await emptyDatabase(database.db);
      const [owner = "alice", ...others] = request.people as string[];
      const agents = request.agents as string[];
      const channels = Object.entries(request.channels as Record<string, string[]>);
      kept = await database.db.transaction(async (tx) => {
        const workspace = await seedWorkspace(tx, { owner, agent: agents[0] ?? "ada", channel: "seeded" });
        const ids: Record<string, string> = { [owner]: workspace.ownerId, [workspace.agent.handle]: workspace.agentId };
        const tokens: Record<string, string> = { [owner]: workspace.owner.token, [workspace.agent.handle]: workspace.agent.token };
        const add = async (kind: "human" | "agent", handle: string): Promise<void> => {
          const actor = await createActor(tx, kind, { handle, ...(kind === "agent" ? { defaultRunnerId: workspace.runnerId, runtime: "claude" } : {}) });
          ids[handle] = actor.id;
          tokens[handle] = actor.token;
        };
        for (const person of others) await add("human", person);
        for (const agent of agents.slice(1)) await add("agent", agent);
        for (const [channel, members] of channels) {
          await createConversation(tx, { kind: "channel", name: channel }, [owner, ...others, ...members].map((handle) => ids[handle] ?? ""));
        }
        if (typeof request.slots === "number") await tx.update(runners).set({ config: { task_slots: request.slots } }).where(eq(runners.id, workspace.runnerId));
        return {
          runnerId: workspace.runnerId, runnerToken: workspace.runnerToken, tokens, sent: [], turns: {}, seen: {}, late: [], runs: {}, sessions: {}, ahead: 0, calls: {}, models: (request.models as string[] | undefined) ?? [],
          agents: Object.fromEntries(agents.map((handle) => [handle, ids[handle] ?? ""])),
          accounts: Object.fromEntries(((request.accounts as string[] | undefined) ?? []).map((name) => [name, { who: `whoever has ${name}`, gone: false }])),
        };
      });
      if (typeof request.talks === "number") {
        await orchestrator.stop();
        orchestrator = orchestratorFor((kept.talks = request.talks));
        api = apiFor();
      }
      if (hasAccounts()) await reportAccounts();
      if (world().models.length > 0) await called.install(world().runnerId, world().models);
      return {};
    },

    async send(request) {
      const caller = callerOf(request);
      const target = await targetOf(request.to as Record<string, string>);
      const cursors = caller.runId === undefined ? undefined : seenBy(caller.runId);
      const cursor = cursors?.cursorFor(target);
      const parentFrom = cursors?.parentSeenFrom(target);
      const result = await api.send(caller, target, { content: text(request.text), force: request.check !== true }, {
        ...(cursor === undefined ? {} : { [SEEN_UP_TO_SEQ_HEADER]: String(cursor.upToSeq), [SEEN_MESSAGE_IDS_HEADER]: cursor.messageIds.join(",") }),
        ...(parentFrom === undefined ? {} : { [SEEN_PARENT_FROM_SEQ_HEADER]: String(parentFrom) }),
      });
      if (result.error?.code === "UNSEEN_MESSAGES" && caller.runId !== undefined) {
        const refusal = result.body as unknown as UnseenMessagesResponse;
        saw(caller.runId, { held: target, refusal });
        return { held: await idsOf(refusal.unseen) };
      }
      const body = done(result);
      if (caller.runId !== undefined) saw(caller.runId, { sent: target, message: body.message });
      world().sent.push(body.message.id);
      return { id: body.message.id, ...notWoken(body) };
    },
    async watch(request) {
      done(await api.watch({ token: world().tokens[text(request.agent)] ?? "" }, `#${text(request.channel)}`, request.on === true));
      return {};
    },
    async follow(request) {
      done(await api.watch({ token: world().tokens[text(request.agent)] ?? "" }, await targetOf({ thread: text(request.thread) }), request.on === true));
      return {};
    },
    async read(request) {
      const caller = callerOf(request);
      const target = await targetOf(request.in as Record<string, string>);
      // With previews, as the page reads: only then Pier says which versions of a Doc a message carries.
      const result = await api.read(caller, target, `?include_previews=true${request.newest === undefined ? "" : `&limit=${request.newest}`}`);
      // Pier has no thread before its first reply, and says so.
      if (result.error?.message.includes("has no replies yet") === true) return { items: [] };
      const page = done(result);
      if (caller.runId !== undefined) saw(caller.runId, { read: target, page });
      return { items: await Promise.all(page.messages.map(itemOf)) };
    },
    async new(request) {
      const target = await targetOf(request.in as Record<string, string>);
      const result = await api.read(callerOf(request), target, "?unread=true&peek=true");
      if (result.error?.message.includes("has no replies yet") === true) return { ids: [] };
      return { ids: await idsOf(done(result).messages.filter((message) => message.sender_handle !== request.by)) };
    },

    async create_task(request) {
      const needs = await Promise.all(((request.needs as string[] | undefined) ?? []).map(refOf));
      const body = done(
        await shownUnread(request, request.for, await api.createTask(callerOf(request), {
          title: text(request.title),
          ...(request.from !== undefined ? { from_message: await citedOf(text(request.from)) } : request.for === undefined ? { home: null } : { from_doc: { doc: await docRefOf(text(request.for)), ...(request.line === undefined ? {} : { quote: request.line }) } }),
          ...(request.assignee === undefined ? {} : { assignee: request.assignee }),
          ...(request.brief === undefined ? {} : { brief: request.brief }),
          ...(needs.length === 0 ? {} : { depends_on: needs }),
        })),
      );
      return { id: body.task.id, ...notWoken(body) };
    },
    async assign(request) {
      return notWoken(done(await api.updateTask(callerOf(request), await refOf(text(request.task)), { assignee: request.to })));
    },
    async ask(request) {
      const ref = await refOf(text(request.task));
      await startWork(request, ref);
      const body = done(await api.updateTask(callerOf(request), ref, { status: "waiting", waiting_on: "answer", waiting_for: request.of, waiting_note: request.text }));
      return { id: askedLast(body.task), ...notWoken(body) };
    },
    async request(request) {
      const ref = await refOf(text(request.task));
      await startWork(request, ref);
      return { id: askedLast(done(await api.updateTask(callerOf(request), ref, { status: "waiting", waiting_on: "approval", waiting_note: request.text })).task) };
    },
    async decide(request) {
      const body = { waiting_event_id: request.request, ...(request.text === undefined ? {} : { note: request.text }) };
      return notWoken(done(await api.decideTask(callerOf(request), await refOf(text(request.task)), request.approve === true ? "approve" : "decline", body)));
    },
    async withdraw(request) {
      return notWoken(done(await api.updateTask(callerOf(request), await refOf(text(request.task)), { status: "in_progress" })));
    },
    async cancel(request) {
      return notWoken(done(await api.updateTask(callerOf(request), await refOf(text(request.task)), { status: "canceled", result: request.text })));
    },
    async drop_need(request) {
      return notWoken(done(await api.updateTask(callerOf(request), await refOf(text(request.task)), { remove_dependencies: [await refOf(text(request.need))] })));
    },
    async task(request) {
      const { task } = done(await api.task(callerOf(request), await refOf(text(request.task))));
      return {
        state: ["waiting", "done", "canceled"].includes(task.status) ? task.status : "open",
        assignee: task.assignee,
        held_up: task.depends_on.some((other) => other.status !== "done"),
        waits: task.waiting_on === null ? null : { for: task.waiting_for, kind: task.waiting_on, id: task.waiting_event_id, text: task.waiting_note },
        result: task.result?.summary ?? null,
        for: outcomeOf(task.labels) === undefined ? null : await idOfDoc(text(outcomeOf(task.labels))),
        decisions: task.decisions.map((each) => ({ approved: each.decision === "approved", by: each.decided_by, asked_by: each.requested_by, request: each.request, note: each.note })),
      };
    },
    async waiting_for(request) {
      const list = done(await api.tasks(callerOf(request), "?waiting_for=me")).tasks;
      return { tasks: await Promise.all(list.map((task) => idOfTask(task.ref))) };
    },
    async answer(request) {
      const caller = callerOf(request);
      const ref = await refOf(text(request.task));
      const cursor = caller.runId === undefined ? undefined : seenBy(caller.runId).cursorFor(ref);
      return notWoken(done(await api.answerTask(caller, ref, { answer: request.text, ...(request.question === undefined ? {} : { waiting_event_id: request.question }) }, cursor)));
    },
    async finish(request) {
      const ref = await refOf(text(request.task));
      await startWork(request, ref);
      // In Pier a Task has to have been begun before it can be done: a person who finishes one begins it in the same breath.
      if (request.by !== undefined && done(await api.task(callerOf(request), ref)).task.status === "todo") done(await api.updateTask(callerOf(request), ref, { status: "in_progress" }));
      return notWoken(done(await api.updateTask(callerOf(request), ref, { status: "done", result: request.text })));
    },
    async reopen(request) {
      const caller = callerOf(request);
      const body = { note: request.text };
      return notWoken(done(await api.call<Parameters<typeof notWoken>[0]>(caller.token, "POST", `/api/tasks/${await refOf(text(request.task))}/reopen`, { body, headers: caller.runId === undefined ? {} : { "x-pier-run-id": caller.runId } })));
    },

    async create_doc(request) {
      const { doc } = done(await api.createDoc(callerOf(request), { title: text(request.title), content: text(request.text), home: request.in === undefined ? null : await targetOf(request.in as Record<string, string>) }));
      return { id: doc.id };
    },
    async read_doc(request) {
      const [caller, ref] = [callerOf(request), await docRefOf(text(request.doc))];
      if (request.version !== undefined) {
        // Pier shows earlier versions to the owner alone, and on the page.
        return { text: done(await api.docVersion(await api.webLogin(caller), ref, String(request.version))).content, version: request.version };
      }
      const { doc, content } = done(await api.doc(caller, ref));
      // As `pier doc show` does: the text and the comments, which counts as having been shown them.
      return { text: content, version: doc.version, settled: doc.status === "settled", comments: await commentsOf(caller, text(request.doc)) };
    },
    async edit_doc(request) {
      const edits = (request.edits as { readonly old: string; readonly new: string }[]).map((edit) => ({ old_text: edit.old, new_text: edit.new }));
      return changed(request, await api.editDoc(callerOf(request), await docRefOf(text(request.doc)), { edits, ...(request.reopen === true ? { reopen: true } : {}) }));
    },
    async write_doc(request) {
      const body = { base_version: request.base, content: request.text, ...(request.keep_others === true ? { keep_others: true } : {}), ...(request.reopen === true ? { reopen: true } : {}) };
      return changed(request, await api.submitDoc(callerOf(request), await docRefOf(text(request.doc)), body));
    },
    async settle_doc(request) {
      done(await api.updateDoc(callerOf(request), await docRefOf(text(request.doc)), { status: "settled" }));
      return {};
    },
    async comment(request) {
      const doc = text(request.doc);
      const about = request.on !== undefined ? { quote: request.on } : request.reply_to !== undefined ? { reply_to: await numberOf(doc, text(request.reply_to)) } : {};
      const [caller, ref] = [callerOf(request), await docRefOf(doc)];
      const cursor = caller.runId === undefined ? undefined : seenBy(caller.runId).cursorFor(ref);
      const body = done(await api.comment(caller, ref, { body: request.text, ...about }, cursor));
      const id = (await commentIds(doc)).get(body.comment.number) ?? "";
      world().sent.push(id);
      return { id, ...notWoken(body) };
    },
    async resolve(request) {
      const doc = text(request.doc);
      done(await api.resolveComment(callerOf(request), await docRefOf(doc), await numberOf(doc, text(request.comment))));
      return {};
    },
    async name(request) {
      return { id: await nameOf(request.of as Record<string, string>) };
    },
    async links(request) {
      const caller = callerOf(request);
      const of = request.of as Record<string, string>;
      const ref = await nameOf(of);
      const { sources, total } = done(await api.call<RefsResponse>(caller.token, "GET", `${REFS_PATH}?ref=${encodeURIComponent(ref)}&limit=100`, { headers: caller.runId === undefined ? {} : { "x-pier-run-id": caller.runId } }));
      if (total > sources.length) throw new Error(`${ref} is named ${total} times, more than this reads at once.`);
      const from = await Promise.all(
        sources.flatMap((source) => (source.kind === "task" ? [] : [source])).map(async (source) => (source.kind === "doc" ? { doc: await idOfDoc(source.ref) } : { message: await idOfMessage(caller, source.conversation_target, source.seq ?? 0) })),
      );
      const made = sources.flatMap((source) => (source.kind === "task" ? [source.ref] : []));
      // What is recorded around a Task or a Doc is a list of its own in Pier, with what came from the messages there.
      const relation = of.task === undefined ? "outcome" : "needed_by";
      const around = of.message === undefined ? done(await api.links(caller, ref)) : undefined;
      if (around?.truncated === true) throw new Error(`More is recorded around ${ref} than this reads at once.`);
      const recorded = (around?.edges ?? []).flatMap((edge) => (edge.from === ref && edge.relations.includes(relation) ? [edge.to] : []));
      // Pier lists and counts every line of a Doc that names it; here the Doc is there once.
      const mentions = [...new Map(from.map((each) => [Object.values(each)[0], each])).values()];
      return { mentions, count: total - made.length - (from.length - mentions.length), tasks: await Promise.all([...made, ...recorded].map(idOfTask)) };
    },

    async wakes() {
      const turns: Record<string, unknown>[] = [];
      await takeWork();
      for (let round = 0; round < 30; round += 1) {
        // A turn that failed is done again after a wait; here the wait is over (it is a millisecond).
        await new Promise((resolve) => setTimeout(resolve, 3));
        await orchestrator.reconcile();
        const [now, later] = [frames, []];
        frames = later;
        let news = world().late.length > 0;
        for (const { runId, handed } of world().late.splice(0)) turns.push(await begun(runId, handed));
        for (const frame of now) {
          if (frame.type === "run:start") started(frame);
          else if (frame.type === "run:deliver" && frame.mode === "inline") {
            turns.push(await given(frame));
            news = true;
          } else if (frame.type === "run:stop") {
            const run = world().runs[frame.run_id];
            if (frame.when_quiet === true && run !== undefined && Object.values(world().turns).some((turn) => turn.open && turn.runId === frame.run_id)) run.leaves = true;
            else {
              await stopped(frame.run_id);
              news = true;
            }
          }
        }
        if (!news) {
          await takeNoWork();
          return { turns };
        }
      }
      throw new Error("The passes do not come to rest");
    },
    async end(request) {
      const turn = turnOf(text(request.turn));
      const run = world().runs[turn.runId];
      const [took, late] = await sayWhatWasTaken(turn, request);
      if (turn.open && run !== undefined) {
        await (await memoryOf(run.agent))?.afterTurn(run.session, request.ok !== false);
        world().late.push(...late.map((handed) => ({ runId: turn.runId, handed })));
      }
      turn.open = false;
      await orchestrator.handleFrame(world().runnerId, {
        type: "run:turn_end", run_id: turn.runId, turn_seq: turn.number, outcome: request.ok === false ? "error" : "ok", usage: NO_USAGE, delivered_through: took.at(-1)?.seq ?? 0, ended_at: clock().toISOString(),
        ...(run === undefined ? {} : { runtime_session_id: run.session }),
        ...(request.ok === false ? { reason: "it failed" } : {}),
        ...(request.unconfirmed === true ? { error_class: CLAUDE_ACCOUNT_UNCONFIRMED } : {}),
        ...(request.limit === undefined ? {} : { error_class: "quota", resets_at: new Date(clock().getTime() + Number(request.limit) * 60_000).toISOString() }),
      });
      if (run?.leaves === true) await stopped(turn.runId);
      return {};
    },
    async lose(request) {
      const turn = turnOf(text(request.which));
      turn.open = false;
      const others = (await liveRuns()).filter((id) => id !== turn.runId);
      // Both at once, so that nothing begins between the two.
      await Promise.all([ready(others), takeNoWork()]);
      return {};
    },
    async stop(request) {
      const turn = turnOf(text(request.which));
      await sayWhatWasTaken(turn, request);
      done(await api.stopRun(callerOf(request), turn.runId));
      turn.open = false;
      return {};
    },
    async come_back(request) {
      const seconds = Number(request.minutes) * 60;
      const body = { reason: text(request.text), ...(request.again === true ? { every: `${seconds / 3600}h` } : { in_seconds: seconds }) };
      return { id: String(done(await api.setWake(callerOf(request), body as Parameters<typeof api.setWake>[1])).wake.number) };
    },
    async call_models(request) {
      await called.connect(world().runnerId, world().models);
      const { exec } = done(await api.exec(callerOf(request), { names: (request.models as string[]).map(fullName), ask: text(request.text) }));
      world().calls[exec.line] = exec.id;
      return { id: exec.line };
    },
    async report(request) {
      await called.report(world().runnerId, world().calls[text(request.call)] ?? "", text(request.model), request.text === undefined ? undefined : text(request.text));
      return {};
    },
    async call_off(request) {
      const line = text(request.return);
      if (line in world().calls) done(await api.stopExec(callerOf(request), line));
      else done(await api.cancelWake(callerOf(request), Number(request.return)));
      return {};
    },
    async pass(request) {
      world().ahead += Number(request.minutes) * 60_000;
      // The daemon has said all the while that its Runs are there.
      for (const id of await liveRuns()) await orchestrator.handleFrame(world().runnerId, { type: "run:event", run_id: id });
      if (world().models.length > 0) await called.sweep();
      return {};
    },
    async choose_account(request) {
      const { token, runId } = callerOf(request);
      const order = [text(request.account), ...((request.next as string[] | undefined) ?? [])];
      const body = { claude_accounts: order.map((account) => ({ name: nameInPier(account), who: world().accounts[account]?.who })) };
      done(await api.call(token, "PATCH", `/api/agents/${text(request.agent)}`, { body, headers: runId === undefined ? {} : { "x-pier-run-id": runId } }));
      return {};
    },
    async account(request) {
      const account = world().accounts[text(request.account)];
      if (account === undefined) throw new Error(`No account ${text(request.account)}`);
      if (request.now === "another") account.who = `whoever came after ${account.who}`;
      account.gone = request.now === "gone";
      await reportAccounts();
      return {};
    },
    async forget(request) {
      const agent = text(request.agent);
      world().sessions[agent] = [];
      // The agent programs that wait for a next turn end with their sessions.
      const live = new Set(await liveRuns());
      const inTurn = new Set(Object.values(world().turns).flatMap((turn) => (turn.open ? [turn.runId] : [])));
      for (const [runId, run] of Object.entries(world().runs)) {
        if (run.agent === agent && live.has(runId) && !inTurn.has(runId)) await orchestrator.handleFrame(world().runnerId, { type: "run:stopped", run_id: runId, reason: "idle", usage: NO_USAGE });
      }
      return {};
    },

    async write_memory(request) {
      const [agent, file] = [text(request.agent), memoryFile(request)];
      // Who may read it may change it, over git: one rule for both (canAccessMemory).
      await memoryApi<AgentMemoryResponse>(request, "");
      await memoryOf(agent, { make: true });
      const copy = isItself(request) ? directoryOf(agent) : path.join(filesAt, `copy-${randomUUID()}`);
      const remote = path.join(memoryRoot, `${world().agents[agent]}.git`);
      if (!isItself(request)) await git("clone", "--quiet", remote, copy);
      await mkdir(path.dirname(path.join(copy, file)), { recursive: true });
      await writeFile(path.join(copy, file), text(request.text));
      if (isItself(request)) return {};
      const me = text(request.by);
      await git("-C", copy, "add", "--all");
      await git("-C", copy, "-c", `user.name=@${me}`, "-c", `user.email=${me}@people.invalid`, "commit", "--quiet", "--message", `@${me} changed ${file}`);
      await git("-C", copy, "push", "--quiet", "origin", "HEAD:refs/heads/main");
      await rm(copy, { recursive: true, force: true });
      return {};
    },
    async memory_store(request) {
      const [store, away] = [memoryRoot, `${memoryRoot}-away`];
      if (request.now === "away") await rename(store, away);
      else {
        await rename(away, store);
        // As the daemon does once it is welcomed (giveLeftBehind.ts).
        for (const memory of memories.values()) await memory.giveRecorded();
      }
      return {};
    },
    async read_memory(request) {
      const file = memoryFile(request);
      if (isItself(request)) return { text: await readFile(path.join(directoryOf(text(request.agent)), file), "utf8"), versions: [] };
      const at = (rev?: string): Promise<AgentMemoryFileResponse> => memoryApi(request, `/file?path=${encodeURIComponent(file)}${rev === undefined ? "" : `&rev=${rev}`}`);
      // All of it, as the page lists it: the history of one file leaves out the side of a merge that did not stand.
      const { commits } = await memoryApi<AgentMemoryLogResponse>(request, "/log");
      const versions = commits.map(async ({ author, sha }) => {
        const { content } = await at(sha).catch((error: unknown) => {
          // The file was not there yet.
          if (error instanceof Refused) return { content: null };
          throw error;
        });
        return content === null ? [] : [{ by: author.replace(/^@/, ""), text: content }];
      });
      return { text: (await at()).content, versions: (await Promise.all(versions)).flat() };
    },
  };

  /** The ids of the messages the Doc's comments were published with, by the comment's number. */
  async function commentIds(docId: string): Promise<Map<number, string>> {
    const rows = await database.db
      .select({ number: docComments.commentNumber, id: messages.id })
      .from(docComments)
      .innerJoin(docs, eq(docs.id, docComments.docId))
      .innerJoin(messages, sql`${messages.conversationId} = ${docs.conversationId} AND ${messages.convSeq} = ${docComments.eventSeq}`)
      .where(eq(docComments.docId, docId));
    return new Map(rows.map((row) => [row.number, row.id]));
  }
  async function numberOf(docId: string, commentId: string): Promise<number> {
    const found = [...(await commentIds(docId))].find(([, id]) => id === commentId);
    if (found === undefined) throw new Error(`No comment ${commentId}`);
    return found[0];
  }
  async function commentsOf(caller: Caller, docId: string): Promise<Record<string, unknown>[]> {
    const { comments } = done(await api.comments(caller, await docRefOf(docId)));
    const ids = await commentIds(docId);
    return comments.map((each) => ({
      id: ids.get(each.number), by: each.author, text: each.body, on: each.anchor?.quote ?? null, reply_to: each.reply_to === null ? null : ids.get(each.reply_to),
      resolved: each.resolved !== null, changed_in: each.anchor?.changed_in_version ?? null,
    }));
  }
  /** When comments it had not seen hold a change to a Doc back, the command line shows them. */
  async function shownUnread<T>(request: Request, doc: unknown, result: ApiResult<T>): Promise<ApiResult<T>> {
    if (result.error?.code === "UNREAD_COMMENTS") await commentsOf(callerOf(request), text(doc));
    return result;
  }
  /** What became of a change to a Doc. */
  async function changed(request: Request, result: Awaited<ReturnType<typeof api.editDoc>> | Awaited<ReturnType<typeof api.submitDoc>>): Promise<Record<string, unknown>> {
    const body = done(await shownUnread<{ readonly doc: { readonly version: number }; readonly refused?: readonly { readonly index: number }[] }>(request, request.doc, result));
    return { version: body.doc.version, skipped: (body.refused ?? []).map((each) => each.index) };
  }
  const idOfMessage = async (caller: Caller, target: string, seq: number): Promise<string> => done(await api.read(caller, target, `?after=${seq - 1}&limit=1&peek=true`)).messages[0]?.id ?? "";
  /** How a text names it. A message of a direct conversation is named by both its two. */
  async function nameOf(of: Record<string, string>): Promise<string> {
    if (of.task !== undefined) return refOf(of.task);
    if (of.doc !== undefined) return `${await docRefOf(of.doc)}${of.section === undefined ? "" : ` §1「${of.section}」`}`;
    const row = firstRow(await database.db.select().from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(eq(messages.id, text(of.message))));
    const { kind } = row.conversations;
    if (kind === "channel") return `#${row.conversations.name}:${row.messages.convSeq}`;
    if (kind === "thread") return `${await targetOf({ thread: text(row.conversations.parentMessageId) })}:${row.messages.convSeq}`;
    const where = await whereIs(row.conversations.id, "");
    if (kind !== "dm") return `${await targetOf(where)}:${row.messages.convSeq}`;
    const members = (await database.db.execute(sql`SELECT a.handle FROM conversation_members m JOIN actors a ON a.id = m.actor_id WHERE m.conversation_id = ${row.conversations.id} ORDER BY a.handle`)) as unknown as { rows: { handle: string }[] };
    return `dm:${members.rows.map((member) => member.handle).join("+")}:${row.messages.convSeq}`;
  }

  /** The daemon has said which deliveries the agent program took, before the turn ends or is stopped. The others are `untaken`. */
  async function sayWhatWasTaken(turn: Turn, request: Request): Promise<readonly [took: Handed[], late: Handed[]]> {
    const untaken = (request.untaken as string[] | undefined) ?? [];
    const crossed = turn.given.findIndex((each, i) => i > 0 && each.report.messages.some((id) => untaken.includes(id)));
    const [took, late] = crossed === -1 ? [turn.given, []] : [turn.given.slice(0, crossed), turn.given.slice(crossed)];
    for (const { seq, shown } of took) await orchestrator.handleFrame(world().runnerId, { type: "run:received", run_id: turn.runId, delivery_seq: seq, message_ids: shown });
    return [took, late];
  }

  const stopped = (runId: string): Promise<void> => orchestrator.handleFrame(world().runnerId, { type: "run:stopped", run_id: runId, reason: "requested", usage: NO_USAGE });

  /** The account the server has recorded for the Run, as the scenario calls it. The daemon has to have been told the same. */
  async function accountOf(runId: string, run: KeptRun): Promise<{ readonly account?: string | undefined }> {
    if (!hasAccounts()) return {};
    const { key } = firstRow(await database.db.select({ key: runs.credentialKey }).from(runs).where(eq(runs.id, runId)));
    const recorded = key?.split("/")[2] ?? OWN_CLAUDE_ACCOUNT;
    if (recorded !== run.account) throw new Error(`The Run is recorded on ${recorded}, and its machine was told ${run.account}`);
    return { account: Object.keys(world().accounts).find((name) => nameInPier(name) === recorded) };
  }

  /** The daemon starts the agent program: in the session it is told to go on with, or in a new one when that is gone. */
  function started(frame: RunStartFrame): void {
    const mine = (world().sessions[frame.agent_handle] ??= []);
    const goesOn = frame.resume !== undefined && mine.includes(frame.resume);
    const session = goesOn ? (frame.resume ?? "") : randomUUID();
    if (!goesOn) mine.push(session);
    world().runs[frame.run_id] = { agent: frame.agent_handle, session, awaitsFirstInput: !goesOn, account: frame.claude_account?.name ?? OWN_CLAUDE_ACCOUNT };
  }

  /** The Run begins a turn with what was handed to it. */
  async function begun(runId: string, handed: Handed): Promise<Record<string, unknown>> {
    const { turns } = world();
    const run = world().runs[runId];
    if (run === undefined) throw new Error(`Run ${runId} was never started`);
    const number = Object.values(turns).filter((turn) => turn.runId === runId).length + 1;
    const id = `${runId}.${number}`;
    turns[id] = { runId, number, open: true, given: [handed] };
    await orchestrator.handleFrame(world().runnerId, { type: "run:event", run_id: runId });
    await orchestrator.handleFrame(world().runnerId, { type: "run:turn_start", run_id: runId, turn_seq: number });
    const remembered = await rememberedBy(run);
    return { turn: id, ...handed.report, ...(await accountOf(runId, run)), session: run.session, input: [remembered, handed.text].filter((part) => part !== "").join("\n\n") };
  }

  /** A delivery reached the daemon: it goes into the Run's turn under way, or begins one. */
  async function given(frame: RunDeliverFrame): Promise<Record<string, unknown>> {
    const { turns, sent } = world();
    for (const seen of frame.seen) saw(frame.run_id, { delivered: seen });

    const traces = await database.db.select().from(wakeTraces).where(eq(wakeTraces.runId, frame.run_id));
    const trace = traces.filter((each) => (each.step === "run_started" || each.step === "delivered") && each.deliverySeq === frame.delivery_seq).at(-1);
    if (trace === undefined || trace.agentId === null || trace.conversationId === null) throw new Error("The delivery left no trace");
    const sources = (await database.db.select().from(wakeTraceSources).where(eq(wakeTraceSources.traceId, trace.id))).map((row) => row.messageId);
    const owed = sources.length === 0 ? [] : await database.db.select().from(obligations).where(inArray(obligations.causeId, sources));
    const mine = owed.filter((row) => row.debtorId === trace.agentId);
    const agent = firstRow(await database.db.select({ handle: actors.handle }).from(actors).where(eq(actors.id, trace.agentId)));
    const handed: Handed = {
      seq: frame.delivery_seq ?? 0,
      shown: frame.seen.flatMap((each) => each.messages.map((message) => message.id)),
      text: frame.text,
      report: {
        agent: agent.handle,
        in: await whereIs(trace.conversationId, trace.agentId),
        hop: trace.detail.wake_depth,
        why: [...new Set(mine.map((row) => WHY[row.reason] ?? row.reason))].toSorted(),
        messages: sources.filter((source) => sent.includes(source)),
      },
    };
    const [id, turn] = Object.entries(turns).find(([, each]) => each.runId === frame.run_id && each.open) ?? [];
    if (turn === undefined) return begun(frame.run_id, handed);
    turn.given.push(handed);
    return { turn: id, ...handed.report, session: world().runs[frame.run_id]?.session, input: handed.text };
  }

  return {
    async call(request) {
      let answer: Record<string, unknown>;
      try {
        const op = ops[text(request.op)];
        if (op === undefined) throw new Error(`Unknown op ${text(request.op)}`);
        answer = { ok: true, ...(await op(request)) };
      } catch (error) {
        answer = { ok: false, ...(error instanceof Refused ? { refused: true } : {}), error: error instanceof Error ? error.message : String(error) };
      }
      if (stateFile !== undefined && kept !== undefined) writeFileSync(stateFile, JSON.stringify(kept));
      return answer;
    },
    async close() {
      await orchestrator.stop();
      await database.close();
      if (stateFile === undefined) rmSync(filesAt, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The answers alone go to stdout: what the server logs goes beside them.
  for (const level of ["log", "info", "debug"] as const) console[level] = (...said: unknown[]) => console.error(...said);
  const driver = openPierDriver(process.env.SPEC_DATABASE_URL ?? "", path.join(process.env.STATE_DIR ?? "", "pier.json"));
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() !== "") process.stdout.write(`${JSON.stringify(await driver.call(JSON.parse(line) as Request))}\n`);
  }
  await driver.close();
}
