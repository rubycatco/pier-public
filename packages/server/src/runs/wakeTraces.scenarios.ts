import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type MessageTraceResponse,
  type RunDeliverFrame,
  type ServerFrame,
  type TokenUsage,
  type WakeTraceDto,
  type WakeTracesResponse,
} from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { readStates, runners, runs, runTurnUsage, wakeTraces } from "../db/schema.ts";
import { createActor, emptyDatabase, joinConversation, refuseTurnEnds, runsOf, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { MAX_INLINE_MESSAGE_TOKENS } from "./composeDelivery.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";
import { forgetOldTraces } from "./wakeTraces.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };
const MINUTE = 60_000;

const steps = (traces: readonly WakeTraceDto[]): string[] =>
  traces.map((trace) => [trace.step, trace.reason, trace.turn_seq].filter((part) => part !== null && part !== undefined).join(" "));

/**
 * The record of what messages led to (wakeTraces.ts), through the orchestrator and the API as the server wires
 * them: on PGlite with the other unit tests, and on a real Postgres server with `pnpm test:pg`.
 */
export function describeWakeTraces(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
  let database: Database;
  let workspace: Workspace;
  let api: ApiClient;
  let orchestrator: Orchestrator;
  let sent: ServerFrame[];
  let now: Date;
  let channel: string;
  let mention: string;
  let traced: number;

  /** Builds the orchestrator and the API in front of it, as the server wires them. Called again, it stands for a restart. */
  function build(): void {
    orchestrator = createOrchestrator({
      db: database.db,
      send: (_runnerId, frame) => {
        sent.push(frame);
        return true;
      },
      onTraced: () => {
        traced += 1;
      },
      config: { now: () => now },
    });
    api = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        now: () => now,
        onMessageSent: (message) => orchestrator.messageSent(message),
        onTaskChanged: (change) => {
          if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
          orchestrator.taskChanged();
        },
        onRunEnded: (run) => orchestrator.runEnded(run),
      }),
    );
  }

  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ database, close } = await open());
  });
  afterAll(async () => {
    await close();
  });
  beforeEach(async () => {
    await emptyDatabase(database.db);
    workspace = await database.db.transaction(seedWorkspace);
    channel = `#${workspace.channelName}`;
    mention = `@${workspace.agent.handle}`;
    sent = [];
    traced = 0;
    now = new Date("2026-12-07T08:00:00Z");
    build();
  });
  afterEach(async () => {
    await orchestrator.stop();
  });

  const ready = (activeRunIds: string[] = []) =>
    orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: activeRunIds });
  const advance = (ms: number): void => {
    now = new Date(now.getTime() + ms);
  };
  const turnStarts = (runId: string, turnSeq?: number) =>
    orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: runId, ...(turnSeq === undefined ? {} : { turn_seq: turnSeq }) });
  const turnEnds = (
    runId: string,
    extra: { turnSeq?: number; deliveredThrough?: number; endedAt?: Date; outcome?: "ok" | "error"; errorClass?: string } = {},
  ) =>
    orchestrator.handleFrame(workspace.runnerId, {
      type: "run:turn_end",
      run_id: runId,
      outcome: extra.outcome ?? "ok",
      ...(extra.errorClass === undefined ? {} : { error_class: extra.errorClass }),
      usage: NO_USAGE,
      ...(extra.turnSeq === undefined ? {} : { turn_seq: extra.turnSeq }),
      ...(extra.deliveredThrough === undefined ? {} : { delivered_through: extra.deliveredThrough }),
      ...(extra.endedAt === undefined ? {} : { ended_at: extra.endedAt.toISOString() }),
    });

  /** Sends, lets the pass the message asked for finish, and says the message's id. */
  async function say(target: string, text: string, as: { token: string; runId?: string } = workspace.owner): Promise<string> {
    const result = await api.send(as, target, { content: text, force: true });
    expect(result.status).toBe(201);
    await orchestrator.reconcile();
    return result.body.message.id;
  }

  async function traceOf(messageId: string, as: { token: string } = workspace.owner): Promise<WakeTraceDto[]> {
    const result = await api.call<MessageTraceResponse>(as.token, "GET", `/api/debug/messages/${messageId}/trace`);
    expect(result.status).toBe(200);
    return [...result.body.traces];
  }

  async function tracesOf(query: string): Promise<WakeTraceDto[]> {
    const result = await api.call<WakeTracesResponse>(workspace.owner.token, "GET", `/api/debug/traces?${query}`);
    expect(result.status).toBe(200);
    return [...result.body.traces];
  }

  /** The records of the workspace's agent alone: another agent at work may be told of the same message. */
  const ofTheAgent = (traces: readonly WakeTraceDto[]): WakeTraceDto[] => traces.filter((trace) => trace.agent_handle === workspace.agent.handle);

  /** A second agent on the same machine, in the channel. */
  function anotherAgent(): Promise<TestActor> {
    return database.db.transaction(async (tx) => {
      const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, agent.id);
      return agent;
    });
  }

  /** The machine allows one Run at work for the runtime, and another agent's Run holds it. */
  async function machineFull(): Promise<string> {
    await database.db.update(runners).set({ config: { task_slots: 0 } }).where(eq(runners.id, workspace.runnerId));
    const holder = await anotherAgent();
    await say(channel, `@${holder.handle} take the slot`);
    const [run] = await runsOf(database.db);
    if (run === undefined) throw new Error("no Run holds the slot");
    return run.id;
  }

  /** The turns whose start is still on record. */
  const startRecords = () => database.db.select({ turnSeq: wakeTraces.turnSeq }).from(wakeTraces).where(eq(wakeTraces.step, "turn_start")).orderBy(wakeTraces.seq);
  /** The start each turn keeps in its own row. */
  const kept = async () =>
    (await database.db.select().from(runTurnUsage).orderBy(runTurnUsage.turnSeq)).map((turn) => turn.startedAt?.toISOString() ?? null);
  /** Each turn's start and minutes, from its own row or else its record, as whoever shows a day reads them. */
  const turns = () =>
    database.db
      .select({
        turnSeq: runTurnUsage.turnSeq,
        start: sql<string>`to_json(coalesce(${runTurnUsage.startedAt}, least(${wakeTraces.at}, ${runTurnUsage.endedAt})) AT TIME ZONE 'UTC')`,
        minutes: sql<number>`extract(epoch FROM ${runTurnUsage.endedAt} - coalesce(${runTurnUsage.startedAt}, least(${wakeTraces.at}, ${runTurnUsage.endedAt}))) / 60`.mapWith(Number),
      })
      .from(runTurnUsage)
      .leftJoin(wakeTraces, and(eq(wakeTraces.step, "turn_start"), eq(wakeTraces.runId, runTurnUsage.runId), eq(wakeTraces.turnSeq, runTurnUsage.turnSeq)))
      .orderBy(runTurnUsage.turnSeq);

  describe(`what a message led to, ${where}`, () => {
    beforeEach(() => ready());

    it("two mentions wait for a full machine, survive a restart, go to one Run, and only the first is received in full", async () => {
      const holder = await machineFull();
      const first = await say(channel, `${mention} first`);
      advance(MINUTE);
      const second = await say(channel, `${mention} ${"a".repeat(4 * (MAX_INLINE_MESSAGE_TOKENS + 1))}`);
      // Passes that find the same wait record nothing new.
      for (let pass = 0; pass < 5; pass += 1) await orchestrator.reconcile();

      // The server restarts. Its daemon comes back with the Run that holds the slot.
      await orchestrator.stop();
      build();
      await ready([holder]);
      await orchestrator.reconcile();

      await turnEnds(holder, { deliveredThrough: 1 });
      await orchestrator.reconcile();

      const run = (await runsOf(database.db)).find((candidate) => candidate.agentId === workspace.agentId);
      // The runtime takes the delivery into its turn, and says which messages it showed in full.
      const delivery = sent.find((frame): frame is RunDeliverFrame => frame.type === "run:deliver" && frame.run_id === run?.id);
      const shown = delivery?.seen.flatMap((seen) => seen.messages.map((message) => message.id)) ?? [];
      await orchestrator.handleFrame(workspace.runnerId, {
        type: "run:received",
        run_id: run?.id ?? "",
        message_ids: shown,
        ...(delivery?.delivery_seq === undefined ? {} : { delivery_seq: delivery.delivery_seq }),
      });

      const [firstTrace, secondTrace] = [ofTheAgent(await traceOf(first)), ofTheAgent(await traceOf(second))];
      // Only the first is shown in full: the second is too long, and the agent is told where to read it.
      expect(shown).toEqual([first]);
      expect(steps(firstTrace)).toEqual(["waiting no_slot", "run_started", "received"]);
      expect(steps(secondTrace)).toEqual(["waiting no_slot", "run_started"]);
      for (const trace of [firstTrace, secondTrace]) {
        expect(trace[0]).toMatchObject({
          agent_handle: workspace.agent.handle,
          conversation_target: channel,
          detail: { runner_id: workspace.runnerId, runtime: "claude" },
        });
        expect(trace[1]).toMatchObject({ run_id: run?.id, agent_handle: workspace.agent.handle, given_to_turn_end_id: null });
      }
      // One record of the Run's start answers both, and says so.
      expect(firstTrace[1]?.id).toBe(secondTrace[1]?.id);
      expect(firstTrace[1]?.source_message_ids).toEqual([first, second]);
      expect(firstTrace[2]).toMatchObject({ run_id: run?.id, delivery_seq: firstTrace[1]?.delivery_seq });
    });

    it("records a wait each time its reason changes, and not on every pass", async () => {
      await machineFull();
      const asked = await say(channel, `${mention} hello`);
      // A turn of its there failed and waits to be done again.
      await database.db.insert(runs).values({
        agentId: workspace.agentId, runnerId: workspace.runnerId, targetConversationId: workspace.channelId,
        status: "failed", startedAt: now, endedAt: now, turnFrom: 0, retryThrough: 1, retryAt: new Date(now.getTime() + MINUTE), failureReason: "it broke",
      });
      await orchestrator.reconcile();
      await orchestrator.reconcile();
      advance(2 * MINUTE);
      await orchestrator.reconcile();
      await orchestrator.reconcile();

      expect(steps(ofTheAgent(await traceOf(asked)))).toEqual(["waiting no_slot", "waiting backoff", "waiting no_slot"]);
    });

    it("the Run's turns: given the delivery, numbered, and a repeated report recorded once", async () => {
      const asked = await say(channel, `${mention} hello`);
      const [run] = await runsOf(database.db);
      const runId = run?.id ?? "";
      await turnStarts(runId, 1);
      await turnEnds(runId, { turnSeq: 1, deliveredThrough: 1 });
      // A second turn without a delivery of its own, begun by a notice: its end is reported twice.
      await turnStarts(runId, 2);
      await turnEnds(runId, { turnSeq: 2, deliveredThrough: 1 });
      await turnEnds(runId, { turnSeq: 2, deliveredThrough: 1 });

      // The message was given to the first turn: the second is the Run's, not the message's.
      const trace = await traceOf(asked);
      expect(steps(trace)).toEqual(["run_started", "turn_start 1", "turn_end ok 1"]);
      expect(trace[0]?.given_to_turn_end_id).toBe(trace[2]?.id);
      expect(steps((await tracesOf(`run_id=${runId}`)).toReversed())).toEqual([
        "run_started",
        "turn_start 1",
        "turn_end ok 1",
        "turn_start 2",
        "turn_end ok 2",
      ]);
    });

    it("two turns with nothing delivered inline are two turns, however often the second's end is reported", async () => {
      const [run] = await database.db
        .insert(runs)
        .values({ agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "idle" })
        .returning({ id: runs.id });
      const runId = run?.id ?? "";
      await turnStarts(runId, 1);
      await turnEnds(runId, { turnSeq: 1, deliveredThrough: 0 });
      await turnStarts(runId, 2);
      await turnEnds(runId, { turnSeq: 2, deliveredThrough: 0 });
      await turnEnds(runId, { turnSeq: 2, deliveredThrough: 0 });
      // Repeated after a reconnection, with its start too.
      await turnStarts(runId, 2);

      expect(steps((await tracesOf(`run_id=${runId}`)).toReversed())).toEqual(["turn_start 1", "turn_end ok 1", "turn_start 2", "turn_end ok 2"]);
    });

    it("from a daemon that numbers no turns: a repeated end with the same time is recorded once", async () => {
      await say(channel, `${mention} hello`);
      const [run] = await runsOf(database.db);
      const runId = run?.id ?? "";
      await turnStarts(runId);
      const endedAt = new Date(now.getTime() + 1000);
      await turnEnds(runId, { deliveredThrough: 1, endedAt });
      await turnEnds(runId, { deliveredThrough: 1, endedAt });

      expect(steps((await tracesOf(`run_id=${runId}`)).toReversed())).toEqual(["run_started", "turn_start", "turn_end ok"]);
    });

    it("a delivery sent as a turn was ending goes to the turn after it", async () => {
      await say(channel, `${mention} one`);
      const [run] = await runsOf(database.db);
      const runId = run?.id ?? "";
      await turnStarts(runId, 1);
      const later = await say(channel, `${mention} two`);
      // The turn ends without the second message, which begins a turn of its own.
      await turnEnds(runId, { turnSeq: 1, deliveredThrough: 1 });
      await turnStarts(runId, 2);
      await turnEnds(runId, { turnSeq: 2, deliveredThrough: 2 });

      const trace = await traceOf(later);
      expect(steps(trace)).toEqual(["delivered", "turn_end ok 1", "turn_start 2", "turn_end ok 2"]);
      expect(trace[0]?.given_to_turn_end_id).toBe(trace[3]?.id);
    });

    it("the agent at work elsewhere: a one-line notice now, and a wait for its own turn", async () => {
      await say(channel, `${mention} first`);
      const direct = await say(mention, "and here too");

      expect(steps(await traceOf(direct))).toEqual(["inbox_notice", "waiting busy"]);
    });

    it("what an agent says to a Run at work waits for its turn to end; what it was given does not wait again", async () => {
      const asked = await say(channel, `${mention} first`);
      const other = await anotherAgent();
      const [otherRun] = await database.db
        .insert(runs)
        .values({ agentId: other.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "running" })
        .returning({ id: runs.id });
      const fromAgent = await say(channel, `${mention} a word from another agent`, { token: workspace.runnerToken, runId: otherRun?.id ?? "" });
      await orchestrator.reconcile();

      const [held] = ofTheAgent(await traceOf(fromAgent));
      expect(steps(held === undefined ? [] : [held])).toEqual(["waiting turn_in_flight"]);
      expect(held).toMatchObject({ run_id: (await runsOf(database.db)).find((run) => run.agentId === workspace.agentId)?.id, detail: { run_id: held?.run_id } });
      expect(steps(ofTheAgent(await traceOf(asked)))).toEqual(["run_started"]);
    });

    it("a turn that failed after the agent read the message: the backoff and the next Run still answer it", async () => {
      const asked = await say(channel, `${mention} hello`);
      const [first] = await runsOf(database.db);
      await turnStarts(first?.id ?? "", 1);
      // The turn read the conversation itself before it failed: nothing there is unread any more.
      await database.db
        .insert(readStates)
        .values({ actorId: workspace.agentId, targetKind: "conv", targetId: workspace.channelId, lastReadSeq: 1 })
        .onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: { lastReadSeq: 1 } });
      await turnEnds(first?.id ?? "", { turnSeq: 1, outcome: "error", errorClass: "runtime_exited" });
      await orchestrator.reconcile();
      advance(10 * MINUTE);
      await orchestrator.reconcile();

      const second = (await runsOf(database.db)).find((run) => run.id !== first?.id);
      const trace = await traceOf(asked);
      expect(steps(trace)).toEqual(["run_started", "turn_start 1", "turn_end error 1", "failed runtime_exited", "waiting backoff", "run_started"]);
      expect(trace.at(-1)).toMatchObject({ run_id: second?.id, detail: { retry: expect.any(String) } });
    });

    it("a turn done again answers what the failed turn was given, not what an earlier turn of its Run settled", async () => {
      const settled = await say(channel, `${mention} one`);
      const [run] = await runsOf(database.db);
      const runId = run?.id ?? "";
      await turnStarts(runId, 1);
      await turnEnds(runId, { turnSeq: 1, deliveredThrough: 1 });
      const failed = await say(channel, `${mention} two`);
      await turnStarts(runId, 2);
      await turnEnds(runId, { turnSeq: 2, outcome: "error", errorClass: "runtime_exited" });
      await orchestrator.reconcile();
      advance(10 * MINUTE);
      await orchestrator.reconcile();

      expect(steps(await traceOf(settled))).toEqual(["run_started", "turn_start 1", "turn_end ok 1"]);
      expect(steps(await traceOf(failed))).toEqual([
        "delivered",
        "turn_start 2",
        "turn_end error 2",
        "failed runtime_exited",
        "waiting backoff",
        "run_started",
      ]);
    });

    it("every message that waits is recorded, however many wait", async () => {
      await machineFull();
      const asked: string[] = [];
      for (let count = 1; count <= 25; count += 1) asked.push(await say(channel, `${mention} number ${count}`));

      for (const id of [asked[0], asked[24]]) expect(steps(ofTheAgent(await traceOf(id ?? "")))).toEqual(["waiting no_slot"]);
    });

    it("a message nobody is woken by only counts as unread", async () => {
      const said = await say(channel, "morning, all");
      expect(steps(await traceOf(said))).toEqual(["broadcast_unread_only"]);
      expect(traced).toBeGreaterThan(0);
    });

    it("a person's reply passed to the Task reporting in its thread names that Task's Run, and is no channel chatter", async () => {
      const topic = await api.send(workspace.owner, channel, { content: "Deploy it if no issues", force: true });
      const seq = topic.body.message.conv_seq;
      const task = (await api.createTask(workspace.owner, { title: "Deploy", assignee: workspace.agent.handle, from_message: { target: channel, seq } })).body.task;
      await orchestrator.reconcile();
      const taskRun = (await runsOf(database.db)).find((run) => run.taskId === task.id);
      if (taskRun === undefined) throw new Error("no Run for the Task");
      await turnEnds(taskRun.id);
      await orchestrator.reconcile();

      const reply = await say(`${channel}:${seq}`, "Hold on");
      const trace = await traceOf(reply);
      expect(steps(trace)).toEqual(["delivered"]);
      expect(trace[0]).toMatchObject({ agent_handle: workspace.agent.handle, run_id: taskRun.id });
    });

    it("a person's reply passed to a Task that waits for a slot says what it waits for", async () => {
      await machineFull();
      const topic = await api.send(workspace.owner, channel, { content: "Deploy it if no issues", force: true });
      const seq = topic.body.message.conv_seq;
      await api.createTask(workspace.owner, { title: "Deploy", assignee: workspace.agent.handle, from_message: { target: channel, seq } });
      await orchestrator.reconcile();

      const reply = await say(`${channel}:${seq}`, "Hold on");
      const trace = await traceOf(reply);
      expect(steps(trace)).toEqual(["waiting no_slot"]);
      expect(trace[0]).toMatchObject({ agent_handle: workspace.agent.handle });
      expect(trace[0]?.source_message_ids).toContain(reply);
    });

    it("a message too many hops from a person's says whom it did not wake", async () => {
      const other = await anotherAgent();
      const [run] = await database.db
        .insert(runs)
        .values({ agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "running", wakeDepth: 3 })
        .returning({ id: runs.id });
      const said = await say(channel, `@${other.handle} your turn`, { token: workspace.runnerToken, runId: run?.id ?? "" });

      const trace = await traceOf(said);
      expect(steps(trace)).toEqual(["not_woken hop_limit"]);
      expect(trace[0]).toMatchObject({ agent_handle: other.handle, detail: { hop: 4, limit: 4 } });
    });

    it("a Run nothing was heard of for too long failed by the server's judgment", async () => {
      const asked = await say(channel, `${mention} hello`);
      advance(31 * MINUTE);
      await orchestrator.reconcile();

      const trace = await traceOf(asked);
      expect(steps(trace).slice(0, 2)).toEqual(["run_started", "failed lease_expired"]);
      expect(trace[1]?.detail).toMatchObject({ by: "server", turn_in_flight: true });
    });

    it("is for the owner and agents: no other person, and nobody signed out", async () => {
      const said = await say(channel, "morning, all");
      const person = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
      for (const path of [`/api/debug/messages/${said}/trace`, "/api/debug/traces"]) {
        const byPerson = await api.call(person.token, "GET", path);
        expect([byPerson.status, byPerson.error?.message]).toEqual([403, "Only the owner, or an agent, may read wake records."]);
        expect((await api.call(undefined, "GET", path)).status).toBe(401);
      }
      expect(steps(await traceOf(said, workspace.agent))).toEqual(["broadcast_unread_only"]);
      const unknown = await api.call(workspace.owner.token, "GET", "/api/debug/messages/not-a-message/trace");
      expect(unknown.status).toBe(404);
    });

    it("shows an agent no Run of a conversation it may not see, and reading moves nothing it has read", async () => {
      const viewer = await anotherAgent();
      await say(mention, "in private");
      const [privateRun] = await runsOf(database.db);
      const here = await say(channel, `${mention} and here`);
      const readBefore = await database.db.select().from(readStates).where(eq(readStates.actorId, viewer.id));

      const byOwner = await traceOf(here);
      const byAgent = await traceOf(here, viewer);
      expect(steps(byAgent)).toEqual(steps(byOwner));
      expect(steps(byAgent)).toEqual(["inbox_notice", "waiting busy"]);
      expect(byOwner.map((trace) => trace.run_id)).toEqual([privateRun?.id, privateRun?.id]);
      expect(byOwner[0]?.detail).toMatchObject({ run_conversation_id: expect.any(String) });
      expect(byAgent.map((trace) => [trace.run_id, trace.source_message_ids])).toEqual([
        [null, [here]],
        [null, [here]],
      ]);
      expect(byAgent.map((trace) => trace.detail)).toEqual([{ urgent: true, needs_agent: true }, {}]);

      // Listed, the agent's records of the direct conversation are not there at all.
      const listed = await api.call<WakeTracesResponse>(viewer.token, "GET", `/api/debug/traces?agent=${workspace.agent.handle}`);
      expect(listed.status).toBe(200);
      expect(listed.body.traces.map((trace) => trace.conversation_target)).toEqual([channel, channel]);
      expect(await database.db.select().from(readStates).where(eq(readStates.actorId, viewer.id))).toEqual(readBefore);
    });

    it("shows an agent of a Run stopped for another conversation only the messages it may see", async () => {
      const viewer = await anotherAgent();
      await say(channel, `${mention} here first`);
      const [run] = await runsOf(database.db);
      await turnStarts(run?.id ?? "", 1);
      await turnEnds(run?.id ?? "", { turnSeq: 1, deliveredThrough: 1 });
      const direct = await say(mention, "now in private");

      const ofRun = async (as: { token: string }) =>
        (await api.call<WakeTracesResponse>(as.token, "GET", `/api/debug/traces?run_id=${run?.id ?? ""}`)).body.traces.find(
          (trace) => trace.step === "run_stopped",
        );
      expect(await ofRun(workspace.owner)).toMatchObject({ reason: "other_conversation", source_message_ids: [direct], detail: { by: "server" } });
      expect(await ofRun(viewer)).toMatchObject({ reason: "other_conversation", run_id: run?.id, source_message_ids: [], detail: { by: "server" } });
      expect((await ofRun(viewer))?.detail).not.toHaveProperty("for_conversation_id");
    });

    it("gives an agent the codes of a failure and a retry, never their words", async () => {
      const viewer = await anotherAgent();
      const asked = await say(channel, `${mention} hello`);
      const [first] = await runsOf(database.db);
      await turnStarts(first?.id ?? "", 1);
      await turnEnds(first?.id ?? "", { turnSeq: 1, outcome: "error", errorClass: "runtime_exited" });
      await orchestrator.reconcile();
      advance(10 * MINUTE);
      await orchestrator.reconcile();

      const byOwner = await traceOf(asked);
      const byAgent = await traceOf(asked, viewer);
      expect(steps(byAgent)).toEqual(steps(byOwner));
      expect(byOwner.at(-1)?.detail).toMatchObject({ retry: expect.any(String) });
      expect(byOwner.find((trace) => trace.step === "failed")?.detail).toHaveProperty("why");
      for (const trace of byAgent) {
        expect(trace.detail).not.toHaveProperty("retry");
        expect(trace.detail).not.toHaveProperty("why");
        expect(trace.detail).not.toHaveProperty("runner_id");
      }
      expect(byAgent.find((trace) => trace.step === "turn_end")?.detail).toEqual({ error_class: "runtime_exited", delivered_through_assumed: true });
      expect(byAgent.find((trace) => trace.step === "waiting")?.detail).toMatchObject({ until: expect.any(String) });
      expect(byAgent.at(-1)).toMatchObject({ step: "run_started", run_id: (await runsOf(database.db)).find((run) => run.id !== first?.id)?.id });
    });

    it("lists the latest records by agent, page by page", async () => {
      for (const word of ["one", "two", "three"]) {
        await say(channel, `${mention} ${word}`);
        advance(1000);
      }
      const first = await api.call<WakeTracesResponse>(workspace.owner.token, "GET", `/api/debug/traces?agent=${mention.slice(1)}&limit=1`);
      expect(first.body.traces).toHaveLength(1);
      expect(first.body.next_before).not.toBeNull();
      const rest = await api.call<WakeTracesResponse>(
        workspace.owner.token,
        "GET",
        `/api/debug/traces?agent=${mention.slice(1)}&before=${encodeURIComponent(first.body.next_before ?? "")}`,
      );
      expect([...first.body.traces, ...rest.body.traces].map((trace) => trace.at)).toEqual(
        [...first.body.traces, ...rest.body.traces].map((trace) => trace.at).toSorted().toReversed(),
      );
      expect(rest.body.traces.length).toBeGreaterThan(0);
    });

    it("forgets records older than a week", async () => {
      await say(channel, "morning, all");
      advance(8 * 24 * 60 * MINUTE);
      await orchestrator.stop();
      build();
      await ready();
      await orchestrator.reconcile();
      expect(await database.db.select().from(wakeTraces)).toEqual([]);
    });

    describe("when each turn started, once its record is forgotten", () => {
      const WEEK = 7 * 24 * 60 * MINUTE;
      let runId: string;

      beforeEach(async () => {
        const [run] = await database.db
          .insert(runs)
          .values({ agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "idle" })
          .returning({ id: runs.id });
        runId = run?.id ?? "";
      });

      it("is the same as before, a start after its end counts as no time, and a turn that never ended is let go", async () => {
        await turnStarts(runId, 1);
        advance(10 * MINUTE);
        await turnEnds(runId, { turnSeq: 1 });
        // The machine's clock is behind the server's: the end it reports is before the start the server heard of.
        await turnStarts(runId, 2);
        await turnEnds(runId, { turnSeq: 2, endedAt: new Date(now.getTime() - MINUTE) });
        await turnStarts(runId, 3);
        await turnStarts(runId);

        const before = await turns();
        expect(before).toEqual([
          { turnSeq: 1, start: "2026-12-07T08:00:00", minutes: 10 },
          { turnSeq: 2, start: "2026-12-07T08:09:00", minutes: 0 },
        ]);
        expect(await kept()).toEqual([null, null]);

        await forgetOldTraces(database.db, new Date(now.getTime() + WEEK + 1));
        expect(await database.db.select().from(wakeTraces)).toEqual([]);
        expect(await turns()).toEqual(before);
        expect(await kept()).toEqual(["2026-12-07T08:00:00.000Z", "2026-12-07T08:09:00.000Z"]);
      });

      it("a start that cannot be kept is not forgotten either, and the next hour does both", async () => {
        await turnStarts(runId, 1);
        advance(10 * MINUTE);
        await turnEnds(runId, { turnSeq: 1 });
        advance(WEEK);
        const allow = await refuseTurnEnds(database.db);
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
          await orchestrator.reconcile();
          expect(logged).toHaveBeenCalledWith(expect.stringContaining("Forgetting old records"), expect.anything());
        } finally {
          logged.mockRestore();
          await allow();
        }
        expect(await startRecords()).toEqual([{ turnSeq: 1 }]);
        expect(await kept()).toEqual([null]);

        advance(60 * MINUTE);
        await orchestrator.reconcile();
        expect(await startRecords()).toEqual([]);
        expect(await kept()).toEqual(["2026-12-07T08:00:00.000Z"]);
      });

      it("a start reported again after it was kept does not replace it", async () => {
        await turnStarts(runId, 1);
        advance(10 * MINUTE);
        await turnEnds(runId, { turnSeq: 1 });
        advance(WEEK);
        await forgetOldTraces(database.db, now);
        await turnStarts(runId, 1);
        expect(await startRecords()).toEqual([{ turnSeq: 1 }]);

        await forgetOldTraces(database.db, new Date(now.getTime() + WEEK + 1));
        expect(await startRecords()).toEqual([]);
        expect(await kept()).toEqual(["2026-12-07T08:00:00.000Z"]);
      });
    });
  });
}
