import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FRESH_SESSION_FEATURE,
  READ_AT_HEADER,
  RUN_ID_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  type ChannelMembersResponse,
  type RunDeliverFrame,
  type RunnerPauseResponse,
  type RunnerResumeResponse,
  type RunnerSelfResponse,
  type RunnersResponse,
  type RunStartFrame,
  type RunnerDrainFrame,
  type RunStopFrame,
  type ServerFrame,
  type TaskDto,
  type TokenUsage,
} from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import {
  actors,
  conversationMembers,
  conversations,
  credentialLimits,
  messages,
  obligations,
  pushDeliveries,
  readStates,
  runners,
  runs,
  tasks as taskRows,
  wakes,
} from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  joinConversation,
  messagesOf,
  readStatesOf,
  runsOf,
  seedWorkspace,
  setAgentRuntime,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import { CURRENT_PRICE_VERSION } from "../usage/prices.ts";
import { createOrchestrator, type Orchestrator, type OrchestratorConfig } from "./orchestrator.ts";
import { pauseColumns } from "./runnerPause.ts";
import { createWaitingWakesRegistry } from "./waitingWakes.ts";
import * as wake from "./wake.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };
const MINUTE = 60_000;

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let orchestrator: Orchestrator;
let sent: ServerFrame[];
let connected: boolean;
let now: Date;
let channel: string;
let mention: string;
/** What the orchestrator announced for browsers, in order: `runs`, `tasks`, or the id of a conversation it posted into. */
let announced: string[];
/** Conversations whose receipts the orchestrator or the API said changed, in order. */
let receiptsAnnounced: string[];

/** Builds the orchestrator and the API in front of it, as the server wires them. */
function build(config: Partial<OrchestratorConfig> = {}): void {
  const waitingWakes = createWaitingWakesRegistry();
  orchestrator = createOrchestrator({
    db: database.db,
    send: (_runnerId, frame) => {
      if (connected) sent.push(frame);
      return connected;
    },
    onRunsChanged: () => announced.push("runs"),
    onConversationUpdated: (conversationId) => announced.push(conversationId),
    onTasksChanged: () => announced.push("tasks"),
    onReceiptsChanged: (conversationId) => receiptsAnnounced.push(conversationId),
    config: { now: () => now, backoffBaseMs: 15_000, backoffMaxMs: 10 * MINUTE, giveUpAfterFailures: 3, ...config },
    waitingWakes,
  });
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => orchestrator.messageSent(message),
      onTaskChanged: (change) => {
        if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
        orchestrator.taskChanged();
      },
      onRunEnded: (run) => orchestrator.runEnded(run),
      waitingWakes,
      onReceiptsChanged: (conversationId) => receiptsAnnounced.push(conversationId),
      isRunnerOnline: () => connected,
      runnerPauses: orchestrator,
      defaultTaskSlots: config.defaultTaskSlots,
      onRunnerChanged: () => orchestrator.taskChanged(),
    }),
  );
}

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  // The orchestrator looks at every agent and every Run, so each test starts from nothing.
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  channel = `#${workspace.channelName}`;
  mention = `@${workspace.agent.handle}`;
  sent = [];
  announced = [];
  receiptsAnnounced = [];
  connected = true;
  now = new Date("2026-12-05T12:00:00Z");
  build();
});
afterEach(async () => {
  await orchestrator.stop();
});

/** `receivedThrough`: how far each Run's daemon got with what it was sent; left out, as a daemon that does not say. */
const ready = (activeRunIds: string[] = [], receivedThrough?: Record<string, number>) =>
  orchestrator.handleFrame(workspace.runnerId, {
    type: "runner:ready",
    runner_version: "test",
    active_run_ids: activeRunIds,
    ...(receivedThrough === undefined ? {} : { received_through: receivedThrough }),
  });
const starts = () => sent.filter((frame): frame is RunStartFrame => frame.type === "run:start");
const deliveries = () => sent.filter((frame): frame is RunDeliverFrame => frame.type === "run:deliver");
/** What a notice of a person's message that wakes the agent ends with. */
const ANSWER_OR_LEAVE = " (answer it now, or leave it: Pier wakes you there for it after this turn)";
const notices = () => deliveries().filter((frame) => frame.mode === "notice");
const stops = () => sent.filter((frame): frame is RunStopFrame => frame.type === "run:stop");
const allRuns = () => runsOf(database.db);
const ago = (minutes: number): Date => new Date(now.getTime() - minutes * MINUTE);
const advance = (ms: number): void => {
  now = new Date(now.getTime() + ms);
};

/** Sends as the owner and lets the pass that the message asked for finish. */
async function say(target: string, text: string, as: { token: string; runId?: string } = workspace.owner): Promise<void> {
  const result = await api.send(as, target, { content: text, force: true });
  expect(result.status).toBe(201);
  await orchestrator.reconcile();
}

const turnEnds = (
  runId: string,
  outcome: "ok" | "error" | "aborted" = "ok",
  extra: {
    usage?: TokenUsage;
    session?: string;
    errorClass?: string;
    reason?: string;
    deliveredThrough?: number;
    /** How large the session's context is, and when the turn ended, as a daemon that says so reports them. */
    context?: { tokens: number | null; endedAt: Date };
    model?: string;
  } = {},
) =>
  orchestrator.handleFrame(workspace.runnerId, {
    type: "run:turn_end",
    run_id: runId,
    outcome,
    usage: extra.usage ?? NO_USAGE,
    ...(extra.session === undefined ? {} : { runtime_session_id: extra.session }),
    ...(extra.errorClass === undefined ? {} : { error_class: extra.errorClass }),
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    ...(extra.deliveredThrough === undefined ? {} : { delivered_through: extra.deliveredThrough }),
    ...(extra.context === undefined ? {} : { context_tokens: extra.context.tokens, ended_at: extra.context.endedAt.toISOString() }),
    ...(extra.model === undefined ? {} : { model: extra.model }),
  });

/** A second agent on the same machine, in the channel. */
async function anotherAgent(runtime = "claude"): Promise<TestActor> {
  return database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime });
    await joinConversation(tx, workspace.channelId, agent.id);
    return agent;
  });
}

const asRunOf = (runId: string) => ({ token: workspace.runnerToken, runId });

/** A thread in a private channel that the agent follows and has lost sight of: it was removed from the channel. */
async function threadTheAgentCanNoLongerSee(): Promise<string> {
  const room = await database.db.transaction((tx) =>
    createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]),
  );
  const rootMessage = await api.send(workspace.owner, room.id, { content: "root", force: true });
  const thread = await database.db.transaction((tx) =>
    createConversation(tx, { kind: "thread", parentConversationId: room.id, parentMessageId: rootMessage.body.message.id }),
  );
  await database.db
    .insert(readStates)
    .values({ actorId: workspace.agentId, targetKind: "conv", targetId: thread.id, following: true });
  await database.db
    .delete(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, room.id), eq(conversationMembers.actorId, workspace.agentId)));
  await orchestrator.reconcile();
  return thread.id;
}

/** Stored before the server looks, as when the agent reads its direct conversation during a turn. */
const storedQuietly = (text: string) =>
  database.db.transaction((tx) =>
    sendMessage(tx, { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" }, mention, { content: text }, undefined),
  );
/** The agent's rows, by message number, with how each was settled. */
const rows = async () =>
  (await database.db
    .select({ seq: obligations.causeSeq, how: obligations.settledHow })
    .from(obligations)
    .where(eq(obligations.debtorId, workspace.agentId))
    .orderBy(obligations.causeSeq)).map((row) => [Number(row.seq), row.how]);
/** The Run reads the conversation through its daemon, whose clock reads `at`. */
const readByDaemonAt = (runId: string, target: string, at: Date) =>
  api.call(workspace.runnerToken, "GET", `/api/conversations/${encodeURIComponent(target)}/messages`, {
    headers: { [RUN_ID_HEADER]: runId, [READ_AT_HEADER]: at.toISOString() },
  });
/** A turn of the Run's begun by a notice, say: nothing is delivered for it. */
const anotherTurnBegins = (runId: string) => orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: runId, turn_seq: 2 });

describe("what wakes an agent", () => {
  beforeEach(() => ready());

  it("a renamed agent, by its old handle: the Run is keyed by its first handle and told the one it has now", async () => {
    const first = workspace.agent.handle;
    const current = `renamed-${first.slice(-8)}`;
    const renamed = await api.call(workspace.owner.token, "PATCH", `/api/agents/${first}`, { body: { handle: current } });
    expect([renamed.status, renamed.error?.message]).toEqual([200, undefined]);

    await say(channel, `@${first} what is the plan?`);

    const [run] = await allRuns();
    expect(starts()).toEqual([{ type: "run:start", run_id: run?.id, agent_handle: first, current_handle: current, runtime: "claude" }]);
  });

  it("a mention in a channel: a Run is created and given the message", async () => {
    await say(channel, `${mention} what is the plan?`);

    const [run] = await allRuns();
    expect(run).toMatchObject({
      agentId: workspace.agentId,
      targetConversationId: workspace.channelId,
      runnerId: workspace.runnerId,
      status: "starting",
      taskId: null,
      wakeDepth: 0,
      pendingDeliveries: { [workspace.channelId]: { delivered: 1 } },
    });
    expect(run?.leaseExpiresAt).toEqual(new Date(now.getTime() + 10 * MINUTE));
    expect(sent).toEqual([
      { type: "runner:welcome", live_run_ids: [] },
      { type: "run:start", run_id: run?.id, agent_handle: workspace.agent.handle, runtime: "claude" },
      {
        type: "run:deliver",
        run_id: run?.id,
        mode: "inline",
        urgent: true,
        text: expect.stringContaining(`  │ ${mention} what is the plan?`),
        seen: [
          {
            conversation_id: workspace.channelId,
            target: channel,
            read_seq: 0,
            messages: [{ id: expect.any(String), conv_seq: 1 }],
          },
        ],
        delivery_seq: 1,
        // The channel has no guide: said, so that a session that saw one stops being shown it.
        guide: null,
      },
    ]);
  });

  it("nothing while the switch its release makes is not made, and what is owed once it is (T-1136:46, 6)", async () => {
    // A mark the switch cannot make sense of fails it, as any error would (obligations/switch.ts).
    await database.db.execute(sql.raw(`COMMENT ON TABLE "obligations" IS 'T-1136 switch never'`));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await orchestrator.stop();
      build();
      await ready();
      await say(channel, `${mention} what is the plan?`);
      expect(await allRuns()).toEqual([]);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("nobody is handed anything until it is made"), expect.anything());
    } finally {
      await database.db.execute(sql.raw(`COMMENT ON TABLE "obligations" IS NULL`));
      logged.mockRestore();
    }

    await orchestrator.reconcile();
    expect(await allRuns()).toMatchObject([{ agentId: workspace.agentId, pendingDeliveries: { [workspace.channelId]: { delivered: 1 } } }]);
  });

  it("not what is merely said in a channel it belongs to", async () => {
    await say(channel, "lunch anyone?");
    await say(channel, `write to someone${mention}.example`);

    expect(await allRuns()).toEqual([]);
  });

  it("a direct message", async () => {
    await say(mention, "a word in private");

    expect(starts()).toHaveLength(1);
    expect(deliveries()[0]?.text).toContain(`<pier-messages conversation="@${workspace.owner.handle}">`);
  });

  it("a reply in a thread it takes part in, and not one in a thread it does not", async () => {
    // Two threads cannot hang from one message, so each gets its own root.
    const roots = [
      await api.send(workspace.owner, channel, { content: "root of one thread", force: true }),
      await api.send(workspace.owner, channel, { content: "root of another", force: true }),
    ];
    const [taken, other] = await database.db.transaction((tx) =>
      Promise.all(
        roots.map((root) =>
          createConversation(tx, {
            kind: "thread",
            parentConversationId: workspace.channelId,
            parentMessageId: root.body.message.id,
          }),
        ),
      ),
    );
    if (taken === undefined || other === undefined) throw new Error("two threads were expected");

    await say(other.id, "nobody asked the agent");
    expect(await allRuns()).toEqual([]);

    await say(taken.id, `${mention} join us`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "");
    sent = [];
    await say(taken.id, "and one more thing, no mention this time");

    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]?.text).toContain("  │ and one more thing, no mention this time");
  });

  it("in a thread it takes part in, another agent's reply only when it names it (T-952)", async () => {
    const second = await anotherAgent();
    const [secondRun] = await database.db
      .insert(runs)
      .values({ agentId: second.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "idle" })
      .returning();
    const posted = await api.send(workspace.agent, channel, { content: "I posted this", force: true });
    const thread = `${channel}:${posted.body.message.conv_seq}`;
    sent = [];

    // The agent follows the thread under its own message, and the other agent's reply names nobody: its sender is told.
    const plain = await api.send(asRunOf(secondRun?.id ?? ""), thread, { content: "an agent's reply that names nobody", force: true });
    expect(plain.body.not_woken_followers).toEqual([workspace.agent.handle]);
    await orchestrator.reconcile();
    expect((await allRuns()).filter((each) => each.agentId === workspace.agentId)).toEqual([]);

    const named = await api.send(asRunOf(secondRun?.id ?? ""), thread, { content: `${mention} over to you`, force: true });
    expect(named.body).not.toHaveProperty("not_woken_followers");
    await orchestrator.reconcile();
    const [run] = (await allRuns()).filter((each) => each.agentId === workspace.agentId);
    expect(run).toBeDefined();
    expect(deliveries().at(-1)?.text).toContain("Woken by: a mention.");
    await turnEnds(run?.id ?? "");
    sent = [];

    // A person's reply that names nobody still wakes it, as every follower, and tells nobody of followers.
    const byPerson = await api.send(workspace.owner, thread, { content: "a person's reply that names nobody", force: true });
    expect(byPerson.body).not.toHaveProperty("not_woken_followers");
    await orchestrator.reconcile();
    expect(deliveries().filter((frame) => frame.run_id === run?.id).at(-1)?.text).toContain("  │ a person's reply that names nobody");
  });

  it("a reply under its own message in a channel, without a mention", async () => {
    const posted = await api.send(workspace.agent, channel, { content: "I posted this", force: true });
    expect(await allRuns()).toEqual([]);

    await say(`${channel}:${posted.body.message.conv_seq}`, "a reply that names nobody");

    const [run] = await allRuns();
    expect(run?.agentId).toBe(workspace.agentId);
    expect(deliveries()[0]?.text).toContain(`<pier-messages conversation="${channel}:${posted.body.message.conv_seq}" thread_in="${channel}">`);
    expect(deliveries()[0]?.text).toContain("  │ a reply that names nobody");
  });

  it("never its own message, even one that names it", async () => {
    await say(mention, "go");
    const [run] = await allRuns();
    await say(channel, `${mention} note to self`, asRunOf(run?.id ?? ""));
    await turnEnds(run?.id ?? "");
    sent = [];
    await orchestrator.reconcile();

    // Its Run waits where it was: nothing was sent, and it was not ended to make room for another.
    expect(sent).toEqual([]);
    expect((await allRuns()).map((each) => each.status)).toEqual(["idle"]);
  });

  it("in a thread it stopped following, only a mention", async () => {
    const thread = await threadTheAgentTakesPartIn();
    expect((await watch(false, workspace.agent, thread)).body).toMatchObject({ target: thread, watching: false });

    await say(thread, "chatter in the thread");
    expect(deliveries()).toEqual([]);
    await say(thread, `${mention} this one matters`);
    expect(deliveries()).toHaveLength(1);
  });

  it("nothing it has already read for itself in the Run serving it, once that turn ended well", async () => {
    await say(channel, `${mention} go`);
    const [run] = await allRuns();
    // Stored and read before the server looks, as when the agent reads its channel during a turn.
    await database.db.transaction((tx) =>
      sendMessage(
        tx,
        { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" },
        channel,
        { content: `${mention} for your information` },
        undefined,
      ),
    );
    expect((await api.read(asRunOf(run?.id ?? ""), channel)).status).toBe(200);
    await turnEnds(run?.id ?? "");
    sent = [];

    await orchestrator.reconcile();

    // Its Run waits where it was, and is given nothing again.
    expect(sent).toEqual([]);
    expect((await allRuns()).map((each) => each.status)).toEqual(["idle"]);
  });

  describe("what a turn read, settled only by that turn ending well (T-1136:55, 2b)", () => {
    it("not by a repeated report of the turn before, once a later delivery began another, which then fails", async () => {
      await say(mention, "one");
      const runId = (await allRuns())[0]?.id ?? "";
      await turnEnds(runId, "ok", { deliveredThrough: 1 });
      await say(mention, "two");
      const [run] = await allRuns();
      expect(run?.pendingDeliveries).toMatchObject({ [run?.targetConversationId ?? ""]: { delivered: 2 } });
      await storedQuietly("three");
      await storedQuietly("four, which matters");
      expect((await api.read(asRunOf(runId), `@${workspace.owner.handle}`)).status).toBe(200);

      // The daemon reports the end of the first turn again, as after a reconnect.
      await turnEnds(runId, "ok", { deliveredThrough: 1 });
      expect(await rows()).toEqual([[1, "given"], [2, null], [3, null], [4, null]]);

      await turnEnds(runId, "error", { deliveredThrough: 2, errorClass: "crashed" });
      expect(await rows()).toEqual([[1, "given"], [2, null], [3, null], [4, null]]);
    });

    it("by a turn that was given nothing new, as it ended", async () => {
      await say(mention, "one");
      const runId = (await allRuns())[0]?.id ?? "";
      await turnEnds(runId, "ok", { deliveredThrough: 1 });
      await anotherTurnBegins(runId);
      await storedQuietly("two");
      expect((await api.read(asRunOf(runId), `@${workspace.owner.handle}`)).status).toBe(200);

      await turnEnds(runId, "ok", { deliveredThrough: 1, context: { tokens: null, endedAt: new Date(Date.now() + 1_000) } });
      expect(await rows()).toEqual([[1, "given"], [2, "read"]]);
    });

    it("not by a repeated report of a turn that ended before it read", async () => {
      await say(mention, "one");
      const runId = (await allRuns())[0]?.id ?? "";
      const firstEnded = new Date(Date.now() - 1_000);
      await turnEnds(runId, "ok", { deliveredThrough: 1, context: { tokens: null, endedAt: firstEnded } });
      await anotherTurnBegins(runId);
      await storedQuietly("two");
      expect((await api.read(asRunOf(runId), `@${workspace.owner.handle}`)).status).toBe(200);

      await turnEnds(runId, "ok", { deliveredThrough: 1, context: { tokens: null, endedAt: firstEnded } });
      expect(await rows()).toEqual([[1, "given"], [2, null]]);
    });

    // The daemon dates the read and the turn's end by its own clock, however far it is from the database's (Codex on PR #600).
    it("by the turn that read it, by a daemon whose clock is behind the database's", async () => {
      await say(mention, "one");
      const runId = (await allRuns())[0]?.id ?? "";
      await turnEnds(runId, "ok", { deliveredThrough: 1 });
      await anotherTurnBegins(runId);
      await storedQuietly("two");
      const daemonNow = new Date(Date.now() - 10 * 60_000);
      expect((await readByDaemonAt(runId, `@${workspace.owner.handle}`, daemonNow)).status).toBe(200);

      await turnEnds(runId, "ok", { deliveredThrough: 1, context: { tokens: null, endedAt: new Date(daemonNow.getTime() + 1_000) } });
      expect(await rows()).toEqual([[1, "given"], [2, "read"]]);
    });

    it("not by a repeated report of the turn before, from a daemon whose clock is ahead of the database's", async () => {
      await say(mention, "one");
      const runId = (await allRuns())[0]?.id ?? "";
      const daemonNow = new Date(Date.now() + 10 * 60_000);
      const firstEnded = new Date(daemonNow.getTime() - 1_000);
      await turnEnds(runId, "ok", { deliveredThrough: 1, context: { tokens: null, endedAt: firstEnded } });
      await anotherTurnBegins(runId);
      await storedQuietly("two");
      expect((await readByDaemonAt(runId, `@${workspace.owner.handle}`, daemonNow)).status).toBe(200);

      await turnEnds(runId, "ok", { deliveredThrough: 1, context: { tokens: null, endedAt: firstEnded } });
      expect(await rows()).toEqual([[1, "given"], [2, null]]);
    });

    it("refuses a read dated other than as an instant in UTC", async () => {
      await say(mention, "one");
      const runId = (await allRuns())[0]?.id ?? "";
      const read = await api.call(workspace.runnerToken, "GET", `/api/conversations/${encodeURIComponent(`@${workspace.owner.handle}`)}/messages`, {
        headers: { [RUN_ID_HEADER]: runId, [READ_AT_HEADER]: "yesterday" },
      });
      expect(read.status).toBe(400);
      expect(read.error?.message).toBe(`${READ_AT_HEADER} must be an ISO instant in UTC.`);
    });
  });

  it("what it read for itself from its own token, outside any Run: reading settles nothing (T-1136)", async () => {
    await say(mention, "go");
    await turnEnds((await allRuns())[0]?.id ?? "");
    await orchestrator.reconcile();
    await database.db.transaction((tx) =>
      sendMessage(
        tx,
        { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" },
        channel,
        { content: `${mention} for your information` },
        undefined,
      ),
    );
    await api.read(workspace.agent, channel);
    sent = [];

    await orchestrator.reconcile();

    // The mention is still owed: the agent is woken in the channel for it.
    expect(deliveries()).toEqual([expect.objectContaining({ text: expect.stringContaining(`${mention} for your information`) })]);
  });

  it("what a person said where it looked while busy elsewhere, once that turn ended, and only once (T-1075)", async () => {
    const thread = await threadTheAgentTakesPartIn();
    await say(mention, "review this");
    const review = (await allRuns()).find((run) => run.status !== "stopped");
    expect(review?.targetConversationId).not.toBe(workspace.channelId);
    await say(thread, "any news here?");
    sent = [];

    // Told of it, it reads the thread, says nothing there, and its turn ends.
    const page = await api.read(asRunOf(review?.id ?? ""), thread, "?unread=true");
    expect(page.body.messages.at(-1)?.content).toBe("any news here?");
    await turnEnds(review?.id ?? "");
    await orchestrator.reconcile();

    const there = (await allRuns()).find((run) => run.status !== "stopped");
    expect(there?.targetConversationId).toBe(page.body.conversation.id);
    expect(there?.wakeDepth).toBe(0);
    expect((await agentDeliveries()).map((frame) => frame.text)).toEqual([expect.stringContaining("  │ any news here?")]);
    sent = [];
    await turnEnds(there?.id ?? "");
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
  });

  it("nothing a person said that it answered there while busy elsewhere (T-1075)", async () => {
    const thread = await threadTheAgentTakesPartIn();
    await say(mention, "review this");
    const review = (await allRuns()).find((run) => run.status !== "stopped");
    await say(thread, "any news here?");
    const page = await api.read(asRunOf(review?.id ?? ""), thread, "?unread=true");
    const through = page.body.messages.at(-1)?.conv_seq ?? 0;
    receiptsAnnounced = [];
    const answered = await api.send(asRunOf(review?.id ?? ""), thread, "None yet.", { [SEEN_UP_TO_SEQ_HEADER]: String(through), [SEEN_MESSAGE_IDS_HEADER]: "" });
    expect(answered.status).toBe(201);
    expect(receiptsAnnounced).toContain(page.body.conversation.id);
    sent = [];

    await turnEnds(review?.id ?? "");
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
  });

  it("nothing in a thread it followed and can no longer see", async () => {
    await say(mention, "go");
    await turnEnds((await allRuns())[0]?.id ?? "");
    const thread = await threadTheAgentCanNoLongerSee();
    sent = [];

    await say(thread, "between those who stayed");

    expect(sent).toEqual([]);
    expect((await allRuns()).map((run) => run.status)).toEqual(["idle"]);
  });

  it("nothing in an archived conversation", async () => {
    // Stored without telling the orchestrator, so that no pass looks before the conversation is archived.
    await database.db.transaction((tx) =>
      sendMessage(
        tx,
        { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" },
        channel,
        { content: `${mention} too late` },
        undefined,
      ),
    );
    await database.db.update(conversations).set({ archivedAt: now }).where(eq(conversations.id, workspace.channelId));
    await orchestrator.reconcile();

    expect(await allRuns()).toEqual([]);
  });
});

describe("a chain of agents waking agents", () => {
  beforeEach(() => ready());

  it("grows by one hop with each message a Run sends, and a person's message starts it over", async () => {
    const second = await anotherAgent();
    await say(channel, `${mention} start`);
    const [first] = await allRuns();
    await say(channel, `@${second.handle} your turn`, asRunOf(first?.id ?? ""));
    const secondRun = (await allRuns()).find((run) => run.agentId === second.id);
    await say(channel, `${mention} back to you`, asRunOf(secondRun?.id ?? ""));
    await say(channel, `${mention} and from me`);

    expect(secondRun?.wakeDepth).toBe(1);
    expect((await messagesOf(database.db, workspace.channelId)).map((message) => message.wakeDepth)).toEqual([0, 1, 2, 0]);
  });

  it("moves on with each message a waiting Run is given", async () => {
    const second = await anotherAgent();
    await say(channel, `${mention} start`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "");
    await say(channel, `@${second.handle} your turn`, asRunOf(first?.id ?? ""));
    const secondRun = (await allRuns()).find((run) => run.agentId === second.id);

    await say(channel, `${mention} back to you`, asRunOf(secondRun?.id ?? ""));

    expect((await allRuns()).find((run) => run.id === first?.id)).toMatchObject({ status: "running", wakeDepth: 2 });
  });

  it("stops at the limit: a message that deep is unread and wakes nobody", async () => {
    build({ wakeDepthLimit: 2 });
    await ready();
    const second = await anotherAgent();
    await say(channel, `${mention} start`);
    const [first] = await allRuns();
    await say(channel, `@${second.handle} hop one`, asRunOf(first?.id ?? ""));
    const secondRun = (await allRuns()).find((run) => run.agentId === second.id);
    await turnEnds(first?.id ?? "");
    sent = [];

    await say(channel, `${mention} hop two`, asRunOf(secondRun?.id ?? ""));

    expect((await messagesOf(database.db, workspace.channelId)).at(-1)?.wakeDepth).toBe(2);
    expect(deliveries()).toEqual([]);
    expect((await api.inbox(workspace.agent)).body.entries[0]).toMatchObject({ unread: 2, mentioned: true });
  });

  it("leaves a message at the limit to a notice, where the agent is at work, since nothing else will bring it", async () => {
    build({ wakeDepthLimit: 2 });
    await ready();
    const second = await anotherAgent();
    await say(channel, `${mention} start`);
    const [secondRun] = await database.db
      .insert(runs)
      .values({ agentId: second.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "running", wakeDepth: 1 })
      .returning();
    sent = [];

    await say(channel, `${mention} two hops in`, asRunOf(secondRun?.id ?? ""));

    expect(sent).toEqual([
      {
        type: "run:deliver",
        run_id: (await allRuns()).find((run) => run.agentId === workspace.agentId)?.id,
        mode: "notice",
        urgent: false,
        text: `[Pier inbox notice] New message from @${second.handle} in ${channel}, mentioning you: pier read '${channel}' --unread`,
        seen: [],
      },
    ]);
  });

  it("takes the shallowest of the messages a Run was given together", async () => {
    const second = await anotherAgent();
    connected = false;
    orchestrator.runnerDisconnected(workspace.runnerId);
    await database.db.insert(runs).values({
      agentId: second.id,
      targetConversationId: workspace.channelId,
      runnerId: workspace.runnerId,
      status: "running",
      wakeDepth: 2,
    });
    const deepRun = (await allRuns())[0];
    await say(channel, `${mention} from an agent, three hops in`, asRunOf(deepRun?.id ?? ""));
    await say(channel, `${mention} and from a person`);
    connected = true;
    await ready([deepRun?.id ?? ""]);
    await orchestrator.reconcile();

    const mine = (await allRuns()).find((run) => run.agentId === workspace.agentId);
    expect(mine?.wakeDepth).toBe(0);
  });
});

describe("whether a Run can start", () => {
  it.each([0, 15, null])("passes the idle override %s only to new Runs on a daemon that reports a default", async (value) => {
    const patch = await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { idle_stop_minutes: value } });
    expect(patch.status).toBe(200);
    await ready();
    await say(channel, `${mention} first`);
    expect(starts()[0]).not.toHaveProperty("idle_stop_minutes");
    const id = starts()[0]!.run_id;
    await turnEnds(id);
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "runner:ready", runner_version: "new", active_run_ids: [id], default_idle_stop_minutes: 2.5,
    });
    const list = () => api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect((await list()).body.runners[0]).toMatchObject({ default_idle_stop_minutes: 2.5, idle_stop_minutes: value });
    expect(stops()).toHaveLength(0);
    await say(mention, "in another conversation");
    expect(starts()).toHaveLength(2);
    expect(starts()[1]?.idle_stop_minutes).toBe(value ?? undefined);
    orchestrator.runnerDisconnected(workspace.runnerId);
    expect((await list()).body.runners[0]).not.toHaveProperty("default_idle_stop_minutes");
  });

  it("waits for the agent's daemon to be connected and ready", async () => {
    await say(channel, `${mention} anyone home?`);
    expect(await allRuns()).toEqual([]);

    await ready();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
  });

  it("does not start on a daemon that is shutting down or gone", async () => {
    await ready();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:draining" });
    await say(channel, `${mention} one`);
    expect(await allRuns()).toEqual([]);

    await ready();
    orchestrator.runnerDisconnected(workspace.runnerId);
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);
  });

  it("waits out the wait after a failure there, to the millisecond", async () => {
    await ready();
    await say(channel, `${mention} one`);
    await turnEnds((await allRuns())[0]?.id ?? "", "error");
    await say(channel, `${mention} two`);
    advance(14_999);
    await orchestrator.reconcile();
    expect(await allRuns()).toHaveLength(1);

    advance(1);
    await orchestrator.reconcile();
    expect(await allRuns()).toHaveLength(2);
  });

  it("is started with the model and effort its agent is set to", async () => {
    await ready();
    await database.db.update(actors).set({ model: "a-model", effort: "high" }).where(eq(actors.id, workspace.agentId));

    await say(channel, `${mention} one`);

    expect(starts()).toMatchObject([{ model: "a-model", effort: "high" }]);
  });

  it("needs a free slot: one, plus the runner's task slots, per runtime at work on the machine", async () => {
    await ready();
    await database.db.update(runners).set({ config: { task_slots: 1 } }).where(eq(runners.id, workspace.runnerId));
    const second = await anotherAgent();
    const third = await anotherAgent();
    const onCodex = await anotherAgent("codex");

    await say(channel, `${mention} @${second.handle} @${third.handle} @${onCodex.handle} all of you`);
    const started = await allRuns();
    const claudeAgents = [workspace.agentId, second.id, third.id];
    const startedClaude = started.filter((run) => claudeAgents.includes(run.agentId));
    // Two slots for the three on Claude Code; Codex has its own.
    expect(started).toHaveLength(3);
    expect(startedClaude).toHaveLength(2);
    expect(started.map((run) => run.agentId)).toContain(onCodex.id);
    const waitingClaudeId = claudeAgents.find((id) => !startedClaude.some((run) => run.agentId === id));
    expect(waitingClaudeId).toBeDefined();

    // A Run between turns holds no slot.
    await turnEnds(startedClaude[0]?.id ?? "");
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.agentId)).toContain(waitingClaudeId);
  });

  it("serves the agent that has waited longest first when slots are short", async () => {
    await ready();
    await database.db.update(runners).set({ config: { task_slots: 0 } }).where(eq(runners.id, workspace.runnerId));
    const second = await anotherAgent();
    connected = false;
    orchestrator.runnerDisconnected(workspace.runnerId);
    await say(channel, `@${second.handle} you were asked first`);
    await say(channel, `${mention} and you second`);
    connected = true;
    await ready();
    await orchestrator.reconcile();

    expect((await allRuns()).map((run) => run.agentId)).toEqual([second.id]);
  });
});

const queued = async () => (await api.runs(workspace.owner)).body.queued ?? [];

describe("what waits for a Run, and why (T-11)", () => {
  it("names a machine that is not there, and no longer once it is", async () => {
    await say(channel, `${mention} anyone home?`);
    expect(await queued()).toMatchObject([
      {
        agent_handle: workspace.agent.handle,
        runner_name: expect.any(String),
        conversation: { target: channel },
        reason: "runner_offline",
        until: null,
        held_by: [],
      },
    ]);

    announced = [];
    await ready();
    await orchestrator.reconcile();
    expect(await queued()).toEqual([]);
    // Browsers hear that what waits changed.
    expect(announced).toContain("runs");
  });

  it("names an agent that has no machine to run on", async () => {
    await ready();
    await database.db.update(actors).set({ defaultRunnerId: null }).where(eq(actors.id, workspace.agentId));
    await say(channel, `${mention} one`);
    expect(await queued()).toMatchObject([{ reason: "no_runner", runner_name: null }]);
  });

  it("names a backoff, and until when", async () => {
    await ready();
    await say(channel, `${mention} one`);
    await turnEnds((await allRuns())[0]?.id ?? "", "error");
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "backoff", until: new Date(now.getTime() + 15_000).toISOString() }]);
  });

  it("names a full machine and the Runs holding its slots, until one is free", async () => {
    await ready();
    await database.db.update(runners).set({ config: { task_slots: 0 } }).where(eq(runners.id, workspace.runnerId));
    const second = await anotherAgent();
    await say(channel, `${mention} first`);
    const [holder] = await allRuns();
    advance(MINUTE);
    await say(channel, `@${second.handle} second`);

    expect(await queued()).toMatchObject([
      { agent_handle: second.handle, reason: "no_slot", held_by: [holder?.id], since: expect.any(String) },
    ]);

    await turnEnds(holder?.id ?? "");
    await orchestrator.reconcile();
    expect(await queued()).toEqual([]);
  });

  it("names the agent's own Run at work in another conversation", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [atWork] = await allRuns();
    await say(`@${workspace.agent.handle}`, "and here too");

    expect(await queued()).toMatchObject([{ reason: "busy", conversation: { kind: "dm" }, held_by: [atWork?.id] }]);
  });

  it("names a machine gone away under a Run at work, in its own conversation too", async () => {
    await ready();
    await say(channel, `${mention} first`);
    orchestrator.runnerDisconnected(workspace.runnerId);
    await say(channel, "and one more thing");

    expect(await queued()).toMatchObject([{ reason: "runner_offline", conversation: { target: channel } }]);
  });

  it("hides a conversation the caller cannot see, but not that the agent waits", async () => {
    const stranger = await database.db.transaction((tx) => createActor(tx, "human"));
    await say(channel, `${mention} anyone home?`);
    await say(`@${workspace.agent.handle}`, "between us");

    const seen = (await api.runs(stranger)).body.queued ?? [];
    expect(seen.map((waiting) => waiting.conversation?.target ?? null).toSorted()).toEqual([channel, null].toSorted());
  });
});

describe("a Run that is live when more arrives", () => {
  beforeEach(() => ready());

  it("between turns, in its own conversation: the same Run gets a new turn", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    // Only a Run's first delivery says what else is unread.
    expect(deliveries()[0]?.text).toContain(`${channel} has 1 unread message, the above included.`);
    await turnEnds(run?.id ?? "");
    sent = [];
    advance(MINUTE);

    await say(channel, `${mention} second`);

    expect(starts()).toEqual([]);
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]?.text).not.toContain("unread");
    expect(deliveries()[0]).toMatchObject({ run_id: run?.id, mode: "inline" });
    expect(deliveries()[0]?.text).toContain("second");
    expect(deliveries()[0]?.text).not.toContain("first");
    expect(await allRuns()).toMatchObject([
      { id: run?.id, status: "running", leaseExpiresAt: new Date(now.getTime() + 10 * MINUTE) },
    ]);
  });

  it("between turns, needed in another conversation: it is ended and a new Run starts there", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "");
    sent = [];
    advance(MINUTE);

    await say(mention, "now in private");

    const all = await allRuns();
    expect(all.map((run) => run.status)).toEqual(["stopped", "starting"]);
    expect(all[0]?.endedAt).toEqual(now);
    expect(all[1]?.targetConversationId).not.toBe(workspace.channelId);
    expect(sent.map((frame) => [frame.type, "run_id" in frame ? frame.run_id : ""])).toEqual([
      ["run:stop", first?.id],
      ["run:start", all[1]?.id],
      ["run:deliver", all[1]?.id],
    ]);
    expect(stops()[0]?.reason).toBe("requested");
  });

  it("at work, and a person speaks in its conversation: the turn in flight is given it, once", async () => {
    await say(channel, `${mention} start on the branch`);
    const [run] = await allRuns();
    sent = [];

    await say(channel, `${mention} stop, wrong branch`);
    await orchestrator.reconcile();
    await orchestrator.reconcile();

    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]?.text).toContain("stop, wrong branch");
    expect(deliveries()[0]?.text).not.toContain("start on the branch");
    expect((await allRuns())[0]).toMatchObject({
      id: run?.id,
      status: "starting",
      pendingDeliveries: { [workspace.channelId]: { delivered: 2 } },
    });
  });

  it("at work, and an agent speaks in its conversation: that waits for the turn to end", async () => {
    const second = await anotherAgent();
    const secondRun = await database.db.transaction(async (tx) => {
      const [conversation] = await tx.insert(conversations).values({ kind: "private", name: "elsewhere" }).returning();
      await joinConversation(tx, conversation?.id ?? "", second.id);
      const [run] = await tx
        .insert(runs)
        .values({ agentId: second.id, targetConversationId: conversation?.id ?? "", runnerId: workspace.runnerId, status: "running" })
        .returning();
      return run;
    });
    await say(channel, `${mention} start`);
    const mine = (await allRuns()).find((run) => run.agentId === workspace.agentId);
    sent = [];

    await say(channel, `${mention} a thought from a colleague`, asRunOf(secondRun?.id ?? ""));
    expect(deliveries().filter((frame) => frame.run_id === mine?.id)).toEqual([]);

    await turnEnds(mine?.id ?? "");
    await orchestrator.reconcile();
    expect(deliveries().filter((frame) => frame.run_id === mine?.id)).toHaveLength(1);
    expect(deliveries().at(-1)?.text).toContain("a thought from a colleague");
  });

  it("at work, and needed in another conversation: that waits for its own Run", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    sent = [];

    await say(mention, "in private, meanwhile");
    expect(sent.filter((frame) => frame.type !== "run:deliver" || frame.mode === "inline")).toEqual([]);
    expect(await allRuns()).toHaveLength(1);

    advance(MINUTE);
    await turnEnds(first?.id ?? "");
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["stopped", "starting"]);
  });
});

describe("a turn that ends well", () => {
  beforeEach(() => ready());

  it("leaves the Run waiting, records what the agent was given, and renews the lease", async () => {
    await say(channel, "chatter the agent is not shown");
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    advance(MINUTE);

    await turnEnds(run?.id ?? "", "ok", {
      session: "session-1",
      usage: { input_new: 120, cache_read: 3_000, cache_write: 400, output: 50 },
    });

    expect((await allRuns())[0]).toMatchObject({
      status: "idle",
      runtimeSessionId: "session-1",
      inputNewTokens: 120,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 400,
      outputTokens: 50,
      lastEventAt: now,
      leaseExpiresAt: new Date(now.getTime() + 10 * MINUTE),
      endedAt: null,
    });
    expect((await allRuns())[0]?.pendingDeliveries).toEqual({});
    // Given, not read: it was shown one message out of two.
    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([
      { targetId: workspace.channelId, lastDeliveredSeq: 2, lastReadSeq: 0 },
    ]);
    sent = [];
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
  });

  it("numbers its deliveries, each later one of a Run with a larger number, and a notice with none", async () => {
    await say(channel, `${mention} first`);
    await say(channel, `${mention} second`);
    const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    await watch(true, workspace.agent, thread);
    await say(thread, "said in passing");

    const numbers = deliveries().map((frame) => [frame.mode, frame.delivery_seq]);
    expect(numbers).toEqual([
      ["inline", expect.any(Number)],
      ["inline", expect.any(Number)],
      ["notice", undefined],
    ]);
    expect(numbers[1]?.[1]).toBeGreaterThan(numbers[0]?.[1] as number);
  });

  describe("when a delivery crossed its end: the daemon had not been given it when the turn ended", () => {
    let runId: string;
    let direct: string;
    let first: RunDeliverFrame;
    let second: RunDeliverFrame;
    beforeEach(async () => {
      await say(mention, "the alpha request");
      const [run] = await allRuns();
      runId = run?.id ?? "";
      direct = run?.targetConversationId ?? "";
      // A person speaks again while the turn is ending. The server takes the turn to be in flight and sends it there.
      await say(mention, "one more thing");
      [first, second] = deliveries() as [RunDeliverFrame, RunDeliverFrame];
      advance(MINUTE);

      await turnEnds(runId, "ok", { deliveredThrough: first.delivery_seq as number });
    });

    it("counts as given only what the turn was given, and leaves the Run at work on the rest", async () => {
      expect(await allRuns()).toMatchObject([
        {
          id: runId,
          status: "running",
          pendingDeliveries: { [direct]: { delivered: 2 } },
          lastEventAt: now,
          leaseExpiresAt: new Date(now.getTime() + 10 * MINUTE),
        },
      ]);
      expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 1, lastReadSeq: 1 }]);

      // Nothing is sent a second time, and a need elsewhere does not end a Run that is in a turn.
      sent = [];
      await say(channel, `${mention} and in the channel`);
      expect(sent.filter((frame) => frame.type !== "run:deliver" || frame.mode !== "notice")).toEqual([]);
    });

    it("is settled by the end of the turn that the delivery began", async () => {
      await turnEnds(runId, "ok", { deliveredThrough: second.delivery_seq as number });

      expect(await allRuns()).toMatchObject([{ id: runId, status: "idle", pendingDeliveries: {} }]);
      expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 2, lastReadSeq: 2 }]);
    });

    it("has only that delivery's messages tried again when its turn fails", async () => {
      await turnEnds(runId, "error", { deliveredThrough: second.delivery_seq as number });
      advance(15_001);
      sent = [];
      await orchestrator.reconcile();

      expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.text).toContain("one more thing");
      expect(deliveries()[0]?.text).not.toContain("the alpha request");
    });

    // T-1180: the daemon leaves a delivery the runtime held for a later turn out of `delivered_through`.
    it("has only that delivery's messages tried again when a turn the runtime began itself ends with its process", async () => {
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: runId, turn_seq: 2 });
      expect((await allRuns()).map((run) => run.status)).toEqual(["running"]);
      await turnEnds(runId, "error", { errorClass: "runtime_exited", reason: "The runtime's process ended before the turn did." });
      advance(15_001);
      sent = [];
      await orchestrator.reconcile();

      expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.text).toContain("one more thing");
      expect(deliveries()[0]?.text).not.toContain("the alpha request");
    });

    it("has that delivery's messages tried again when the process ends before any turn took it, with no turn reported begun", async () => {
      await turnEnds(runId, "error", { errorClass: "runtime_exited", deliveredThrough: first.delivery_seq as number });
      advance(15_001);
      sent = [];
      await orchestrator.reconcile();

      expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.text).toContain("one more thing");
      expect(deliveries()[0]?.text).not.toContain("the alpha request");
    });
  });

  it("changes nothing when it is reported a second time, as a daemon does that cannot know whether its report arrived", async () => {
    await say(mention, "first");
    const [run] = await allRuns();
    const through = deliveries()[0]?.delivery_seq as number;
    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: through, usage: { input_new: 5, cache_read: 0, cache_write: 0, output: 1 } });
    const settled = { runs: await allRuns(), read: await readStatesOf(database.db, workspace.agentId) };
    sent = [];

    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: through, usage: { input_new: 5, cache_read: 0, cache_write: 0, output: 1 } });

    expect({ runs: await allRuns(), read: await readStatesOf(database.db, workspace.agentId) }).toEqual(settled);
    expect(sent).toEqual([]);

    // Nor when the Run has been given more since: that delivery is still its turn's to settle.
    await say(mention, "second");
    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: through });
    expect(await allRuns()).toMatchObject([{ status: "running", pendingDeliveries: { [run?.targetConversationId ?? ""]: { delivered: 2 } } }]);
    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 1, lastReadSeq: 1 }]);
  });

  it("is followed by the Run at work again, holding its place among the runtime's slots, when the daemon says another turn began", async () => {
    await say(mention, "first");
    const [run] = await allRuns();
    const through = deliveries()[0]?.delivery_seq as number;
    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: through });
    expect(await allRuns()).toMatchObject([{ status: "idle", pendingDeliveries: {} }]);

    // A notice carries no number: only the daemon knows that it began a turn.
    advance(MINUTE);
    const stranger = await database.db.transaction(seedWorkspace);
    await orchestrator.handleFrame(stranger.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect(await allRuns()).toMatchObject([{ status: "idle" }]);
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect(await allRuns()).toMatchObject([{ status: "running", lastEventAt: now, leaseExpiresAt: new Date(now.getTime() + 10 * MINUTE) }]);

    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: through });
    expect(await allRuns()).toMatchObject([{ status: "idle", pendingDeliveries: {} }]);
  });

  it("counts everything sent as given when the daemon does not say how far the turn got, or says further", async () => {
    await say(mention, "first");
    await say(mention, "second");
    const [quiet] = await allRuns();
    await turnEnds(quiet?.id ?? "");
    expect(await allRuns()).toMatchObject([{ status: "idle", pendingDeliveries: {} }]);

    await say(mention, "third");
    await turnEnds(quiet?.id ?? "", "ok", { deliveredThrough: 1_000 });
    expect(await allRuns()).toMatchObject([{ status: "idle", pendingDeliveries: {} }]);
    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 3, lastReadSeq: 3 }]);
  });

  it("counts a direct conversation shown in full as read", async () => {
    await say(mention, "one");
    await say(mention, "two");
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "");

    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 2, lastReadSeq: 2 }]);
    expect((await api.inbox(workspace.agent, "?all=true")).body.entries).toEqual([]);
  });

  it("is priced by the runtime and the price list a Run started with, whatever the agent is set to later", async () => {
    await setAgentRuntime(database.db, workspace.agentId, "claude", "opus");
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await setAgentRuntime(database.db, workspace.agentId, "codex", "gpt-6.2-astra");

    expect(run).toMatchObject({ runtime: "claude", priceVersion: CURRENT_PRICE_VERSION, model: null });
    // The model is what the runtime names, never the agent's setting.
    await turnEnds(run?.id ?? "", "ok", { usage: { ...NO_USAGE, input: 0 }, model: "claude-opus-5-5" });
    expect((await allRuns())[0]).toMatchObject({ runtime: "claude", model: "claude-opus-5-5" });
  });

  it("keeps usage totals from going down when reports arrive out of order", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { usage: { input_new: 100, cache_read: 200, cache_write: 30, output: 40 } });
    await turnEnds(run?.id ?? "", "ok", { usage: { input_new: 90, cache_read: 500, cache_write: 20, output: 10 } });

    expect((await allRuns())[0]).toMatchObject({
      inputNewTokens: 100,
      cacheReadTokens: 500,
      cacheWriteTokens: 30,
      outputTokens: 40,
    });
  });

  it("is ignored from a daemon the Run does not belong to", async () => {
    const stranger = await database.db.transaction(seedWorkspace);
    await say(channel, `${mention} first`);
    const [run] = await allRuns();

    await orchestrator.handleFrame(stranger.runnerId, { type: "run:turn_end", run_id: run?.id ?? "", outcome: "ok", usage: NO_USAGE });
    await orchestrator.handleFrame(stranger.runnerId, { type: "run:event", run_id: run?.id ?? "" });
    await orchestrator.handleFrame(stranger.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "requested" });

    expect((await allRuns())[0]).toMatchObject({ status: "starting", pendingDeliveries: { [workspace.channelId]: { delivered: 1 } } });
  });
});

describe("a turn that fails", () => {
  beforeEach(() => ready());

  it("ends its Run, tells the conversation, and has the same messages tried again after a wait", async () => {
    await say(channel, `${mention} first`);
    const [failing] = await allRuns();
    sent = [];

    await turnEnds(failing?.id ?? "", "error", {
      errorClass: "auth",
      reason: "Not signed in.\nRun `claude login` first.",
      session: "session-1",
      usage: { input_new: 10, cache_read: 0, cache_write: 0, output: 0 },
    });

    expect((await allRuns())[0]).toMatchObject({
      status: "failed",
      endedAt: now,
      runtimeSessionId: "session-1",
      inputNewTokens: 10,
      retryThrough: 1,
      retryAt: new Date(now.getTime() + 15_000),
    });
    expect((await allRuns())[0]?.pendingDeliveries).toEqual({});
    expect(sent).toEqual([{ type: "run:stop", run_id: failing?.id, reason: "ended" }]);
    expect((await messagesOf(database.db, workspace.channelId)).at(-1)).toMatchObject({
      sender: workspace.agent.handle,
      kind: "event",
      content: "Run failed (auth: Not signed in.). Pier will try again in 15 s.",
    });
    expect((await readStatesOf(database.db, workspace.agentId))[0]?.lastDeliveredSeq ?? 0).toBe(0);

    advance(15_001);
    await orchestrator.reconcile();
    const retry = (await allRuns())[1];
    expect(starts()).toEqual([
      { type: "run:start", run_id: retry?.id, agent_handle: workspace.agent.handle, runtime: "claude", resume: "session-1" },
    ]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("doubles the wait with each failure in a row, up to the limit, and a turn that ends well resets it", async () => {
    build({ backoffMaxMs: 20_000 });
    await ready();
    await say(channel, `${mention} first`);
    const waitAfterFailure = async (): Promise<number> => {
      await turnEnds((await allRuns()).at(-1)?.id ?? "", "error");
      const waitMs = ((await allRuns()).at(-1)?.retryAt?.getTime() ?? 0) - now.getTime();
      advance(60_000);
      await orchestrator.reconcile();
      return waitMs;
    };
    expect([await waitAfterFailure(), await waitAfterFailure()]).toEqual([15_000, 20_000]);
    // Told once, not at every failure.
    expect((await messagesOf(database.db, workspace.channelId)).filter((message) => message.kind === "event")).toHaveLength(1);

    await turnEnds((await allRuns()).at(-1)?.id ?? "", "ok");
    await say(channel, `${mention} second`);
    expect(await waitAfterFailure()).toBe(15_000);
  });

  it("is given up on after the set number of failures: the messages stop waking the agent, and a new one starts over", async () => {
    await say(channel, `${mention} this always fails`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await turnEnds((await allRuns()).at(-1)?.id ?? "", "error", { reason: "context too large" });
      advance(10 * MINUTE);
      await orchestrator.reconcile();
    }

    expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "failed", "failed"]);
    const all = await messagesOf(database.db, workspace.channelId);
    expect(all.at(-1)?.content).toBe(
      `Run failed 3 times in a row, so Pier stopped. Mention ${mention} here to try again. @${workspace.owner.handle}: fix the cause first, if it still stands (context too large). The messages up to [1] here are not retried.`,
    );
    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 1, lastReadSeq: 0 }]);

    await say(channel, `${mention} try this instead`);
    expect((await allRuns()).at(-1)).toMatchObject({ status: "starting" });
    expect(deliveries().at(-1)?.text).toContain("try this instead");
    expect(deliveries().at(-1)?.text).not.toContain("this always fails");
  });

  it("counts an aborted turn as a failure too", async () => {
    await say(channel, `${mention} first`);
    await turnEnds((await allRuns())[0]?.id ?? "", "aborted");

    expect((await allRuns())[0]).toMatchObject({ status: "failed", retryAt: new Date(now.getTime() + 15_000) });
  });
});

const HOUR = 60 * MINUTE;
const limitReached = (
  runId: string,
  extra: { errorClass?: string; resetsAt?: Date | string; limitType?: string; reason?: string; runnerId?: string } = {},
) =>
  orchestrator.handleFrame(extra.runnerId ?? workspace.runnerId, {
    type: "run:turn_end",
    run_id: runId,
    outcome: "error",
    usage: NO_USAGE,
    error_class: extra.errorClass ?? "quota",
    reason: extra.reason ?? "You've hit your limit",
    ...(extra.resetsAt === undefined
      ? {}
      : { resets_at: typeof extra.resetsAt === "string" ? extra.resetsAt : extra.resetsAt.toISOString() }),
    ...(extra.limitType === undefined ? {} : { limit_type: extra.limitType }),
  });
const limits = () => database.db.select().from(credentialLimits);
const runOf = async (agentId: string) => (await allRuns()).filter((run) => run.agentId === agentId).at(-1);
/** How many Runs failed in a way that counts where they were: each says when its turn may be done again. */
const countedFailures = async () => (await allRuns()).filter((run) => run.retryAt !== null).length;
const runIdOf = async (agentId: string) => (await runOf(agentId))?.id ?? "";
const startedFor = () => starts().map((frame) => frame.agent_handle);
const deliveredTo = (runId: string) => deliveries().filter((frame) => frame.run_id === runId);
const events = async () => (await messagesOf(database.db, workspace.channelId)).filter((message) => message.kind === "event");
const delivered = async () => (await readStatesOf(database.db, workspace.agentId))[0]?.lastDeliveredSeq ?? 0;
const machine = () => `laptop-${workspace.owner.handle}`;

/** An agent on a second machine of the owner's, whose daemon is connected; in the channel. */
async function agentOnAnotherMachine(runtime = "claude"): Promise<{ agent: TestActor; runnerId: string }> {
  const placed = await database.db.transaction(async (tx) => {
    const [runner] = await tx
      .insert(runners)
      .values({ name: "desktop", kind: "local_daemon", tokenHash: `hash-${Math.random()}`, ownerActorId: workspace.ownerId })
      .returning({ id: runners.id });
    if (runner === undefined) throw new Error("no runner");
    const agent = await createActor(tx, "agent", { defaultRunnerId: runner.id, runtime });
    await joinConversation(tx, workspace.channelId, agent.id);
    return { agent, runnerId: runner.id };
  });
  await orchestrator.handleFrame(placed.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
  return placed;
}

describe("a turn that reaches a limit of its account's (T-25)", () => {
  beforeEach(() => ready());

  it("is no failure: nothing counts against the agent or is given up, the conversation is told the reset, and the turn is done again then", async () => {
    await say(channel, `${mention} first`);
    const limited = await runIdOf(workspace.agentId);
    sent = [];
    announced = [];

    await limitReached(limited, {
      resetsAt: new Date(now.getTime() + 2 * HOUR),
      limitType: "five_hour",
      reason: "You've hit your limit · resets 2pm\n(more)",
    });

    expect((await allRuns())[0]).toMatchObject({ status: "failed", retryThrough: 1, retryAt: null });
    expect(sent).toEqual([{ type: "run:stop", run_id: limited, reason: "ended" }]);
    expect(announced).toEqual(["runs", workspace.channelId]);
    expect(await delivered()).toBe(0);
    expect((await events()).map((message) => message.content)).toEqual([
      `Reached the usage limit of claude on ${machine()} (five_hour): You've hit your limit · resets 2pm. claude reports that it resets at 2026-12-05 14:00 UTC. Until then the claude agents on ${machine()} start no turn; after that this turn is done again once a slot is free. Nothing is lost.`,
    ]);
    expect(await limits()).toMatchObject([
      {
        credentialKey: `${workspace.runnerId}/claude`,
        runnerId: workspace.runnerId,
        runtime: "claude",
        failure: "quota",
        limitType: "five_hour",
        resetReported: true,
        limitedUntil: new Date(now.getTime() + 2 * HOUR),
        strikes: 1,
        since: now,
      },
    ]);

    advance(2 * HOUR - 1);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);

    advance(1);
    await orchestrator.reconcile();
    expect(startedFor()).toEqual([workspace.agent.handle]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("is never given up on: without a reset the account waits 1, 2, 4 … minutes, an hour at most, and the conversation is told once", async () => {
    await say(channel, `${mention} first`);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await limitReached(await runIdOf(workspace.agentId));
      const [row] = await limits();
      const waitMs = (row?.limitedUntil.getTime() ?? 0) - now.getTime();
      waits.push(waitMs / MINUTE);
      advance(waitMs);
      await orchestrator.reconcile();
    }

    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect((await allRuns()).map((run) => run.status)).toEqual([...Array.from({ length: 8 }, () => "failed"), "starting"]);
    expect(await countedFailures()).toBe(0);
    expect(await delivered()).toBe(0);
    expect((await events()).map((message) => message.content)).toEqual([
      `Reached the usage limit of claude on ${machine()}: You've hit your limit. claude did not say when it resets; Pier tries again after 2026-12-05 12:01 UTC. Until then the claude agents on ${machine()} start no turn; after that this turn is done again once a slot is free. Nothing is lost.`,
    ]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("waits Pier's own time when the reset it is told has passed or cannot be read, and words a rate limit as one for now", async () => {
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { errorClass: "rate_limited", resetsAt: ago(5), reason: "Rate limited." });
    expect(await limits()).toMatchObject([{ failure: "rate_limited", resetReported: false, limitedUntil: new Date(now.getTime() + MINUTE) }]);
    expect((await events()).at(-1)?.content).toBe(
      `claude on ${machine()} is rate limited for now (Rate limited.). Pier tries again after 2026-12-05 12:01 UTC. Until then the claude agents on ${machine()} start no turn; after that this turn is done again once a slot is free. Nothing is lost.`,
    );

    advance(MINUTE);
    await orchestrator.reconcile();
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: "tomorrow at two" });
    expect(await limits()).toMatchObject([{ failure: "quota", resetReported: false, strikes: 2, limitedUntil: new Date(now.getTime() + 2 * MINUTE) }]);
    // Reached again as the turn was done again, and still no time to wait for: told once.
    expect(await events()).toHaveLength(1);

    // Reached again, and now the runtime says when it resets: that is worth saying.
    advance(2 * MINUTE);
    await orchestrator.reconcile();
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(now.getTime() + 3 * HOUR) });
    expect(await events()).toHaveLength(2);
    expect((await events()).at(-1)?.content).toContain("claude reports that it resets at 2026-12-05 15:03 UTC.");
  });

  it("holds every agent on the account: no Run starts, a waiting Run starts no turn, a Run at work gets neither messages nor notices; other runtimes and machines go on", async () => {
    build({ defaultTaskSlots: 5 });
    await ready();
    const waiting = await anotherAgent();
    const atWork = await anotherAgent();
    const codex = await anotherAgent("codex");
    const elsewhere = await agentOnAnotherMachine();
    const elsewhereRoom = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, atWork.id]),
    );

    await say(channel, `@${waiting.handle} hello`);
    const waitingRun = await runIdOf(waiting.id);
    await turnEnds(waitingRun, "ok");
    await say(channel, `@${atWork.handle} work on this`);
    const atWorkRun = await runIdOf(atWork.id);
    await say(channel, `${mention} first`);
    // Sooner than the leases of the Runs alive run out, as no daemon renews them here.
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(now.getTime() + 5 * MINUTE) });
    sent = [];

    const fresh = await anotherAgent();
    await say(channel, `@${waiting.handle} @${atWork.handle} @${fresh.handle} @${codex.handle} @${elsewhere.agent.handle} anyone?`);
    await say(elsewhereRoom.id, `@${atWork.handle} and over here`);

    expect(startedFor().toSorted()).toEqual([codex.handle, elsewhere.agent.handle].toSorted());
    expect(deliveredTo(waitingRun)).toEqual([]);
    expect(deliveredTo(atWorkRun)).toEqual([]);
    expect((await runOf(fresh.id))?.id).toBeUndefined();

    // The Run at work ends its turn as it would; it begins no other.
    await turnEnds(atWorkRun, "ok");
    expect(deliveredTo(atWorkRun)).toEqual([]);

    advance(5 * MINUTE);
    sent = [];
    await orchestrator.reconcile();
    expect(startedFor().toSorted()).toEqual([workspace.agent.handle, fresh.handle].toSorted());
    expect(deliveredTo(waitingRun).at(-1)?.text).toContain("anyone?");
    expect(deliveredTo(atWorkRun).at(-1)?.text).toContain("anyone?");
  });

  it("ends for every agent on the account when a turn there that was given messages ends well, but not on a repeated report of one", async () => {
    const working = await anotherAgent();
    const next = await anotherAgent();
    await say(channel, `@${working.handle} a long job`);
    const workingRun = await runIdOf(working.id);
    // A second delivery reaches it during the turn; the turn ends having been given only the first.
    await say(channel, `@${working.handle} and this too`);
    const [first] = deliveredTo(workingRun);
    expect(deliveredTo(workingRun)).toHaveLength(2);
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(now.getTime() + 3 * HOUR) });
    await say(channel, `@${next.handle} you are next`);
    expect(await runOf(next.id)).toBeUndefined();

    // It read the channel during its turn, which moves what it has read and not what it was given.
    expect((await api.read(asRunOf(workingRun), channel)).status).toBe(200);
    await turnEnds(workingRun, "ok", { deliveredThrough: first?.delivery_seq ?? 0 });
    expect(await limits()).toEqual([]);
    sent = [];
    await orchestrator.reconcile();
    expect(startedFor().toSorted()).toEqual([workspace.agent.handle, next.handle].toSorted());

    await limitReached(await runIdOf(next.id));
    expect(await limits()).toMatchObject([{ strikes: 1 }]);
    // The daemon repeats its report of that turn's end, as it does when it cannot know that the first arrived.
    await turnEnds(workingRun, "ok", { deliveredThrough: first?.delivery_seq ?? 0 });
    expect(await limits()).toMatchObject([{ strikes: 1 }]);
  });

  it("is not made longer by other turns that reach it while the account waits, except by a reset the runtime reports", async () => {
    const second = await anotherAgent();
    const third = await anotherAgent();
    await say(channel, `${mention} @${second.handle} @${third.handle} all of you`);
    const since = now;

    await limitReached(await runIdOf(workspace.agentId));
    advance(30_000);
    await limitReached(await runIdOf(second.id));
    expect(await limits()).toMatchObject([{ strikes: 1, resetReported: false, limitedUntil: new Date(since.getTime() + MINUTE) }]);

    await limitReached(await runIdOf(third.id), { resetsAt: new Date(since.getTime() + 3 * HOUR), limitType: "seven_day" });
    expect(await limits()).toMatchObject([
      { strikes: 1, resetReported: true, limitType: "seven_day", limitedUntil: new Date(since.getTime() + 3 * HOUR) },
    ]);
    // The first Run's report again, now with an earlier reset: that Run has ended, and nothing changes.
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(since.getTime() + HOUR) });
    expect(await limits()).toMatchObject([{ limitedUntil: new Date(since.getTime() + 3 * HOUR) }]);
    expect(await events()).toHaveLength(1);
  });

  it.each([["default"], [null]])(
    "finds the account of a Run made before accounts were told apart (credential_key %s) by its machine and runtime",
    async (stored) => {
      const neighbour = await anotherAgent();
      const elsewhere = await agentOnAnotherMachine();
      await say(channel, `${mention} first`);
      const old = await runIdOf(workspace.agentId);
      expect((await runOf(workspace.agentId))?.credentialKey).toBe(`${workspace.runnerId}/claude`);
      await database.db.update(runs).set({ credentialKey: stored }).where(eq(runs.id, old));

      await limitReached(old);
      sent = [];
      await say(channel, `@${neighbour.handle} @${elsewhere.agent.handle} hello`);

      expect(await limits()).toMatchObject([{ credentialKey: `${workspace.runnerId}/claude` }]);
      expect(startedFor()).toEqual([elsewhere.agent.handle]);
    },
  );

  it("is shown with the Runs, and with each agent on the account", async () => {
    // The API reads the clock itself: a reset still to come by it.
    const resetsAt = new Date(Date.now() + 2 * HOUR);
    const neighbour = await anotherAgent();
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { resetsAt, limitType: "five_hour", reason: "You've hit your limit" });

    const expected = {
      runner_id: workspace.runnerId,
      runner_name: machine(),
      runtime: "claude",
      failure: "quota",
      limit_type: "five_hour",
      reason: "You've hit your limit",
      reset_reported: true,
      until: resetsAt.toISOString(),
      since: now.toISOString(),
    };
    expect((await api.runs(workspace.owner)).body.limits).toEqual([expected]);
    expect((await api.runs(workspace.owner, "?local=true")).body.limits).toEqual([expected]);
    expect((await api.agent(workspace.owner, neighbour.handle)).body.agent.usage_limit).toEqual(expected);
    await setAgentRuntime(database.db, neighbour.id, "codex");
    expect((await api.agent(workspace.owner, neighbour.handle)).body.agent.usage_limit).toBeNull();
  });

  it("ends with a switch to another account (T-649), and a session still on the old one neither sets nor ends a wait after it", async () => {
    build({ defaultTaskSlots: 5 });
    await ready();
    const late = await anotherAgent();
    const finishing = await anotherAgent();
    await say(channel, `@${late.handle} @${finishing.handle} hello`);
    await say(channel, `${mention} first`);
    const [lateRun, finishingRun, onOld] = [await runIdOf(late.id), await runIdOf(finishing.id), await runIdOf(workspace.agentId)];
    const oldTurnEnds = (runId: string, outcome: "ok" | "error", extra: { error_class?: string; resets_at?: string } = {}) =>
      orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_end", run_id: runId, outcome, usage: NO_USAGE, account_switched: true, ...extra });

    // A, the account in use, reaches its limit; the owner switches the machine to B.
    await limitReached(onOld, { resetsAt: new Date(now.getTime() + 2 * HOUR) });
    expect(await limits()).toHaveLength(1);
    await orchestrator.accountSwitched(workspace.runnerId, "claude");
    expect(await limits()).toEqual([]);

    // A session opened on A reports A's limit after the switch: no wait, and nothing against its agent.
    await oldTurnEnds(lateRun, "error", { error_class: "quota", resets_at: new Date(now.getTime() + 5 * HOUR).toISOString() });
    expect(await limits()).toEqual([]);
    expect(await countedFailures()).toBe(0);

    // The turns are done again, on B, which reaches its own limit.
    sent = [];
    await orchestrator.reconcile();
    const onNew = starts().at(-1)?.run_id;
    expect(onNew).toBeDefined();
    await limitReached(onNew ?? "", { resetsAt: new Date(now.getTime() + 3 * HOUR) });

    // A session still on A finishes a turn that settled its messages: B's wait stays.
    await oldTurnEnds(finishingRun, "ok");
    expect((await runOf(finishing.id))?.status).toBe("idle");
    expect(await limits()).toMatchObject([{ credentialKey: `${workspace.runnerId}/claude`, strikes: 1, limitedUntil: new Date(now.getTime() + 3 * HOUR) }]);
  });

  it("is not ended by a switch on another machine or of another runtime", async () => {
    const elsewhere = await agentOnAnotherMachine();
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId));

    await orchestrator.accountSwitched(elsewhere.runnerId, "claude");
    await orchestrator.accountSwitched(workspace.runnerId, "codex");
    expect(await limits()).toHaveLength(1);
  });
});

describe("a limit or a used-up balance on Kimi Code and DeepSeek Harness (T-217)", () => {
  beforeEach(() => ready());

  it.each([
    ["kimi", "rate_limited"],
    ["dsh", "quota"],
    ["dsh", "rate_limited"],
  ])("%s: a %s turn holds the account's agents back as a usage limit, not as the agent's failure", async (runtime, errorClass) => {
    await setAgentRuntime(database.db, workspace.agentId, runtime);
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { errorClass, reason: "Limit reached." });
    await say(channel, `${mention} again`);

    expect(await limits()).toMatchObject([{ credentialKey: `${workspace.runnerId}/${runtime}`, runtime, failure: errorClass }]);
    expect(await queued()).toMatchObject([{ reason: "usage_limit", runtime }]);
    expect(await countedFailures()).toBe(0);
  });

  it.each(["kimi", "dsh"])("%s: a balance used up is a failure of the agent's, which backs off", async (runtime) => {
    await setAgentRuntime(database.db, workspace.agentId, runtime);
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { errorClass: "billing", reason: "Insufficient Balance" });
    await say(channel, `${mention} again`);

    expect(await limits()).toEqual([]);
    expect(await countedFailures()).toBe(1);
    expect(await queued()).toMatchObject([{ reason: "backoff" }]);
  });
});

describe("a Run that its daemon reports on", () => {
  beforeEach(() => ready());

  it("has its lease renewed by a sign of life, and is at work from the first one", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    advance(3 * MINUTE);

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });

    expect((await allRuns())[0]).toMatchObject({
      status: "running",
      lastEventAt: now,
      leaseExpiresAt: new Date(now.getTime() + 10 * MINUTE),
    });
  });

  it("is at work again when its daemon gives it a turn of its own, and rests when that turn ends", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "");
    expect((await allRuns())[0]?.status).toBe("idle");
    advance(3 * MINUTE);
    announced = [];
    sent = [];

    // From another machine, it is nobody's turn.
    const stranger = await database.db.transaction(seedWorkspace);
    await orchestrator.handleFrame(stranger.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect((await allRuns())[0]?.status).toBe("idle");

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect((await allRuns())[0]).toMatchObject({ status: "running", lastEventAt: now, leaseExpiresAt: new Date(now.getTime() + 10 * MINUTE) });
    // Said twice, or of a Run already at work: nothing changes and nobody is told again.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect(announced).toEqual(["runs"]);

    // What an agent says in the Run's conversation meanwhile waits for the turn to end, as in any turn.
    await turnEnds(run?.id ?? "");
    expect((await allRuns())[0]).toMatchObject({ status: "idle", pendingDeliveries: {} });
    expect(announced).toEqual(["runs", "runs"]);
    expect(sent).toEqual([]);
  });

  it("is at work once its first turn begins, and pages are told", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    expect(run?.status).toBe("starting");
    announced = [];

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });

    expect((await allRuns())[0]?.status).toBe("running");
    expect(announced).toEqual(["runs"]);
  });

  it("is not brought back by a turn of its own once it has ended", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "error");
    // The pass that follows shows the message waiting out the agent's backoff (T-11).
    await orchestrator.reconcile();
    announced = [];

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });

    expect((await allRuns())[0]?.status).toBe("failed");
    expect(announced).toEqual([]);
  });

  it("is told to stop when it reports after it has ended", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "error");
    sent = [];

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });

    expect(sent).toEqual([{ type: "run:stop", run_id: run?.id, reason: "ended" }]);
    expect((await allRuns())[0]?.status).toBe("failed");
  });

  it("is ended as failed once its lease runs out, and the agent is woken again after its wait", async () => {
    await say(channel, `${mention} first`);
    const [stuck] = await allRuns();
    sent = [];

    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect((await allRuns())[0]?.status).toBe("starting");

    advance(1);
    await orchestrator.reconcile();
    expect((await allRuns())[0]).toMatchObject({ status: "failed", endedAt: now });
    expect(sent).toEqual([{ type: "run:stop", run_id: stuck?.id, reason: "ended" }]);
    expect(await countedFailures()).toBe(1);

    advance(15_001);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
  });

  it("is ended when its lease runs out between turns too, with nothing held against the agent", async () => {
    await say(channel, `${mention} first`);
    await turnEnds((await allRuns())[0]?.id ?? "");

    advance(10 * MINUTE + 1);
    await orchestrator.reconcile();

    expect((await allRuns())[0]).toMatchObject({ status: "failed", endedAt: now });
    expect(await countedFailures()).toBe(0);
    expect((await messagesOf(database.db, workspace.channelId)).map((message) => message.kind)).toEqual(["chat"]);
  });

  it.each([
    ["requested", "stopped", 0],
    ["idle", "stopped", 0],
    ["fenced", "fenced", 0],
    ["failed", "failed", 1],
    ["unknown", "failed", 0],
  ] as const)("ends as the daemon says it stopped: %s", async (reason, status, failures) => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();

    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:stopped",
      run_id: run?.id ?? "",
      reason,
      usage: { input_new: 7, cache_read: 0, cache_write: 0, output: 3 },
    });

    expect((await allRuns())[0]).toMatchObject({ status, endedAt: now, inputNewTokens: 7, outputTokens: 3 });
    expect((await allRuns())[0]?.pendingDeliveries).toEqual({});
    expect(await countedFailures()).toBe(failures);
  });

  it("stays as it ended, whatever its daemon reports afterwards", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "error");
    const endedAt = now;
    advance(MINUTE);

    await turnEnds(run?.id ?? "", "ok", { usage: { input_new: 5, cache_read: 0, cache_write: 0, output: 0 } });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "fenced" });

    // What it used is real and is kept; nothing else about it changes.
    expect((await allRuns())[0]).toMatchObject({ status: "failed", endedAt, inputNewTokens: 5 });
    expect(await countedFailures()).toBe(1);
    expect((await readStatesOf(database.db, workspace.agentId))[0]?.lastDeliveredSeq ?? 0).toBe(0);
  });

  it("is lost when its daemon comes back without it: ended, not held against the agent, and started again", async () => {
    await say(channel, `${mention} first`);
    await say(channel, "unrelated");
    const [lost] = await allRuns();
    sent = [];
    advance(MINUTE);

    await ready([]);
    await orchestrator.reconcile();

    const all = await allRuns();
    expect(all.map((run) => run.status)).toEqual(["failed", "starting"]);
    expect(await countedFailures()).toBe(0);
    expect(sent[0]).toEqual({ type: "run:stop", run_id: lost?.id, reason: "ended" });
    expect(sent[1]).toEqual({ type: "runner:welcome", live_run_ids: [] });
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("is kept when its daemon comes back with it, and is named in the welcome", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    sent = [];

    await ready([run?.id ?? ""]);

    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [run?.id] }]);
    expect((await allRuns())[0]?.status).toBe("starting");
  });

  it("is kept when its daemon comes back having received everything it was sent", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    const through = deliveries()[0]?.delivery_seq as number;
    sent = [];

    await ready([run?.id ?? ""], { [run?.id ?? ""]: through });

    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [run?.id] }]);
    expect((await allRuns())[0]).toMatchObject({ status: "starting", pendingDeliveries: { [workspace.channelId]: { delivered: 1 } } });
  });

  it("is ended when a delivery to it was lost with the connection, and a new Run is given the messages", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    const through = deliveries()[0]?.delivery_seq as number;
    // The connection goes just as the next delivery is sent: recorded as given to a turn, and never received.
    connected = false;
    await say(channel, `${mention} second`);
    expect(await allRuns()).toMatchObject([{ status: "running", pendingDeliveries: { [workspace.channelId]: { delivered: 2 } } }]);
    orchestrator.runnerDisconnected(workspace.runnerId);
    connected = true;
    sent = [];
    advance(MINUTE);

    await ready([run?.id ?? ""], { [run?.id ?? ""]: through });
    await orchestrator.reconcile();

    const all = await allRuns();
    expect(all.map((each) => each.status)).toEqual(["failed", "starting"]);
    expect(await countedFailures()).toBe(0);
    expect(sent.slice(0, 2)).toEqual([
      { type: "run:stop", run_id: run?.id, reason: "ended" },
      { type: "runner:welcome", live_run_ids: [] },
    ]);
    expect(starts()).toMatchObject([{ run_id: all[1]?.id, resume: "session-1" }]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} second`);
    expect(deliveries().at(-1)?.text).not.toContain(`${mention} first`);
  });

  it("is ended when its daemon has it and received nothing of what it was sent", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    sent = [];

    await ready([run?.id ?? ""], {});

    expect((await allRuns())[0]?.status).toBe("failed");
    expect(sent).toEqual([
      { type: "run:stop", run_id: run?.id, reason: "ended" },
      { type: "runner:welcome", live_run_ids: [] },
    ]);
  });
});

describe("the session a Run continues", () => {
  beforeEach(() => ready());

  it("is the one its agent last had in that conversation, and no other conversation's", async () => {
    await say(channel, `${mention} in the channel`);
    await turnEnds((await allRuns())[0]?.id ?? "", "ok", { session: "channel-session" });
    advance(MINUTE);
    await say(mention, "in private");
    await turnEnds((await allRuns())[1]?.id ?? "", "ok", { session: "private-session" });
    sent = [];
    advance(MINUTE);

    await say(channel, `${mention} in the channel again`);

    expect(starts()).toMatchObject([{ resume: "channel-session" }]);
    expect(starts()[0]?.run_id).toBe((await allRuns())[2]?.id);
  });

  it("is the latest of several there on this machine, passing over a Run that never opened one", async () => {
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, runtime: "claude" };
    const elsewhere = await database.db.transaction(seedWorkspace);
    await database.db.insert(runs).values([
      // Another machine's runtime keeps its own sessions.
      { ...ended, runnerId: elsewhere.runnerId, status: "stopped", runtimeSessionId: "on-another-machine", startedAt: ago(1), endedAt: ago(1) },
      // Another runtime's, from before the agent was switched back to the one it runs now.
      { ...ended, runtime: "codex", status: "stopped", runtimeSessionId: "of-another-runtime", startedAt: ago(7), endedAt: ago(5) },
      { ...ended, status: "stopped", runtimeSessionId: "the-latest", startedAt: ago(4), endedAt: ago(2) },
      { ...ended, status: "stopped", runtimeSessionId: "an-older-one", startedAt: ago(9), endedAt: ago(8) },
      // Failed before its runtime opened a session.
      { ...ended, status: "failed", startedAt: ago(1), endedAt: ago(1) },
    ]);

    await say(channel, `${mention} once more`);

    expect(starts()).toMatchObject([{ resume: "the-latest" }]);
  });

  it.each(["claude", "codex", "antigravity"] as const)("is the one a %s Run had before it was stopped for sitting idle", async (runtime) => {
    await database.db.update(actors).set({ runtime }).where(eq(actors.id, workspace.agentId));
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: `${runtime}-session` });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "idle" });
    sent = [];
    advance(MINUTE);

    await say(channel, `${mention} an hour later`);

    expect((await allRuns()).map((each) => each.status)).toEqual(["stopped", "starting"]);
    expect(starts()).toMatchObject([{ runtime, resume: `${runtime}-session` }]);
  });

  it.each(["kimi", "dsh"] as const)("is the one a %s Run had, and none of the runtime the agent ran before it was switched", async (runtime) => {
    await say(channel, `${mention} first`);
    const [old] = await allRuns();
    await turnEnds(old?.id ?? "", "ok", { session: "claude-session" });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: old?.id ?? "", reason: "idle" });
    await database.db.update(actors).set({ runtime }).where(eq(actors.id, workspace.agentId));
    sent = [];
    advance(MINUTE);

    await say(channel, `${mention} on the new runtime`);
    expect(starts()).toMatchObject([{ runtime }]);
    expect(starts()[0]).not.toHaveProperty("resume");

    const [, next] = await allRuns();
    await turnEnds(next?.id ?? "", "ok", { session: `${runtime}-session` });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: next?.id ?? "", reason: "idle" });
    sent = [];
    advance(MINUTE);

    await say(channel, `${mention} once more`);
    expect(starts()).toMatchObject([{ runtime, resume: `${runtime}-session` }]);
    expect((await allRuns()).map((each) => each.runtime)).toEqual(["claude", runtime, runtime]);
  });

  it("is new back on a runtime that another runtime followed there, so nothing it handled is missed", async () => {
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId };
    const elsewhere = await database.db.transaction(seedWorkspace);
    await database.db.insert(runs).values([
      { ...ended, runtime: "claude", status: "stopped", runtimeSessionId: "before-the-switch", startedAt: ago(9), endedAt: ago(8) },
      // On another machine, and with no session of its own: it handled the conversation all the same.
      { ...ended, runnerId: elsewhere.runnerId, runtime: "kimi", status: "stopped", startedAt: ago(4), endedAt: ago(2) },
    ]);

    await say(channel, `${mention} back on Claude Code`);
    expect(starts()).toMatchObject([{ runtime: "claude" }]);
    expect(starts()[0]).not.toHaveProperty("resume");
  });

  it("is new for a conversation the agent has no session in", async () => {
    await say(channel, `${mention} in the channel`);
    await turnEnds((await allRuns())[0]?.id ?? "", "ok", { session: "channel-session" });
    sent = [];

    await say(mention, "in private");

    expect(starts()[0]).not.toHaveProperty("resume");
  });
});

describe("an agent at work, told that something is new", () => {
  let run: { id: string };
  beforeEach(async () => {
    await ready();
    await say(mention, "work on this");
    run = (await allRuns())[0] as { id: string };
    sent = [];
  });
  it("on standby, gets none for a channel's chatter, which stays unread, and one for a reply in a thread it follows", async () => {
    const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    expect((await watch(true, workspace.agent, thread)).body).toMatchObject({ target: thread, watching: true });
    sent = [];

    await say(channel, "lunch anyone?");
    expect(notices()).toEqual([]);
    // Unread, listed by `pier inbox --all`; owing nothing, not by its own inbox (T-1262).
    const listed = async (query = "") => (await api.inbox(workspace.agent, query)).body.entries.find((entry) => entry.conversation.target === channel);
    expect((await listed("?all=true"))?.unread).toBeGreaterThan(0);
    expect(await listed()).toBeUndefined();

    await say(thread, "a plain reply");
    expect(notices().map((frame) => [frame.run_id, frame.urgent, frame.text])).toEqual([
      [run.id, true, `[Pier inbox notice] New message from @${workspace.owner.handle} in thread ${thread}: pier read '${thread}' --unread${ANSWER_OR_LEAVE}`],
    ]);
    // Nothing is recorded for a notice: the message is as unread and as undelivered as before.
    expect((await allRuns())[0]?.pendingDeliveries).not.toHaveProperty(workspace.channelId);
  });

  it("gets none for another agent's reply in a thread it follows, unless the reply names it (T-952)", async () => {
    const second = await anotherAgent();
    const [secondRun] = await database.db
      .insert(runs)
      .values({ agentId: second.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "idle" })
      .returning();
    const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    await watch(true, workspace.agent, thread);
    sent = [];

    await say(thread, "an agent's plain reply", asRunOf(secondRun?.id ?? ""));
    expect(notices().filter((frame) => frame.run_id === run.id)).toEqual([]);
    expect((await api.inbox(workspace.agent, "?all=true")).body.entries.find((entry) => entry.conversation.target === thread)?.unread).toBeGreaterThan(0);

    await say(thread, `${mention} a reply that names you`, asRunOf(secondRun?.id ?? ""));
    expect(notices().filter((frame) => frame.run_id === run.id).map((frame) => [frame.urgent, frame.text])).toEqual([
      [false, `[Pier inbox notice] New message from @${second.handle} in thread ${thread}, mentioning you: pier read '${thread}' --unread`],
    ]);
  });

  it("gets none for a person's reply that goes to the Task asking it in a thread it follows (T-1097)", async () => {
    const second = await anotherAgent();
    const rootMessage = await api.send(workspace.owner, channel, { content: "Deploy it if no issues", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    const task = (await api.createTask(workspace.owner, { title: "Deploy", assignee: second.handle, from_message: { target: channel, seq: rootMessage.body.message.conv_seq } })).body.task;
    await watch(true, workspace.agent, thread);
    const [taskRun] = await database.db
      .insert(runs)
      .values({ agentId: second.id, taskId: task.id, targetConversationId: task.workroom_conversation_id, runnerId: workspace.runnerId, status: "running" })
      .returning();
    expect((await api.updateTask(asRunOf(taskRun?.id ?? ""), task.ref, { status: "in_progress" })).status).toBe(200);
    const asked = { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Merge as is?" };
    expect((await api.updateTask(asRunOf(taskRun?.id ?? ""), task.ref, asked)).status).toBe(200);
    sent = [];

    await say(thread, "merge as is");
    expect(notices().filter((frame) => frame.run_id === run.id)).toEqual([]);
  });

  it("gets an urgent one when a person asks for it elsewhere, and a plain one when an agent does", async () => {
    const second = await anotherAgent();
    const [secondRun] = await database.db
      .insert(runs)
      .values({ agentId: second.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "idle" })
      .returning();

    await say(channel, `${mention} when you have a minute`);
    await say(channel, `${mention} same from me`, asRunOf(secondRun?.id ?? ""));

    expect(notices().filter((frame) => frame.run_id === run.id).map((frame) => [frame.urgent, frame.text])).toEqual([
      [true, `[Pier inbox notice] New message from @${workspace.owner.handle} in ${channel}, mentioning you: pier read '${channel}' --unread${ANSWER_OR_LEAVE}`],
      [false, `[Pier inbox notice] New message from @${second.handle} in ${channel}, mentioning you: pier read '${channel}' --unread`],
    ]);
  });

  it("gets none for what it will be given in full, for its own words, or for a place it cannot see or no longer follows", async () => {
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const outsider = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));

    await say(mention, "one more thing");
    await say(channel, "talking to myself", asRunOf(run.id));
    await say(hidden.id, "between people");
    await say(`#${outsider.name}`, "a public channel the agent never joined");
    const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    await watch(false, workspace.agent, thread);
    sent = [];
    await say(thread, "chatter in a thread it left");

    expect(notices()).toEqual([]);
  });

  it("gets an urgent one for a mention by a person even in a thread it no longer follows", async () => {
    const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    await watch(false, workspace.agent, thread);

    await say(thread, `${mention} this one matters`);

    expect(notices().map((frame) => frame.urgent)).toEqual([true]);
  });

  it("gets none for a thread it followed and can no longer see", async () => {
    const thread = await threadTheAgentCanNoLongerSee();
    sent = [];

    await say(thread, "between those who stayed");

    expect(sent).toEqual([]);
  });

  it("gets none while it waits between turns", async () => {
    await turnEnds(run.id);
    sent = [];

    await say(channel, "lunch anyone?");

    expect(sent).toEqual([]);
  });
});

describe("what browsers are told", () => {
  beforeEach(() => ready());

  it("each time a Run starts, is at work, comes to rest or ends, and not for a sign of life that changes nothing", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    expect(announced).toEqual(["runs"]);

    // The first sign of life puts the starting Run to work; the next changes nothing pages show.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect(announced).toEqual(["runs", "runs"]);
    announced = [];

    // More for the turn it is already in: the Run is as busy as it was.
    await say(channel, `${mention} and one more thing`);
    expect(announced).toEqual([]);

    await turnEnds(run?.id ?? "");
    expect(announced).toEqual(["runs"]);

    await say(channel, `${mention} second`);
    expect(announced).toEqual(["runs", "runs"]);

    await turnEnds(run?.id ?? "");
    announced = [];
    await say(mention, "now in private");
    // The Run in the channel ended, and one started in the direct conversation.
    expect(announced).toEqual(["runs", "runs"]);
  });

  it("that a Run ended when its daemon says so, once however often it is said", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    // At rest, so that nothing is left to start another Run for.
    await turnEnds(run?.id ?? "");
    announced = [];

    for (let times = 0; times < 2; times += 1) {
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "idle" });
    }

    expect(announced).toEqual(["runs"]);
  });

  it("where Pier itself posted that a Run failed: at the first failure, and not at one it says nothing about", async () => {
    await say(channel, `${mention} first`);
    announced = [];

    await turnEnds((await allRuns()).at(-1)?.id ?? "", "error");
    expect(announced).toEqual(["runs", workspace.channelId]);

    advance(MINUTE);
    await orchestrator.reconcile();
    announced = [];
    await turnEnds((await allRuns()).at(-1)?.id ?? "", "error");
    expect(announced).toEqual(["runs"]);
  });

  it("nothing about a conversation when a Run is lost without it being held against the agent", async () => {
    await say(channel, `${mention} first`);
    announced = [];
    connected = false;

    await ready([]);

    expect(announced.filter((entry) => entry !== "runs")).toEqual([]);
    expect(announced[0]).toBe("runs");
  });
});

describe("when the daemon cannot be reached", () => {
  it("nothing is started or sent, and nothing is lost for it", async () => {
    await ready();
    connected = false;
    orchestrator.runnerDisconnected(workspace.runnerId);

    await say(channel, `${mention} are you there?`);
    expect(await allRuns()).toEqual([]);

    connected = true;
    await ready();
    await orchestrator.reconcile();
    expect(deliveries()[0]?.text).toContain("are you there?");
  });
});

type Caller = Parameters<ApiClient["createTask"]>[0];
const agentHandle = () => workspace.agent.handle;
/** The text with every timestamp replaced, since the database sets them. */
const timeless = (text: string | undefined) => text?.replaceAll(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "<time>");

/** Creates a Task as the owner, the agent's unless said otherwise, and lets the pass that asked for finish. */
async function give(body: Record<string, unknown> = {}, as: Caller = workspace.owner): Promise<TaskDto> {
  const created = await api.createTask(as, { title: "Fix the flaky test", assignee: agentHandle(), ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await orchestrator.reconcile();
  return created.body.task;
}
async function changeTask(as: Caller, task: TaskDto, body: Record<string, unknown>): Promise<TaskDto> {
  const updated = await api.updateTask(as, task.ref, body);
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  await orchestrator.reconcile();
  return updated.body.task;
}
const runsFor = async (task: TaskDto) => (await allRuns()).filter((run) => run.taskId === task.id);
const runFor = async (task: TaskDto) => (await runsFor(task)).at(-1);

describe("a Task an agent has", () => {
  beforeEach(() => ready());

  it("gets a Run of its own for it, in the Task's workroom, and is shown how the Task stands", async () => {
    const asked = (await api.send(workspace.owner, channel, "the build is red again")).body.message;
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);

    const task = await give({ from_message: { target: channel, seq: asked.conv_seq } });

    const [run] = await allRuns();
    expect(run).toMatchObject({
      agentId: workspace.agentId,
      taskId: task.id,
      targetConversationId: task.workroom_conversation_id,
      status: "starting",
      wakeDepth: 0,
      pendingDeliveries: { [task.workroom_conversation_id]: { delivered: 1, read: { from: 0, to: 1 } } },
    });
    const [delivery] = deliveries();
    // Nothing about the channel's unread message: that is for the agent's other Run, should it be needed there.
    expect(timeless(delivery?.text)).toBe(
      [
        `<pier-task ref="${task.ref}" status="todo" assignee="@${agentHandle()}" home="${channel}">`,
        "Title:",
        "  │ Fix the flaky test",
        `From message [1] in ${channel} by @${workspace.owner.handle}:`,
        "  │ the build is red again",
        "</pier-task>",
        "",
        "Woken by: your Task. Hops since a person's message: 0 of 4.",
        "",
        `<pier-messages conversation="${task.ref}">`,
        `[1] @${workspace.owner.handle} (event)  <time>`,
        `  │ Created this Task for @${agentHandle()}: Fix the flaky test`,
        "</pier-messages>",
      ].join("\n"),
    );
    expect(delivery?.seen).toEqual([
      {
        conversation_id: task.workroom_conversation_id,
        target: task.ref,
        read_seq: 0,
        messages: [{ id: expect.any(String), conv_seq: 1 }],
        continuous: { from_seq: 0, up_to_seq: 1 },
      },
      { conversation_id: workspace.channelId, target: channel, read_seq: 0, messages: [{ id: asked.id, conv_seq: 1 }] },
    ]);
  });

  it("is worked on beside whatever else the agent is doing, and each Run is given only its own", async () => {
    await say(channel, `${mention} a question`);
    advance(1_000);
    const task = await give();
    advance(1_000);
    const second = await give({ title: "Another" });

    const live = await allRuns();
    expect(live.map((run) => [run.taskId, run.targetConversationId])).toEqual([
      [null, workspace.channelId],
      [task.id, task.workroom_conversation_id],
      [second.id, second.workroom_conversation_id],
    ]);

    sent = [];
    await say(task.ref, "start with the logs");
    // To the Task's Run in full, though it is at work: a person said it. No notice to the other two.
    expect(deliveries()).toMatchObject([{ run_id: live[1]?.id, mode: "inline", text: expect.stringContaining("start with the logs") }]);
  });

  it("is left alone while the Task is not its to work on: in the backlog, or held up by another", async () => {
    const later = await give({ backlog: true });
    const first = await give({ title: "First", assignee: undefined });
    const heldUp = await give({ title: "Second", depends_on: [first.ref] });
    expect(await allRuns()).toEqual([]);

    await changeTask(workspace.owner, later, { status: "todo" });
    expect((await runsFor(later)).length).toBe(1);

    await changeTask(workspace.owner, first, { status: "in_progress" });
    expect(await runsFor(heldUp)).toEqual([]);
    sent = [];
    await changeTask(workspace.owner, first, { status: "done" });

    expect((await runsFor(heldUp)).length).toBe(1);
    expect(deliveries()[0]?.text).toContain(`  │ ${first.ref}, which this needed first, is done. Nothing holds this up now.`);
    expect(deliveries()[0]?.text).toContain(`Needs first: ${first.ref} (done)`);
  });

  it("is told that nothing holds its Task up any more, even when it has seen all else that happened to it", async () => {
    const first = await give({ title: "First", assignee: undefined });
    const heldUp = await give({ title: "Second", depends_on: [first.ref] });
    // Spoken to, it has a Run for the Task already, and that Run has been given all there was.
    await say(heldUp.ref, "this one is yours once the first is in");
    const run = await runFor(heldUp);
    await turnEnds(run?.id ?? "");
    await changeTask(workspace.owner, first, { status: "in_progress" });
    sent = [];

    await changeTask(workspace.owner, first, { status: "done" });

    expect(deliveries()).toMatchObject([
      { run_id: run?.id, text: expect.stringContaining(`${first.ref}, which this needed first, is done. Nothing holds this up now.`) },
    ]);
  });

  it("hears in the Task's Run what was said there while it could not work on it", async () => {
    const task = await give({ backlog: true });
    await say(task.ref, "before you start: the logs are in /var/log");

    // Spoken to, it is woken even now, and what happened to the Task before comes with it.
    const [delivery] = deliveries();
    expect(delivery?.text).toContain(`<pier-task ref="${task.ref}" status="backlog"`);
    expect(delivery?.text).toContain("Created this Task for");
    expect(delivery?.text).toContain("the logs are in /var/log");
  });

  it("is not woken by what the Task's own Run does to it, and is by what it does to it from elsewhere", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();
    expect(deliveries()).toHaveLength(1);

    // In another conversation the agent makes itself a second Task, and puts the first one back:
    // each Task's own Run has to hear of it.
    await say(channel, `${mention} split it up`);
    const elsewhere = (await allRuns()).find((candidate) => candidate.taskId === null);
    sent = [];
    const own = await give({ title: "The other half" }, asRunOf(elsewhere?.id ?? ""));
    await changeTask(asRunOf(elsewhere?.id ?? ""), task, { title: "The first half" });

    expect(starts().map((frame) => frame.run_id)).toEqual([(await runFor(own))?.id]);
    expect(deliveries().map((frame) => [frame.run_id, frame.text.includes("renamed to: The first half")])).toEqual([
      [(await runFor(own))?.id, false],
      [run?.id, true],
    ]);
  });

  it("starts the Task's Run with the brief it made the Task with from elsewhere, and tells the Run that made it nothing", async () => {
    await say(channel, `${mention} hand this to a Task`);
    const elsewhere = (await allRuns()).find((candidate) => candidate.taskId === null);
    sent = [];

    const task = await give({ brief: "Start in src/clock.ts; the owner wants it on a branch." }, asRunOf(elsewhere?.id ?? ""));

    const run = await runFor(task);
    expect(starts().map((frame) => frame.run_id)).toEqual([run?.id]);
    expect(deliveries().map((frame) => frame.run_id)).toEqual([run?.id]);
    expect(deliveries()[0]?.text).toContain("  │ Start in src/clock.ts; the owner wants it on a branch.");
  });

  it("is woken in the Task's own Run when it reopens the Task from elsewhere, with what it asked", async () => {
    const task = await give();
    const first = await runFor(task);
    await changeTask(asRunOf(first?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(first?.id ?? ""), task, { status: "done", result: "Fixed." });
    await turnEnds(first?.id ?? "");
    await say(channel, `${mention} the review found a race`);
    const elsewhere = (await allRuns()).find((candidate) => candidate.taskId === null && ["starting", "running", "idle"].includes(candidate.status));
    sent = [];

    const reopened = await api.call(workspace.runnerToken, "POST", `/api/tasks/${task.ref}/reopen`, {
      body: { note: "Fix the race in the retry, on the same branch." },
      headers: { [RUN_ID_HEADER]: elsewhere?.id ?? "" },
    });
    expect(reopened.status).toBe(200);
    await orchestrator.reconcile();

    // The Task's live Run, resting or started anew, and nobody else. Not "the latest": the test's clock stands still.
    const live = (await runsFor(task)).filter((candidate) => ["starting", "running", "idle"].includes(candidate.status));
    expect(live).toHaveLength(1);
    expect(deliveries().map((frame) => frame.run_id)).toEqual([live[0]?.id]);
    expect(deliveries()[0]?.text).toContain("  │ Fix the race in the retry, on the same branch.");
  });

  it("hears at work of what is new in the workroom of a Task it only follows, as it would of a thread", async () => {
    const task = await give({ assignee: undefined });
    await say(task.ref, `${mention} keep an eye on this`);
    await turnEnds((await allRuns())[0]?.id ?? "");
    await say(channel, `${mention} and now this`);
    sent = [];

    await say(task.ref, "an update for whoever follows");

    expect(notices()).toMatchObject([{ urgent: false, text: expect.stringContaining(`in ${task.ref}: pier read '${task.ref}' --unread`) }]);
  });

  it("is not woken for bookkeeping: a change of labels alone", async () => {
    const task = await give();
    await turnEnds((await runFor(task))?.id ?? "");
    sent = [];

    await changeTask(workspace.owner, task, { labels: { area: "ci" } });
    expect(deliveries()).toEqual([]);

    await changeTask(workspace.owner, task, { labels: { area: "infra" }, title: "Fix the flaky clock test" });
    expect(deliveries()).toHaveLength(1);
  });

  it("gets a person's answer as the next turn of the Run that asked", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "waiting", waiting_on: "approval", waiting_note: "Force-push?" });
    await turnEnds(run?.id ?? "", "ok", { session: "task-session" });
    sent = [];

    await say(task.ref, "No. Open a PR instead.");

    expect(starts()).toEqual([]);
    expect(deliveries()).toMatchObject([{ run_id: run?.id, mode: "inline", text: expect.stringContaining("Open a PR instead") }]);
    // A turn in the same session: the Task is not shown again.
    expect(deliveries()[0]?.text).not.toContain("<pier-task");
    expect((await runFor(task))?.status).toBe("running");
  });

  it("loses its Run the moment the Task goes to someone else, and theirs starts", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    sent = [];
    announced = [];
    advance(1_000);

    await changeTask(workspace.owner, task, { assignee: other.handle });

    const [old, next] = await runsFor(task);
    expect([old?.id, old?.status, old?.endedAt]).toEqual([run?.id, "fenced", expect.any(Date)]);
    expect(next).toMatchObject({ agentId: other.id, status: "starting" });
    expect(stops()).toEqual([{ type: "run:stop", run_id: run?.id, reason: "ended" }]);
    expect(announced.filter((entry) => entry === "runs").length).toBeGreaterThanOrEqual(2);
    // Whatever the old Run still tries is refused.
    expect((await api.updateTask(asRunOf(run?.id ?? ""), task.ref, { status: "done" })).error?.code).toBe("LEASE_FENCED");
    expect((await api.send(asRunOf(run?.id ?? ""), task.ref, { content: "almost done", force: true })).error?.code).toBe("LEASE_FENCED");
  });

  it("loses its Run when someone else closes the Task or puts it away, and keeps it when the Task stays its to work on", async () => {
    await database.db.update(runners).set({ config: { task_slots: 5 } }).where(eq(runners.id, workspace.runnerId));
    const [closed, putAway, onHold] = [await give(), await give({ title: "Two" }), await give({ title: "Three" })];
    const [goOn, startOver] = [await give({ title: "Four" }), await give({ title: "Five" })];
    for (const started of [onHold, startOver]) {
      await changeTask(asRunOf((await runFor(started))?.id ?? ""), started, { status: "in_progress" });
    }
    sent = [];

    await changeTask(workspace.owner, closed, { status: "canceled" });
    await changeTask(workspace.owner, putAway, { status: "backlog" });
    await changeTask(workspace.owner, onHold, { status: "waiting", waiting_on: "external" });
    await changeTask(workspace.owner, goOn, { status: "in_progress" });
    await changeTask(workspace.owner, startOver, { status: "todo" });

    const statuses = [];
    for (const task of [closed, putAway, onHold, goOn, startOver]) statuses.push((await runsFor(task)).map((run) => run.status));
    expect(statuses).toEqual([["fenced"], ["fenced"], ["fenced"], ["starting"], ["starting"]]);
    expect(stops().map((frame) => frame.run_id)).toEqual([
      (await runFor(closed))?.id,
      (await runFor(putAway))?.id,
      (await runFor(onHold))?.id,
    ]);
    // What the person did reaches the turn in flight of the Runs that go on.
    expect(deliveries().map((frame) => frame.run_id)).toEqual([(await runFor(goOn))?.id, (await runFor(startOver))?.id]);
  });

  it("finishes the turn in which its own Run closes the Task; the Run ends once it rests", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "done", result: "It was the clock." });
    expect((await runFor(task))?.status).toBe("starting");
    expect((await api.send(asRunOf(run?.id ?? ""), task.ref, { content: "Closed. Details above.", force: true })).status).toBe(201);
    sent = [];

    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();

    expect((await runFor(task))?.status).toBe("stopped");
    expect(stops()).toEqual([{ type: "run:stop", run_id: run?.id, reason: "requested" }]);
  });

  it("never has a Run for a Task that is another's: one started as the Task changed hands is ended by the next pass", async () => {
    const task = await give({ assignee: undefined });
    await database.db.insert(runs).values({
      agentId: workspace.agentId,
      taskId: task.id,
      targetConversationId: task.workroom_conversation_id,
      runnerId: workspace.runnerId,
      status: "running",
      leaseExpiresAt: new Date(now.getTime() + MINUTE),
    });

    await orchestrator.reconcile();

    expect((await runFor(task))?.status).toBe("fenced");
    expect(stops()).toMatchObject([{ run_id: (await runFor(task))?.id }]);
  });

  it("takes a slot for Tasks, of which the last one on the machine is never theirs", async () => {
    // The default: four Runs for Tasks at work, and one more Run for anything else.
    const tasks = [];
    for (const title of ["One", "Two", "Three", "Four", "Five"]) tasks.push(await give({ title }));
    const [one, , , , five] = tasks;
    const started = [];
    for (const task of tasks) started.push((await runsFor(task)).length);
    expect(started).toEqual([1, 1, 1, 1, 0]);

    await say(channel, `${mention} are you there?`);
    expect((await allRuns()).filter((run) => run.taskId === null)).toHaveLength(1);
    expect(await runsFor(five!)).toEqual([]);

    // A Run between turns holds no slot.
    await turnEnds((await runFor(one!))?.id ?? "");
    await orchestrator.reconcile();
    expect((await runsFor(five!)).length).toBe(1);
  });

  it("shows on a Task, and in the Runs, that it waits for a slot for Tasks, and which Runs hold them (T-11)", async () => {
    await database.db.update(runners).set({ config: { task_slots: 1 } }).where(eq(runners.id, workspace.runnerId));
    const first = await give({ title: "One" });
    const second = await give({ title: "Two" });
    const holder = await runFor(first);

    expect((await api.task(workspace.owner, second.ref)).body.task).toMatchObject({
      active_run: null,
      queued_wake: { agent_handle: agentHandle(), reason: "no_task_slot", until: null },
    });
    expect((await api.task(workspace.owner, first.ref)).body.task).toMatchObject({ queued_wake: null });
    expect((await api.runs(workspace.owner)).body.queued).toMatchObject([
      {
        runner_id: workspace.runnerId,
        runtime: "claude",
        for_task: true,
        conversation: { target: second.ref },
        reason: "no_task_slot",
        held_by: [holder?.id],
      },
    ]);

    await turnEnds(holder?.id ?? "");
    await orchestrator.reconcile();
    expect((await api.task(workspace.owner, second.ref)).body.task.queued_wake).toBeNull();
  });

  it("adjusts task_slots live across runtimes without interrupting turns in flight, and redacts hidden conversations on /api/runs (T-76)", async () => {
    const codexAgent = await anotherAgent("codex");
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: "secret" }, [workspace.ownerId, workspace.agentId, codexAgent.id]),
    );
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { handle: "outsider", role: "member" }));

    // Lowering to 1 while 2 Claude Task Runs are already in flight keeps both running and queues a 3rd.
    const t1 = await give({ title: "Claude 1", home: "#secret" });
    const t2 = await give({ title: "Claude 2" });
    const r1 = await runFor(t1);
    const r2 = await runFor(t2);
    expect([r1?.status, r2?.status]).toEqual(["starting", "starting"]);

    const lowered = await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 1 } });
    expect(lowered.status).toBe(200);
    // Wait for the background pass triggered by onRunnerChanged.
    await orchestrator.reconcile();
    expect(stops()).toEqual([]);

    const t3 = await give({ title: "Claude 3", home: "#secret" });
    expect(await runsFor(t3)).toEqual([]);

    // Codex on the same computer counts its own 1 Task slot + 1 non-Task slot independently.
    const codexTask = await give({ title: "Codex 1", assignee: codexAgent.handle });
    const codexRun = await runFor(codexTask);
    expect(codexRun?.status).toBe("starting");

    // An outsider who cannot see #secret sees runner_id, runtime, and for_task without any conversation or Task leak.
    const outsiderRuns = (await api.runs(outsider)).body;
    const hiddenRun = outsiderRuns.runs.find((run) => run.id === r1?.id);
    expect(hiddenRun).toMatchObject({
      runner_id: workspace.runnerId,
      runtime: "claude",
      for_task: true,
      conversation: null,
    });
    const visibleRun = outsiderRuns.runs.find((run) => run.id === r2?.id);
    expect(visibleRun).toMatchObject({
      runner_id: workspace.runnerId,
      runtime: "claude",
      for_task: true,
      conversation: { target: t2.ref },
    });
    expect(outsiderRuns.queued).toMatchObject([
      {
        agent_handle: workspace.agent.handle,
        runner_id: workspace.runnerId,
        runtime: "claude",
        for_task: true,
        conversation: null,
        // 2 Task Runs are still in flight under a lowered cap of 1 (total 2), so even total slots are full until one finishes.
        reason: "no_slot",
      },
    ]);
    expect(secret.id).toBeTruthy();

    // Setting task_slots to 0 keeps turns in flight, refuses new Tasks (with no_task_slot once the 1 total slot is free),
    // and still lets each runtime take 1 non-Task turn.
    await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 0 } });
    expect((await runFor(codexTask))?.status).toBe("starting");
    await turnEnds(r1?.id ?? "");
    await turnEnds(r2?.id ?? "");
    await turnEnds(codexRun?.id ?? "");
    await orchestrator.reconcile();
    expect(await runsFor(t3)).toEqual([]);
    expect((await api.runs(outsider)).body.queued).toMatchObject([
      { agent_handle: workspace.agent.handle, for_task: true, conversation: null, reason: "no_task_slot" },
    ]);

    await say(channel, `${mention} @${codexAgent.handle} quick question`);
    const liveAfterZero = (await api.runs(workspace.owner)).body.runs.filter((run) => run.status !== "idle");
    expect(liveAfterZero.map((run) => [run.runtime, run.agent_handle, run.for_task]).toSorted()).toEqual([
      ["claude", workspace.agent.handle, false],
      ["codex", codexAgent.handle, false],
    ]);

    // Raising task_slots triggers an immediate pass that starts the queued Task without waiting for the 5 s timer.
    await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 2 } });
    await vi.waitFor(async () => expect((await runsFor(t3)).length).toBe(1));
  });

  it("takes its slot from what is left for Tasks also when several start in one pass", async () => {
    orchestrator.runnerDisconnected(workspace.runnerId);
    const waiting = [];
    for (const title of ["One", "Two", "Three", "Four", "Five"]) waiting.push(await give({ title }));
    expect(await allRuns()).toEqual([]);

    await ready();
    await orchestrator.reconcile();

    const started = [];
    for (const task of waiting) started.push((await runsFor(task)).length);
    expect(started).toEqual([1, 1, 1, 1, 0]);
  });

  it("continues the Task's own session, and only as the Task's Run: spoken to there without having the Task, it starts afresh", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await turnEnds(run?.id ?? "", "ok", { session: "task-session" });
    advance(MINUTE);
    await changeTask(workspace.owner, task, { assignee: other.handle });
    sent = [];
    advance(MINUTE);

    // The Task is another's now. Named in its workroom, the agent is there like anyone, in a session that is not the Task's.
    await say(task.ref, `${mention} what had you found?`);
    const asGuest = (await allRuns()).find((candidate) => candidate.agentId === workspace.agentId && candidate.endedAt === null);
    expect([asGuest?.taskId, starts().find((frame) => frame.run_id === asGuest?.id)?.resume]).toEqual([null, undefined]);
    await turnEnds(asGuest?.id ?? "", "ok", { session: "guest-session" });
    advance(MINUTE);

    // Given the Task back, it goes on where it had left off with the Task, not where it was a guest.
    sent = [];
    await changeTask(workspace.owner, task, { assignee: agentHandle() });
    const again = await runFor(task);
    expect([again?.agentId, starts().find((frame) => frame.run_id === again?.id)?.resume]).toEqual([workspace.agentId, "task-session"]);
  });

  it("is woken by an agent's doing only within the limit on agents waking agents, four times as far as chat", async () => {
    await orchestrator.stop();
    build({ wakeDepthLimit: 2 });
    await ready();
    // Slots enough that none of what follows waits for one.
    await database.db.update(runners).set({ config: { task_slots: 5 } }).where(eq(runners.id, workspace.runnerId));
    const other = await anotherAgent();
    await say(channel, `${mention} hand this out`);
    const [first] = await allRuns();

    // One hop from the person's message: the other agent is woken, in a Run one hop in.
    const handedOn = await give({ title: "One hop", assignee: other.handle }, asRunOf(first?.id ?? ""));
    const second = await runFor(handedOn);
    expect(second).toMatchObject({ agentId: other.id, wakeDepth: 1 });

    // Two hops, where chat wakes nobody: what happens to a Task still does, up to four times the limit.
    const twoHops = await give({ title: "Two hops" }, asRunOf(second?.id ?? ""));
    expect(await runFor(twoHops)).toMatchObject({ wakeDepth: 2 });

    // Eight hops: recorded, and nobody is woken for it.
    await database.db.update(runs).set({ wakeDepth: 7 }).where(eq(runs.id, second?.id ?? ""));
    const tooDeep = await give({ title: "Eight hops" }, asRunOf(second?.id ?? ""));
    expect(await runsFor(tooDeep)).toEqual([]);
    // A person's word starts over.
    await say(tooDeep.ref, "go ahead");
    expect(await runFor(tooDeep)).toMatchObject({ agentId: workspace.agentId, wakeDepth: 0 });

    // The same for a change to a Task as for its making. The other agent has seen all that happened to this
    // Task so far; a change eight hops in does not bring it back, and one a single hop in does.
    const watched = await give({ title: "Watched", assignee: other.handle });
    const watching = await runFor(watched);
    await turnEnds(watching?.id ?? "");
    sent = [];
    await changeTask(asRunOf(second?.id ?? ""), watched, { title: "Renamed eight hops in" });
    expect(deliveries()).toEqual([]);
    await changeTask(asRunOf(first?.id ?? ""), watched, { title: "Renamed one hop in" });
    expect(deliveries()).toMatchObject([{ run_id: watching?.id, text: expect.stringContaining("renamed to: Renamed one hop in") }]);
    expect((await runFor(watched))?.wakeDepth).toBe(1);
  });
});

const worktree = (task: TaskDto) => ({ repo_path: "/code/app", path: `/pier/worktrees/${task.ref}/app`, branch: `pier/${task.ref}` });
const settles = () => sent.filter((frame) => frame.type === "workspace:settle");

const stoppedIdle = (runId: string) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: runId, reason: "idle", usage: NO_USAGE });

/** What the agent's next Run in the same place was started with, and recorded. */
async function nextStart(runId: string): Promise<{ resume: string | undefined; sessionStart: string | null | undefined }> {
  const frame = starts().find((start) => start.run_id === runId);
  const row = (await allRuns()).find((run) => run.id === runId);
  return { resume: frame?.resume, sessionStart: row?.sessionStart };
}

/**
 * A Run in the channel, or for a Task, whose last turn ended with this context; it is stopped as idle at once,
 * and the agent is woken there again after `gapMs`. Resolves to the new Run's start.
 */
async function wakeAgainAfter(place: "channel" | "task", tokens: number | null, gapMs: number) {
  const task = place === "task" ? await give() : undefined;
  if (task === undefined) await say(channel, `${mention} first`);
  const first = task === undefined ? (await allRuns())[0] : await runFor(task);
  await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens, endedAt: now } });
  await stoppedIdle(first?.id ?? "");
  advance(gapMs);
  sent = [];
  if (task === undefined) await say(channel, `${mention} again`);
  else await say(task.ref, `${mention} again`);
  const second = (await allRuns()).find((run) => run.endedAt === null);
  expect(second?.id).toBeDefined();
  return nextStart(second?.id ?? "");
}

describe("a session gone cold with a large context (T-26)", () => {
  const LARGE = 200_000;
  const SMALL = 50_000;
  beforeEach(() => ready());

  describe.each(["channel", "task"] as const)("in a %s", (place) => {
    it.each([
      { gap: "30 minutes", gapMs: 30 * MINUTE, size: "large", tokens: LARGE, expected: { resume: "the-session", sessionStart: "resumed" } },
      { gap: "30 minutes", gapMs: 30 * MINUTE, size: "small", tokens: SMALL, expected: { resume: "the-session", sessionStart: "resumed" } },
      { gap: "2 hours", gapMs: 2 * HOUR, size: "small", tokens: SMALL, expected: { resume: "the-session", sessionStart: "resumed" } },
      { gap: "2 hours", gapMs: 2 * HOUR, size: "large", tokens: LARGE, expected: { resume: undefined, sessionStart: "fresh_cold" } },
    ])("after $gap with a $size context", async ({ gapMs, tokens, expected }) => {
      expect(await wakeAgainAfter(place, tokens, gapMs)).toEqual(expected);
    });

    it("is resumed whatever its age when its size is not known, as after a compaction", async () => {
      expect(await wakeAgainAfter(place, null, 30 * HOUR)).toEqual({ resume: "the-session", sessionStart: "resumed" });
    });
  });

  it("is resumed when a daemon too old to say reported its turns", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", usage: { ...NO_USAGE, cache_read: LARGE } });
    await stoppedIdle(first?.id ?? "");
    advance(30 * HOUR);

    await say(channel, `${mention} again`);

    expect(starts().at(-1)?.resume).toBe("the-session");
  });

  it("is judged by when its last turn ended, not when its Run was stopped", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    // The process sat idle for a long time and was stopped only just now.
    advance(3 * HOUR);
    await stoppedIdle(first?.id ?? "");
    advance(MINUTE);
    sent = [];

    await say(channel, `${mention} again`);

    const second = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(second?.id ?? "")).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
  });

  it("keeps the time its turn ended when the daemon repeats the report after a reconnection", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    const endedAt = now;
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt } });
    advance(10 * HOUR);
    // Overnight the connection went; the daemon sends the same frame again.
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt } });
    // An even older report reaching the server late does not move it back either.
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: SMALL, endedAt: ago(11 * 60) } });
    expect((await allRuns())[0]).toMatchObject({ lastTurnEndedAt: endedAt, lastContextTokens: LARGE });
    await stoppedIdle(first?.id ?? "");
    sent = [];

    await say(channel, `${mention} again`);

    expect(starts().at(-1)?.resume).toBeUndefined();
  });

  it("is recorded as the last turn left it, smaller after a compaction and unknown when the runtime cannot say", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    const recorded = async () => {
      const row = (await allRuns())[0];
      return [row?.lastContextTokens, row?.lastTurnEndedAt?.getTime()];
    };

    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    expect(await recorded()).toEqual([LARGE, now.getTime()]);
    advance(MINUTE);
    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: SMALL, endedAt: now } });
    expect(await recorded()).toEqual([SMALL, now.getTime()]);
    advance(MINUTE);
    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: null, endedAt: now } });
    expect(await recorded()).toEqual([null, now.getTime()]);
  });

  it("is weighed alone: one judged cold is not passed over for an older session, nor for another machine's", async () => {
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, runtime: "claude" };
    const elsewhere = await database.db.transaction(seedWorkspace);
    await database.db.insert(runs).values([
      // Another machine's session, the latest and warm: not this machine's to resume.
      { ...ended, runnerId: elsewhere.runnerId, status: "stopped", runtimeSessionId: "on-another-machine", startedAt: ago(5), endedAt: ago(1), lastContextTokens: SMALL, lastTurnEndedAt: ago(2) },
      { ...ended, status: "stopped", runtimeSessionId: "cold-and-large", startedAt: ago(300), endedAt: ago(10), lastContextTokens: LARGE, lastTurnEndedAt: ago(240) },
      { ...ended, status: "stopped", runtimeSessionId: "an-older-small-one", startedAt: ago(600), endedAt: ago(500), lastContextTokens: SMALL, lastTurnEndedAt: ago(500) },
    ]);
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);

    await say(channel, `${mention} once more`);

    const started = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(started?.id ?? "")).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/fresh session instead of resuming cold-and-large: last turn 4h00m ago, context 200000 tokens >= 128000/));
    log.mockRestore();
  });

  it("follows the server's settings", async () => {
    await orchestrator.stop();
    build({ freshSession: { afterMs: 10 * MINUTE, minContextTokens: 40_000 } });
    await ready();
    expect(await wakeAgainAfter("channel", SMALL, 20 * MINUTE)).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
  });

  it("is new, and recorded so, where the agent has none", async () => {
    await say(channel, `${mention} first`);
    expect(await nextStart((await allRuns())[0]?.id ?? "")).toEqual({ resume: undefined, sessionStart: "fresh" });
  });

  it("is resumed after its Run ended in the middle of a turn: in use until then, whenever its last turn before ended", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    for (let beat = 0; beat < 2 * 6; beat += 1) {
      advance(10 * MINUTE - 1);
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: first?.id ?? "" });
    }
    // Two hours on, a message is delivered into the live Run, and its daemon goes silent mid-turn.
    await say(channel, `${mention} again`);
    advance(10 * MINUTE + 1);
    await orchestrator.reconcile();
    expect((await allRuns())[0]).toMatchObject({ status: "failed", lastContextTokens: null, lastTurnEndedAt: now });
    // Reconnecting, the daemon repeats its report of the turn before: older than the Run's end, it changes nothing.
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: ago(2 * 60 + 11) } });
    expect((await allRuns())[0]).toMatchObject({ lastContextTokens: null, lastTurnEndedAt: now });
    sent = [];

    advance(15_001);
    await orchestrator.reconcile();

    const retry = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(retry?.id ?? "")).toEqual({ resume: "the-session", sessionStart: "resumed" });
  });

  it("is resumed after a Run that resumed it ended before its first turn did, not judged by an older Run's last turn", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    await stoppedIdle(first?.id ?? "");
    advance(50 * MINUTE);
    await say(channel, `${mention} again`);
    const resumed = (await allRuns()).find((run) => run.endedAt === null);
    expect(resumed).toMatchObject({ runtimeSessionId: "the-session", sessionStart: "resumed" });
    // Its daemon goes silent before the turn ends: an hour has passed since the first Run's last turn.
    advance(10 * MINUTE + 1);
    await orchestrator.reconcile();
    sent = [];

    advance(15_001);
    await orchestrator.reconcile();

    const retry = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(retry?.id ?? "")).toEqual({ resume: "the-session", sessionStart: "resumed" });
  });

  it("is left alone while its Run is still live: a message there past the gap is delivered into it", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    // Its process waits, idle, and its daemon keeps saying so.
    for (let beat = 0; beat < 5 * 6; beat += 1) {
      advance(10 * MINUTE - 1);
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });
    }
    sent = [];

    await say(channel, `${mention} again`);

    expect(await allRuns()).toMatchObject([{ id: run?.id, status: "running" }]);
    expect(stops()).toEqual([]);
    expect(starts()).toEqual([]);
    expect(deliveries().at(-1)).toMatchObject({ run_id: run?.id });
  });

  // T-34: a session that starts afresh in a thread the agent has read is shown what it said there; one that goes on is not.
  it.each([
    { gap: "2 hours", gapMs: 2 * HOUR, sessionStart: "fresh_cold", showsQuestion: true },
    { gap: "30 minutes", gapMs: 30 * MINUTE, sessionStart: "resumed", showsQuestion: false },
  ])("in a thread the agent read, after $gap, gives a $sessionStart session the question only if it cannot remember it", async ({ gapMs, sessionStart, showsQuestion }) => {
    const rootMessage = (await api.send(workspace.owner, channel, { content: "Two ways to go", force: true })).body.message;
    const thread = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: workspace.channelId, parentMessageId: rootMessage.id }),
    );
    const target = `${channel}:${rootMessage.conv_seq}`;
    await say(thread.id, `${mention} which do you pick?`);
    const first = (await allRuns()).find((run) => run.targetConversationId === thread.id);
    await say(target, "Which one do you mean?", asRunOf(first?.id ?? ""));
    expect((await api.read(asRunOf(first?.id ?? ""), target)).status).toBe(200);
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    await stoppedIdle(first?.id ?? "");
    advance(gapMs);
    sent = [];

    await say(thread.id, "The second");

    const second = (await allRuns()).find((run) => run.endedAt === null);
    expect((await nextStart(second?.id ?? "")).sessionStart).toBe(sessionStart);
    const [delivery] = deliveries();
    expect(delivery?.text).toContain("  │ The second");
    expect(delivery?.text.includes("  │ Which one do you mean?")).toBe(showsQuestion);
  });
});

describe("the workspace of a Task", () => {
  beforeEach(() => ready());

  it("can be made by the daemon, which is told the Task of a Run it starts; a later Run of the Task is shown where it is", async () => {
    await say(channel, `${mention} a question`);
    const task = await give();
    expect(starts().map((frame) => frame.task_ref)).toEqual([undefined, task.ref]);
    const run = await runFor(task);
    expect((await api.recordWorkspace(asRunOf(run?.id ?? ""), task.ref, worktree(task))).status).toBe(200);

    // Put away and taken out again by the owner: the Task's next Run starts from how the Task stands.
    await changeTask(workspace.owner, task, { status: "backlog" });
    sent = [];
    await changeTask(workspace.owner, task, { status: "todo" });

    expect(starts()).toMatchObject([{ task_ref: task.ref }]);
    expect(deliveries()[0]?.text).toContain(`\nWorkspace: /pier/worktrees/${task.ref}/app (branch pier/${task.ref} of /code/app)\n`);
  });

  it("is named to the daemon by the Task's repo label, as the label stands when each Run starts (T-583)", async () => {
    const task = await give({ labels: { repo: "voyager", area: "ci" } });
    expect(starts()).toEqual([expect.objectContaining({ task_ref: task.ref, repo: "voyager" })]);

    const unlabelled = await give({ assignee: undefined });
    await changeTask(workspace.owner, unlabelled, { assignee: agentHandle() });
    expect(starts().filter((frame) => frame.task_ref === unlabelled.ref)).toEqual([expect.not.objectContaining({ repo: expect.anything() })]);
  });

  it("is left to the daemon to settle once the Task is closed and its Run has ended, asked at each pass until it answers", async () => {
    const task = await give();
    const run = await runFor(task);
    await api.recordWorkspace(asRunOf(run?.id ?? ""), task.ref, worktree(task));
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    sent = [];
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "done", result: "It was the clock." });
    // Closed, and its Run is still finishing its turn.
    expect(settles()).toEqual([]);

    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();
    const settle = { type: "workspace:settle", task_ref: task.ref, repo_path: "/code/app", path: worktree(task).path };
    expect(sent.slice(-2)).toEqual([{ type: "run:stop", run_id: run?.id, reason: "requested" }, settle]);

    sent = [];
    await orchestrator.reconcile();
    expect(sent).toEqual([settle]);

    // A paused machine is asked once it is resumed: settling changes its files.
    await pause();
    sent = [];
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    expect(sent).toEqual([{ type: "runner:resumed" }, settle]);

    announced = [];
    await orchestrator.handleFrame(workspace.runnerId, { type: "workspace:settled", task_ref: task.ref, path: worktree(task).path, outcome: "removed" });
    // The workroom got a line, and the Task has a worktree less: an open page shows both.
    expect(announced).toEqual([task.workroom_conversation_id, "tasks"]);
    expect((await api.task(workspace.owner, task.ref)).body.task.workspaces).toEqual([]);

    // Said again, of a worktree that is no longer on record: nothing changed, nothing is announced.
    announced = [];
    await orchestrator.handleFrame(workspace.runnerId, { type: "workspace:settled", task_ref: task.ref, path: worktree(task).path, outcome: "removed" });
    expect(announced).toEqual([]);
    sent = [];
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
  });

  it("is not asked about while its machine's daemon is away", async () => {
    const task = await give();
    const run = await runFor(task);
    await api.recordWorkspace(asRunOf(run?.id ?? ""), task.ref, worktree(task));
    await changeTask(workspace.owner, task, { status: "canceled" });
    expect(settles().length).toBeGreaterThan(0);

    orchestrator.runnerDisconnected(workspace.runnerId);
    sent = [];
    await orchestrator.reconcile();
    expect(sent).toEqual([]);

    await ready();
    await orchestrator.reconcile();
    expect(settles().length).toBeGreaterThan(0);
  });
});

const stop = (caller: { token: string }, runId: string) => api.call(caller.token, "POST", `/api/runs/${runId}/stop`, { body: {} });

describe("a person stopping a Run", () => {

  it("ends it at once, has its daemon clean up, and the next pass does not start it again for what it was given", async () => {
    await ready();
    await say(channel, `${mention} rewrite everything`);
    const [run] = await allRuns();
    if (run === undefined) throw new Error("no Run started");
    sent = [];

    const stopped = await stop(workspace.owner, run.id);

    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect((await allRuns()).map((one) => one.status)).toEqual(["stopped"]);
    expect(stops()).toEqual([{ type: "run:stop", run_id: run.id, reason: "ended" }]);
    expect(announced).toContain("runs");
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    // What is said afterwards wakes the agent as usual.
    await say(channel, `${mention} only the README, please`);
    expect(starts()).toHaveLength(1);
  });

  it("is refused to an agent, to a person who neither owns the machine nor runs the workspace, and for a Run not running", async () => {
    await ready();
    await say(channel, `${mention} go`);
    const [run] = await allRuns();
    if (run === undefined) throw new Error("no Run started");
    const member = await database.db.transaction((tx) => createActor(tx, "human"));

    expect((await stop(workspace.agent, run.id)).error?.code).toBe("FORBIDDEN");
    expect((await stop(member, run.id)).error?.code).toBe("FORBIDDEN");
    expect((await stop(workspace.owner, "00000000-0000-4000-8000-000000000000")).error?.code).toBe("RUN_NOT_FOUND");
    expect((await allRuns()).map((one) => one.status)).not.toContain("stopped");
    expect((await stop(workspace.owner, run.id)).status).toBe(200);
    expect((await stop(workspace.owner, run.id)).error?.code).toBe("RUN_NOT_FOUND");
  });
});

/** The Run reads its conversation, as an agent does first thing, works a while, and its turn then fails. */
async function readsThenFails(runId: string, target: string, reason = "API Error: Connection dropped (ECONNRESET)"): Promise<void> {
  expect((await api.read(asRunOf(runId), target)).status).toBe(200);
  await turnEnds(runId, "error", { errorClass: "unknown", reason, session: "session-1" });
}

/** Stores `count` messages from the owner in the conversation without asking for a pass. */
async function ownerWrites(conversationId: string, count: number, kind: "chat" | "event"): Promise<void> {
  await database.db.transaction(async (tx) => {
    for (let index = 0; index < count; index += 1) {
      await appendMessage(tx, {
        conversationId,
        senderId: workspace.ownerId,
        kind,
        content: `old ${kind} ${index + 1}`,
        countsUnread: kind === "chat",
        breaksFreshness: false,
      });
    }
  });
}

/** The direct conversation with the owner, as the agent names it. */
const ownerDm = () => `@${workspace.owner.handle}`;
const liveRuns = async () => (await allRuns()).filter((run) => run.endedAt === null);

describe("a turn that fails after the agent read what it was given (T-13)", () => {
  beforeEach(() => ready());

  it("in a Task: is done again after the wait, again after a longer one, and given up on at the limit with a word", async () => {
    const task = await give();
    const first = await runFor(task);
    await changeTask(asRunOf(first?.id ?? ""), task, { status: "in_progress" });
    await say(task.ref, "also look at the retry path");
    await readsThenFails(first?.id ?? "", task.ref);
    expect(await liveRuns()).toEqual([]);

    // Nothing new is said. Before the wait is over nothing starts; once it is, exactly one Run for the Task.
    sent = [];
    advance(14_999);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    advance(2);
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const second = await runFor(task);
    expect(await liveRuns()).toMatchObject([{ id: second?.id, taskId: task.id, status: "starting" }]);
    expect(starts()).toEqual([
      expect.objectContaining({ run_id: second?.id, resume: "session-1", task_ref: task.ref }),
    ]);
    const text = deliveries().at(-1)?.text ?? "";
    expect(text).toContain(
      `The last turn you were given ${task.ref} in ended before it finished (unknown: API Error: Connection dropped (ECONNRESET)).`,
    );
    expect(text).toContain("also look at the retry path");

    // It reads again and fails again: the wait doubles, and it is still done again.
    await readsThenFails(second?.id ?? "", task.ref);
    sent = [];
    advance(29_999);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    advance(2);
    await orchestrator.reconcile();
    const third = await runFor(task);
    expect(third?.id).not.toBe(second?.id);
    expect(starts()).toHaveLength(1);

    // The third failure in a row is the limit here: Pier says so and stops.
    await readsThenFails(third?.id ?? "", task.ref);
    const workroom = await messagesOf(database.db, task.workroom_conversation_id);
    expect(workroom.at(-1)?.content).toMatch(/^Run failed 3 times in a row, so Pier stopped\. .* The messages up to \[\d+\] here are not retried\.$/);
    sent = [];
    advance(60 * MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    expect(await liveRuns()).toEqual([]);
  });

  it("in a Task: not for its old assignee once the Task goes to someone else during the wait", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);

    await changeTask(workspace.owner, task, { assignee: other.handle });
    advance(MINUTE);
    await orchestrator.reconcile();

    const mine = (await liveRuns()).filter((candidate) => candidate.agentId === workspace.agentId);
    expect(mine).toEqual([]);
    expect((await runsFor(task)).filter((candidate) => candidate.agentId === workspace.agentId).map((r) => r.retryThrough)).toEqual([null]);
    // Given back, the agent hears of that, and not of the turn that failed before.
    sent = [];
    await changeTask(workspace.owner, task, { assignee: agentHandle() });
    expect(deliveries().at(-1)?.text).not.toContain("ended before it finished");
  });

  it("in a Task: not once the Task is done, canceled or waiting on someone during the wait", async () => {
    await database.db.update(runners).set({ config: { task_slots: 5 } }).where(eq(runners.id, workspace.runnerId));
    const tasks = [await give(), await give({ title: "Two" }), await give({ title: "Three" })];
    for (const task of tasks) {
      const run = await runFor(task);
      await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
      await readsThenFails(run?.id ?? "", task.ref);
    }
    const [closed, canceled, onHold] = tasks as [TaskDto, TaskDto, TaskDto];
    await changeTask(workspace.owner, closed, { status: "done" });
    await changeTask(workspace.owner, canceled, { status: "canceled" });
    await changeTask(workspace.owner, onHold, { status: "waiting", waiting_on: "external" });
    sent = [];
    advance(10 * MINUTE);
    await orchestrator.reconcile();

    expect(starts()).toEqual([]);
    expect(await liveRuns()).toEqual([]);
  });

  it("in a direct conversation: done again after the wait, twice, and given up on at the limit", async () => {
    await say(mention, "please check the deploy");
    const runIds: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const run = (await liveRuns())[0];
      expect(run, `attempt ${attempt + 1}`).toMatchObject({ taskId: null, status: "starting" });
      if (attempt > 0) expect(deliveries().at(-1)?.text).toContain("please check the deploy");
      runIds.push(run?.id ?? "");
      sent = [];
      await readsThenFails(run?.id ?? "", ownerDm());
      advance(15_000 * 2 ** attempt - 1);
      await orchestrator.reconcile();
      if (attempt < 2) expect(starts()).toEqual([]);
      advance(2);
      await orchestrator.reconcile();
    }
    expect(new Set(runIds).size).toBe(3);
    // Given up after the third: nothing more starts, and the conversation was told.
    expect(await liveRuns()).toEqual([]);
    const dm = (await allRuns())[0]?.targetConversationId ?? "";
    expect((await messagesOf(database.db, dm)).at(-1)?.content).toContain("so Pier stopped.");
    advance(60 * MINUTE);
    await orchestrator.reconcile();
    expect(await liveRuns()).toEqual([]);
  });

  it("gives the failed turn's request again when the first delivery skipped a long stretch that wakes nobody", async () => {
    await say(mention, "seed message");
    const run = (await liveRuns())[0];
    await turnEnds(run?.id ?? "", "ok");
    await ownerWrites(run?.targetConversationId ?? "", 200, "event");
    await say(mention, "Please answer the actual question.");
    expect(deliveries().at(-1)?.text).toContain("Please answer the actual question.");
    await readsThenFails(run?.id ?? "", ownerDm());

    sent = [];
    advance(15_000);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    const again = deliveries().at(-1);
    expect(again?.text).toContain("ended before it finished");
    expect(again?.text).toContain("Please answer the actual question.");
    expect(again?.delivery_seq).toBe(202);
  });

  it("gives the failed turn's request again when the agent had read further than it was ever given", async () => {
    await say(mention, "seed message");
    const seed = (await liveRuns())[0];
    await turnEnds(seed?.id ?? "", "ok");
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: seed?.id ?? "", reason: "idle", usage: NO_USAGE });
    // The agent reads a long conversation for itself, beyond what it was ever given.
    await ownerWrites(seed?.targetConversationId ?? "", 250, "chat");
    await database.db
      .update(readStates)
      .set({ lastReadSeq: 251 })
      .where(and(eq(readStates.actorId, workspace.agentId), eq(readStates.targetId, seed?.targetConversationId ?? "")));
    expect((await readStatesOf(database.db, workspace.agentId))[0]).toMatchObject({ lastReadSeq: 251, lastDeliveredSeq: 1 });
    await say(mention, "The real request.");
    const run = (await liveRuns())[0];
    expect(deliveries().at(-1)?.delivery_seq).toBe(252);
    await readsThenFails(run?.id ?? "", ownerDm());

    sent = [];
    advance(15_000);
    await orchestrator.reconcile();
    const again = deliveries().at(-1);
    expect(again?.text).toContain("The real request.");
    expect(again?.text).not.toContain("old chat 1\n");
    expect(again?.delivery_seq).toBe(252);
  });

  it("in a Task: not when the Task is set waiting and back to work between two passes", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);
    await orchestrator.reconcile();
    // Two changes with no pass between them: what the pass sees looks as if nothing happened.
    const withoutWake = apiClient(createApp({ db: database.db, isDraining: () => false }));
    for (const body of [{ status: "waiting", waiting_on: "external" }, { status: "in_progress" }]) {
      expect((await withoutWake.updateTask(workspace.owner, task.ref, body)).status).toBe(200);
    }

    sent = [];
    advance(15_000);
    await orchestrator.reconcile();
    // Woken by the change back to work, not by the turn that failed before it.
    expect(starts()).toHaveLength(1);
    expect(deliveries().at(-1)?.text).not.toContain("ended before it finished");
  });

  it("in a Task: not when the Task goes to someone else and comes back between two passes", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);
    await orchestrator.reconcile();
    const withoutWake = apiClient(createApp({ db: database.db, isDraining: () => false }));
    for (const assignee of [other.handle, agentHandle()]) {
      expect((await withoutWake.updateTask(workspace.owner, task.ref, { assignee })).status).toBe(200);
    }

    sent = [];
    advance(15_000);
    await orchestrator.reconcile();
    expect(deliveries().filter((frame) => frame.text.includes("ended before it finished"))).toEqual([]);
  });

  it("in a Task: not when the Task is set waiting after the pass found the turn and before it starts a Run", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);
    await orchestrator.reconcile();

    const findNeeds = wake.findNeeds;
    const withoutWake = apiClient(createApp({ db: database.db, isDraining: () => false }));
    const spy = vi.spyOn(wake, "findNeeds").mockImplementationOnce(async (...args) => {
      const found = await findNeeds(...args);
      expect(found.some((need) => need.taskId === task.id && need.retry !== undefined)).toBe(true);
      // A person's change commits after the pass found the turn and before it starts a Run for it.
      expect((await withoutWake.updateTask(workspace.owner, task.ref, { status: "waiting", waiting_on: "external" })).status).toBe(200);
      return found;
    });
    try {
      sent = [];
      advance(15_000);
      await orchestrator.reconcile();
      expect(starts()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("settles once a turn there ends well: nothing is done again afterwards", async () => {
    await say(mention, "please check the deploy");
    await readsThenFails((await liveRuns())[0]?.id ?? "", ownerDm());
    advance(15_001);
    await orchestrator.reconcile();
    const retry = (await liveRuns())[0];
    await turnEnds(retry?.id ?? "", "ok");
    // The daemon stops it of its own accord, as after the idle limit.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: retry?.id ?? "", reason: "idle", usage: NO_USAGE });
    sent = [];
    advance(60 * MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
  });

  it("is done again also when its daemon lost it, without a wait", async () => {
    await say(mention, "please check the deploy");
    const run = (await liveRuns())[0];
    expect((await api.read(asRunOf(run?.id ?? ""), ownerDm())).status).toBe(200);
    sent = [];
    await ready([]);
    await orchestrator.reconcile();
    const next = (await liveRuns())[0];
    expect(next?.id).not.toBe(run?.id);
    expect(deliveries().at(-1)?.text).toContain("ended before it finished (its daemon restarted)");
  });
});

const exits = (runId: string) =>
  turnEnds(runId, "error", { errorClass: "runtime_exited", reason: "The runtime's process ended before the turn did." });
/** What the conversation was told of failed Runs. */
const failuresTold = async (conversationId: string) =>
  (await messagesOf(database.db, conversationId)).map((message) => message.content).filter((content) => content.startsWith("Run failed"));
const onlyLiveRunId = async () => (await liveRuns())[0]?.id ?? "";
/** How long the Run that failed last waits to be done again, in ms. */
const waitOfLastFailure = async () => ((await allRuns()).at(-1)?.retryAt?.getTime() ?? 0) - now.getTime();
const liveRunFor = async (task: TaskDto) => (await liveRuns()).find((run) => run.taskId === task.id);
/** A Task its agent claimed, with its Run at work. */
async function inProgress(title: string): Promise<TaskDto> {
  const task = await give({ title });
  return changeTask(asRunOf((await runFor(task))?.id ?? ""), task, { status: "in_progress" });
}
/**
 * Fails the Run `current` finds as often as Pier starts one anew, `limit` times at most. Says after how many seconds each
 * next one started, looking every 5 seconds for at most ten minutes.
 */
async function failsEachTime(current: () => Promise<{ readonly id: string } | undefined>, fail: (runId: string) => Promise<unknown> = exits, limit = 12): Promise<number[]> {
  const started: number[] = [];
  let run = await current();
  expect(run).toBeDefined();
  for (let attempt = 0; attempt < limit && run !== undefined; attempt += 1) {
    await fail(run.id);
    run = undefined;
    for (let waited = 0; waited <= 600 && run === undefined; waited += 5) {
      if (waited > 0) advance(5_000);
      await orchestrator.reconcile();
      run = await current();
      if (run !== undefined) started.push(waited);
    }
  }
  return started;
}

describe("failures, counted where they happen (T-1076)", () => {
  beforeEach(async () => {
    build({ giveUpAfterFailures: 5 });
    await database.db.update(runners).set({ config: { task_slots: 12 } }).where(eq(runners.id, workspace.runnerId));
    await ready();
  });

  it("does again every one of ten turns cut short at the same moment, after one wait, with nobody saying anything", async () => {
    const tasks: TaskDto[] = [];
    for (let n = 1; n <= 10; n += 1) tasks.push(await inProgress(`Task ${n}`));
    const cut = await liveRuns();
    expect(cut).toHaveLength(10);

    for (const run of cut) {
      await exits(run.id);
      advance(150);
    }
    expect(await liveRuns()).toEqual([]);
    for (const task of tasks) {
      expect(await failuresTold(task.workroom_conversation_id)).toEqual([
        "Run failed (runtime_exited: The runtime's process ended before the turn did.). Pier will try again in 15 s.",
      ]);
    }

    sent = [];
    advance(15_000);
    await orchestrator.reconcile();
    expect(starts().map((frame) => frame.task_ref).toSorted()).toEqual(tasks.map((task) => task.ref).toSorted());
    expect(await liveRuns()).toHaveLength(10);
  });

  it("gives up after the set number though the agent's turns elsewhere end well in between, which do not wait", async () => {
    const failing = await inProgress("Always fails");
    const well = await inProgress("Goes well");
    let said = 0;
    const started = await failsEachTime(() => liveRunFor(failing), async (runId) => {
      await exits(runId);
      said += 1;
      sent = [];
      await say(well.ref, `go on ${said}`);
      expect(deliveries().map((frame) => frame.text.includes(`go on ${said}`))).toEqual([true]);
      await turnEnds((await liveRunFor(well))?.id ?? "", "ok");
    });
    expect(started).toEqual([15, 30, 60, 120]);
    expect((await failuresTold(failing.workroom_conversation_id)).at(-1)).toContain("Run failed 5 times in a row, so Pier stopped.");
    expect(await failuresTold(well.workroom_conversation_id)).toEqual([]);
  });

  it.each([
    ["waiting", { status: "waiting", waiting_on: "external" }],
    ["done", { status: "done" }],
  ])("waits and gives up the same on what is said while the Task is %s, read or not before the turn fails", async (_status, change) => {
    for (const reads of [false, true]) {
      const task = await inProgress(`Put away, ${reads ? "read" : "not read"}`);
      await turnEnds((await liveRunFor(task))?.id ?? "", "ok");
      await changeTask(workspace.owner, task, change);
      for (const run of await liveRuns()) await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run.id, reason: "idle", usage: NO_USAGE });

      await say(task.ref, "one more question");
      const started = await failsEachTime(() => liveRunFor(task), (runId) => (reads ? readsThenFails(runId, task.ref) : exits(runId)));
      expect(started).toEqual([15, 30, 60, 120]);
      expect(await failuresTold(task.workroom_conversation_id)).toHaveLength(2);

      // Said anew, it is a new attempt, counted from the start.
      await say(task.ref, "and now?");
      await exits((await liveRunFor(task))?.id ?? "");
      expect((await failuresTold(task.workroom_conversation_id)).at(-1)).toContain("Pier will try again in 15 s.");
    }
  });

  it("does not do again the turn that closed its Task and then failed, nor once the Task is reopened", async () => {
    const task = await inProgress("Closes itself");
    const run = await liveRunFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "done", result: "All done." });
    await exits(run?.id ?? "");
    sent = [];
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);

    expect((await api.call(workspace.owner.token, "POST", `/api/tasks/${task.ref}/reopen`, { body: { note: "One more thing." } })).status).toBe(200);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    expect(deliveries().at(-1)?.text).not.toContain("ended before it finished");
  });

  it("counts neither a limit of the account's nor an earlier failure the agent has got past", async () => {
    await say(channel, `${mention} first`);
    await exits(await onlyLiveRunId());
    expect(await waitOfLastFailure()).toBe(15_000);
    advance(15_000);
    await orchestrator.reconcile();
    await limitReached(await onlyLiveRunId(), { resetsAt: new Date(now.getTime() + HOUR) });
    advance(HOUR);
    await orchestrator.reconcile();
    await exits(await onlyLiveRunId());
    // The second that counts.
    expect(await waitOfLastFailure()).toBe(30_000);

    advance(30_000);
    await orchestrator.reconcile();
    await turnEnds(await onlyLiveRunId(), "ok");
    await say(channel, `${mention} second`);
    await exits(await onlyLiveRunId());
    expect(await waitOfLastFailure()).toBe(15_000);
  });

  it("starts the count over when part of a long turn done again went well", async () => {
    await say(mention, "seed message");
    const run = (await liveRuns())[0];
    await turnEnds(run?.id ?? "", "ok");
    await ownerWrites(run?.targetConversationId ?? "", 450, "chat");
    await orchestrator.reconcile();
    await exits(run?.id ?? "");
    advance(15_000);
    await orchestrator.reconcile();
    await exits((await liveRuns())[0]?.id ?? "");
    advance(30_000);
    await orchestrator.reconcile();
    // As much as one turn is given of it; the rest comes in the next, which fails again.
    const part = (await liveRuns())[0]?.id ?? "";
    await turnEnds(part, "ok");
    await orchestrator.reconcile();
    await exits(part);
    expect(((await allRuns()).find((each) => each.id === part)?.retryAt?.getTime() ?? 0) - now.getTime()).toBe(15_000);
  });

  it("does not hold up the agent's other conversations, though they share its one Run outside Tasks", async () => {
    await say(mention, "in private");
    const dm = (await liveRuns())[0];
    await exits(dm?.id ?? "");
    await say(channel, `${mention} in the channel`);
    expect(await liveRuns()).toMatchObject([{ targetConversationId: workspace.channelId, status: "starting" }]);
    expect((await api.runs(workspace.owner)).body.queued).toMatchObject([{ reason: "backoff", conversation: { id: dm?.targetConversationId } }]);

    // Its time come, it is served once the turn in the channel ends.
    await turnEnds((await liveRuns())[0]?.id ?? "", "ok");
    advance(15_000);
    await orchestrator.reconcile();
    expect(await liveRuns()).toMatchObject([{ targetConversationId: dm?.targetConversationId, status: "starting" }]);
  });

  it.each(["a Task", "a thread", "a channel", "a direct conversation"] as const)("tells the owner when it gives up in %s, with what to do", async (kind) => {
    const [device] = await signedInDevices(database.db, workspace.ownerId, 1);
    const pushed: unknown[] = [];
    const transport: typeof fetch = async (_url, init) => {
      pushed.push(openRecord(Buffer.from(init?.body as Uint8Array), device!.curve, device!.auth));
      return new Response(null, { status: 201 });
    };
    let target: string = kind === "a direct conversation" ? mention : channel;
    if (kind === "a thread") target = `${channel}:${(await api.send(workspace.owner, channel, { content: "a topic", force: true })).body.message.conv_seq}`;
    if (kind === "a Task") target = (await give({ title: "Broken" })).ref;
    else await say(target, `${mention} please`);
    const conversationId = (await liveRuns())[0]?.targetConversationId ?? "";
    await api.call(workspace.owner.token, "POST", "/api/inbox/read", { body: {} });
    await failsEachTime(async () => (await liveRuns())[0]);

    const notice = (await messagesOf(database.db, conversationId)).at(-1)?.content ?? "";
    const begins = `Run failed 5 times in a row, so Pier stopped. Mention ${mention} here to try again.`;
    expect(notice.startsWith(`${begins} @${workspace.owner.handle}: fix the cause first, if it still stands (runtime_exited: `), notice).toBe(true);
    const entry = (await api.inbox(workspace.owner)).body.entries.find((each) => each.conversation.id === conversationId);
    expect(entry).toMatchObject({ needs_me: true });
    expect(JSON.stringify(entry)).toContain(begins);

    pushed.length = 0;
    await database.db.update(pushDeliveries).set({ dueAt: new Date(0) });
    while (await deliverNextPush(database.db, transport)) { /* drain */ }
    expect(JSON.stringify(pushed)).toContain(begins.slice(0, 80));

    // Doing as it says starts it again.
    await say(target, `${mention} again`);
    expect(await liveRuns()).toMatchObject([{ targetConversationId: conversationId }]);
  });

  it("says what to do, and names no owner, where no owner sees it", async () => {
    const other = await anotherAgent();
    await say(mention, "between agents", other);
    const run = (await liveRuns()).find((each) => each.agentId === workspace.agentId);
    await failsEachTime(async () => (await liveRuns()).find((each) => each.agentId === workspace.agentId));
    expect((await messagesOf(database.db, run?.targetConversationId ?? "")).at(-1)?.content).toContain(
      `Mention ${mention} here to try again. Fix the cause first, if it still stands (runtime_exited: `,
    );
  });
});

/** `pier watch`: of the channel by default, by the agent itself unless another caller is named. */
const watch = async (on: boolean, as: Caller = workspace.agent, target: string = channel, handle?: string) => api.watch(as, target, on, handle);
const watchFromSeq = async (agentId: string) =>
  (
    await database.db
      .select({ from: conversationMembers.watchFromSeq })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, workspace.channelId), eq(conversationMembers.actorId, agentId)))
  )[0]?.from;
const members = async () =>
  (await api.call<ChannelMembersResponse>(workspace.owner.token, "GET", `/api/channels/${channel.slice(1)}/members`)).body.members;
/** A thread under a new message of the owner's in the channel, which the agent takes part in: it was asked there and answered. */
async function threadTheAgentTakesPartIn(): Promise<string> {
  const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
  const target = `${channel}:${rootMessage.body.message.conv_seq}`;
  await say(target, `${mention} what do you think?`);
  const run = (await allRuns()).find((each) => each.agentId === workspace.agentId && each.status !== "stopped");
  await say(target, "I think it is fine", asRunOf(run?.id ?? ""));
  await turnEnds(run?.id ?? "");
  sent = [];
  return target;
}
const agentDeliveries = async () => {
  const mine = new Set((await allRuns()).filter((run) => run.agentId === workspace.agentId).map((run) => run.id));
  return deliveries().filter((frame) => frame.mode !== "notice" && mine.has(frame.run_id));
};

describe("agents that watch a channel, and the others, on standby there (T-59)", () => {
  beforeEach(() => ready());

  describe("watching", () => {
    it("wakes exactly the agents that watch the channel for a person's new message: none, one or two", async () => {
      const other = await anotherAgent();
      await say(channel, "nobody watches yet");
      expect(await allRuns()).toEqual([]);

      expect((await watch(true)).body).toEqual({ target: channel, handle: workspace.agent.handle, watching: true });
      await say(channel, "the deploy is red, can someone look?");
      const [delivery, ...more] = await agentDeliveries();
      expect(more).toEqual([]);
      expect(delivery?.text).toContain(`Woken by: a person's new message in ${channel}, which you watch. Hops since a person's message: 0 of 4.`);
      expect(delivery?.text).toContain(
        `You watch ${channel}: a person's new message here wakes you, whoever it names. On standby here: @${other.handle}; they wake here only for a mention, a Task, or a person's reply in a thread they follow.`,
      );
      expect(delivery?.text).toContain("  │ the deploy is red, can someone look?");
      expect(delivery?.text).not.toContain("nobody watches yet");
      for (const run of await allRuns()) await turnEnds(run.id);

      await watch(true, other);
      sent = [];
      await say(channel, "both of you, please");
      expect((await allRuns()).filter((run) => run.status !== "stopped").map((run) => run.agentId).toSorted()).toEqual(
        [workspace.agentId, other.id].toSorted(),
      );
      expect(deliveries().map((frame) => frame.text).filter((text) => text.includes("  │ both of you, please"))).toHaveLength(2);
    });

    it("is not woken by what an agent says in the channel, nor by a reply in a thread it does not follow", async () => {
      const other = await anotherAgent();
      await watch(true);

      await say(channel, "a report from an agent", other);
      const rootMessage = await api.send(other, channel, { content: "a topic of an agent's", force: true });
      await say(`${channel}:${rootMessage.body.message.conv_seq}`, "a person replies in its thread");

      expect((await allRuns()).filter((run) => run.agentId === workspace.agentId)).toEqual([]);
    });

    it("is woken also by a person's message that names another agent, which wakes that agent too, and once by one that names it", async () => {
      const other = await anotherAgent();
      await watch(true);

      await say(channel, `@${other.handle} could you take this?`);
      expect((await allRuns()).map((run) => run.agentId).toSorted()).toEqual([workspace.agentId, other.id].toSorted());
      const run = (await allRuns()).find((each) => each.agentId === workspace.agentId);
      await turnEnds(run?.id ?? "");
      sent = [];

      await say(channel, `${mention} and you, keep an eye on it`);
      const [delivery, ...more] = await agentDeliveries();
      expect(more).toEqual([]);
      expect(delivery?.text).toContain("Woken by: a mention.");
      expect(delivery?.text).toContain(`You watch ${channel}:`);
    });

    it("starts with what people say after it begins, and keeps where it began when asked again", async () => {
      await say(channel, "said before it watched");
      await watch(true);
      expect(await allRuns()).toEqual([]);
      expect(await watchFromSeq(workspace.agentId)).toBe(1);

      // Stored without telling the orchestrator, so that no pass looks before it is asked to watch again.
      await database.db.transaction((tx) =>
        sendMessage(tx, { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" }, channel, { content: "a new topic" }, undefined),
      );
      expect((await watch(true)).status).toBe(200);
      expect(await watchFromSeq(workspace.agentId)).toBe(1);
      await orchestrator.reconcile();

      const [delivery] = await agentDeliveries();
      expect(delivery?.text).toContain("  │ a new topic");
      expect(delivery?.text).not.toContain("said before it watched");
    });

    it("stops: then a person's new message only adds to its unread", async () => {
      await watch(true);
      expect((await watch(false)).body.watching).toBe(false);
      expect((await watch(false)).status).toBe(200);

      await say(channel, "nobody watches now");

      expect(await allRuns()).toEqual([]);
    });

    it("at work elsewhere, gets an urgent notice for a person's new topic", async () => {
      await watch(true);
      await say(mention, "work on this meanwhile");
      sent = [];

      await say(channel, "a new topic");

      expect(notices().map((frame) => [frame.urgent, frame.text])).toEqual([
        [true, `[Pier inbox notice] New message from @${workspace.owner.handle} in ${channel}: pier read '${channel}' --unread${ANSWER_OR_LEAVE}`],
      ]);
    });

    it("is changed by the agent itself or an owner, only for an agent in the channel; a person watches no channel", async () => {
      const other = await anotherAgent();
      const stranger = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));
      const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));

      const byOwner = await watch(true, workspace.owner, channel, other.handle);
      const byAgent = await watch(false, workspace.agent, channel, other.handle);
      const person = await watch(true, workspace.owner);
      const notIn = await watch(true, stranger);
      const notInByOwner = await watch(true, workspace.owner, channel, stranger.handle);
      const unseen = await watch(true, workspace.agent, `#${hidden.name}`);

      expect([byOwner.status, byAgent.status, person.status, notIn.status, notInByOwner.status, unseen.status]).toEqual([200, 403, 400, 400, 400, 404]);
      expect(byOwner.body).toEqual({ target: channel, handle: other.handle, watching: true });
      expect(await watchFromSeq(stranger.id)).toBeUndefined();
    });

    it("is listed with the channel and among its members, and leaves with the agent", async () => {
      const other = await anotherAgent();
      await watch(true);
      await database.db.update(actors).set({ description: "Keeps the runtime in shape." }).where(eq(actors.id, workspace.agentId));

      const listed = (await api.channels(workspace.owner)).body.channels.find((each) => each.id === workspace.channelId);
      expect([listed?.watching_count, listed?.standby_count]).toEqual([1, 1]);
      const byHandle = new Map((await members()).map((member) => [member.handle, member]));
      expect(byHandle.get(workspace.agent.handle)).toMatchObject({
        watching: true,
        description: "Keeps the runtime in shape.",
        runtime: "claude",
        usage_limit: null,
      });
      expect(byHandle.get(other.handle)).toMatchObject({ watching: false });
      expect(byHandle.get(workspace.owner.handle)).not.toHaveProperty("watching");

      const path = `/api/channels/${channel.slice(1)}/members`;
      expect((await api.call(workspace.owner.token, "DELETE", `${path}/${workspace.agent.handle}`)).status).toBe(200);
      expect((await api.call(workspace.owner.token, "POST", path, { body: { handles: [workspace.agent.handle] } })).status).toBe(200);
      expect(new Map((await members()).map((member) => [member.handle, member.watching])).get(workspace.agent.handle)).toBe(false);
      await say(channel, "after it came back");
      expect(await allRuns()).toEqual([]);
    });

    it("says of an agent in the channel when its account waits for a limit", async () => {
      await database.db.insert(credentialLimits).values({
        credentialKey: `${workspace.runnerId}/claude`,
        runnerId: workspace.runnerId,
        runtime: "claude",
        failure: "quota",
        reason: "You've hit your limit",
        resetReported: false,
        limitedUntil: new Date(Date.now() + 60 * MINUTE),
        strikes: 1,
        since: new Date(),
      });

      const agent = (await members()).find((member) => member.handle === workspace.agent.handle);

      expect(agent?.usage_limit).toMatchObject({ runtime: "claude", failure: "quota" });
    });
  });

  describe("on standby: following a thread", () => {
    it("is woken by a plain reply in a thread it was named in and answered, until it stops following it; a mention still wakes it", async () => {
      const thread = await threadTheAgentTakesPartIn();
      await say(thread, "a plain follow-up");
      const [followUp] = await agentDeliveries();
      expect(followUp?.text).toContain("Woken by: a reply in a thread you take part in.");
      expect(followUp?.text).not.toContain("You watch");
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      sent = [];

      expect((await watch(false, workspace.agent, thread)).body).toEqual({ target: thread, handle: workspace.agent.handle, watching: false });
      await say(thread, "said while it did not follow");
      expect(sent).toEqual([]);
      // Out of its inbox, not out of reach: reading the thread shows it.
      expect((await api.inbox(workspace.agent, "?all=true")).body.entries.find((entry) => entry.conversation.target === thread)).toBeUndefined();
      expect((await api.read(workspace.agent, thread, "?peek=true")).body.messages.map((message) => message.content)).toContain(
        "said while it did not follow",
      );

      await say(thread, `${mention} one for you`);
      const [named, ...more] = await agentDeliveries();
      expect(more).toEqual([]);
      expect(named?.text).toContain("Woken by: a mention.");
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      sent = [];

      // The mention made it follow again: the next plain reply wakes it.
      await say(thread, "and a plain one after");
      expect((await agentDeliveries()).map((frame) => frame.text).join("\n")).toContain("  │ and a plain one after");
    });

    it("following again, by the command or by writing there, is not woken for what was said meanwhile, only for what comes after", async () => {
      const thread = await threadTheAgentTakesPartIn();
      await watch(false, workspace.agent, thread);
      await say(thread, "said while it did not follow");
      expect((await watch(true, workspace.agent, thread)).body.watching).toBe(true);
      expect(sent).toEqual([]);
      await say(thread, "said after it followed again");
      const text = (await agentDeliveries()).map((frame) => frame.text).join("\n");
      expect(text).toContain("Woken by: a reply in a thread you take part in.");
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      sent = [];

      await watch(false, workspace.agent, thread);
      await say(thread, "said while it left again");
      const run = (await allRuns()).find((each) => each.agentId === workspace.agentId && each.status !== "stopped");
      await api.send(asRunOf(run?.id ?? ""), thread, { content: "I am back", force: true });
      await orchestrator.reconcile();
      expect(await agentDeliveries()).toEqual([]);
      await say(thread, "welcome back");
      expect((await agentDeliveries()).map((frame) => frame.text).join("\n")).toContain("  │ welcome back");
    });

    it("followed again by a mention, has the mention to wake it, not the replies said while it did not follow", async () => {
      const thread = await threadTheAgentTakesPartIn();
      await watch(false, workspace.agent, thread);
      // Stored without telling the orchestrator, so that what needs the agent can be looked at before a pass takes it.
      const owner = { id: workspace.ownerId, kind: "human" as const, handle: workspace.owner.handle, role: "owner" as const };
      await database.db.transaction((tx) => sendMessage(tx, owner, thread, { content: "said while it did not follow" }, undefined));
      const named = await database.db.transaction((tx) => sendMessage(tx, owner, thread, { content: `${mention} back here, please` }, undefined));

      const needs = (await wake.findNeeds(database.db, 4)).filter((need) => need.agentId === workspace.agentId);

      expect(needs.map((need) => need.causes.map((cause) => cause.convSeq))).toEqual([[named.message.conv_seq]]);
    });

    it("named in a channel's message, follows the thread made under it: the first reply wakes it before it answered", async () => {
      const rootMessage = await api.send(workspace.owner, channel, { content: `${mention} could you look at the build?`, force: true });
      await orchestrator.reconcile();
      for (const run of await allRuns()) await turnEnds(run.id);
      sent = [];

      await say(`${channel}:${rootMessage.body.message.conv_seq}`, "any news?");

      const [delivery] = await agentDeliveries();
      expect(delivery?.text).toContain("Woken by: a reply in a thread you take part in.");
      expect(delivery?.text).toContain("  │ any news?");
    });

    it("is stopped following by an owner, not by another agent; a person stops for themselves; a direct conversation has no such switch", async () => {
      const other = await anotherAgent();
      const thread = await threadTheAgentTakesPartIn();

      const byAgent = await watch(false, other, thread, workspace.agent.handle);
      const byOwner = await watch(false, workspace.owner, thread, workspace.agent.handle);
      const person = await watch(false, workspace.owner, thread);
      expect((await api.send(workspace.owner, mention, { content: "a word", force: true })).status).toBe(201);
      const direct = await watch(false, workspace.owner, mention);
      await orchestrator.reconcile();
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      sent = [];

      expect([byAgent.status, byOwner.status, person.status, direct.status]).toEqual([403, 200, 200, 400]);
      expect(byOwner.body).toEqual({ target: thread, handle: workspace.agent.handle, watching: false });
      await say(thread, "nobody follows this now");
      expect(sent).toEqual([]);
    });

    it("is changed by an owner for an agent in a private channel the owner is not in, there and in its threads", async () => {
      const room = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId]));
      const rootMessage = await api.send(workspace.agent, `#${room.name}`, { content: "a topic of its own", force: true });
      const thread = `#${room.name}:${rootMessage.body.message.conv_seq}`;

      const inChannel = await watch(true, workspace.owner, `#${room.name}`, workspace.agent.handle);
      const inThread = await watch(false, workspace.owner, thread, workspace.agent.handle);

      expect([inChannel.body, inThread.body]).toEqual([
        { target: `#${room.name}`, handle: workspace.agent.handle, watching: true },
        { target: thread, handle: workspace.agent.handle, watching: false },
      ]);
    });

    it("on standby, is still woken by a Task it is given, and by what is said in its workroom, also for a Task kept in the channel", async () => {
      const task = await give({ home: channel });
      const run = await runFor(task);
      expect(run).toBeDefined();
      await turnEnds(run?.id ?? "");
      sent = [];

      await say(task.ref, "one more thing");

      expect(deliveries().map((frame) => frame.text).join("\n")).toContain("  │ one more thing");
    });
  });
});

const received = (runId: string, messageIds: string[]) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "run:received", run_id: runId, message_ids: messageIds });
/** How each actor a message was meant for stands, as a page sees it: `handle:state`. */
async function receiptsOf(target: string, seq: number): Promise<string[]> {
  const page = await api.read(workspace.owner, target, `?peek=true&after=${seq - 1}&limit=1`);
  return (page.body.messages[0]?.receipts ?? []).map((receipt) => `${receipt.handle}:${receipt.state}`);
}
const lastSeqIn = async (conversationId: string) => (await messagesOf(database.db, conversationId)).at(-1)?.seq ?? 0;

const receiptHandles = (message: { receipts?: readonly { handle: string }[] | undefined }) => message.receipts?.map((receipt) => receipt.handle);

describe("receipts on what people write", () => {
  beforeEach(() => ready());

  it("are for those mentioned, the other person in a direct conversation and whoever has the Task, never the sender", async () => {
    const other = await anotherAgent();
    const person = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "human");
      await joinConversation(tx, workspace.channelId, actor.id);
      return actor;
    });
    const sentHere = (await api.send(workspace.owner, channel, `@${other.handle} @${person.handle} @${workspace.owner.handle} look`)).body.message;
    expect(sentHere.receipts?.map((receipt) => [receipt.handle, receipt.kind, receipt.state])).toEqual(
      [
        [other.handle, "agent", "pending"],
        [person.handle, "human", "pending"],
      ].toSorted(([a], [b]) => (a ?? "").localeCompare(b ?? "")),
    );
    expect((await api.send(workspace.owner, channel, "nobody in particular")).body.message.receipts).toBeUndefined();
    expect((await api.send(workspace.owner, mention, "hello")).body.message.receipts?.map((receipt) => receipt.handle)).toEqual([
      workspace.agent.handle,
    ]);

    const task = await give({ assignee: undefined });
    await changeTask(workspace.owner, task, { assignee: agentHandle() });
    expect((await api.send(workspace.owner, task.ref, "how is it going")).body.message.receipts?.map((receipt) => receipt.handle)).toEqual([
      workspace.agent.handle,
    ]);
    // An agent's own messages carry none.
    await orchestrator.reconcile();
    const [run] = await allRuns();
    expect((await api.send(asRunOf(run?.id ?? ""), channel, { content: `@${workspace.owner.handle} done`, force: true })).body.message.receipts).toBeUndefined();
  });

  it("are also for the agents the message wakes: one that watches the channel, one that follows the thread, once with a mention (T-929)", async () => {
    const other = await anotherAgent();
    await watch(true);

    // A new topic wakes the agent that watches the channel, not the one that is only in it.
    const topic = (await api.send(workspace.owner, channel, "a new topic")).body.message;
    expect(receiptHandles(topic)).toEqual([agentHandle()]);
    expect(receiptHandles((await api.send(workspace.owner, channel, `${mention} and you`)).body.message)).toEqual([agentHandle()]);

    await watch(false);
    const thread = `${channel}:${topic.conv_seq}`;
    expect((await watch(true, other, thread)).status).toBe(200);
    expect((await watch(false, workspace.agent, thread)).status).toBe(200);
    expect(receiptHandles((await api.send(workspace.owner, thread, "a reply")).body.message)).toEqual([other.handle]);
    expect((await api.send(workspace.owner, channel, "said to nobody")).body.message.receipts).toBeUndefined();
  });

  it("go from pending to received when the runtime takes the message, and to read when the turn ends well", async () => {
    await say(channel, `${mention} please look`);
    const seq = await lastSeqIn(workspace.channelId);
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:pending`]);

    const [run] = await allRuns();
    const [delivery] = deliveries();
    await received(run?.id ?? "", delivery?.seen.flatMap((place) => place.messages.map((message) => message.id)) ?? []);
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:received`]);
    expect(receiptsAnnounced).toEqual([workspace.channelId]);

    // A channel's messages are shown out of order, so the read cursor stays where it was; the receipt does not.
    await turnEnds(run?.id ?? "");
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:read`]);
    expect(receiptsAnnounced).toEqual([workspace.channelId, workspace.channelId]);
  });

  it("stay pending for a mention too long to show, until the agent reads it", async () => {
    await api.send(workspace.owner, channel, `${mention} first`);
    const firstSeq = await lastSeqIn(workspace.channelId);
    await say(channel, `${"a".repeat(4 * 4_001)} ${mention}`);
    const longSeq = await lastSeqIn(workspace.channelId);

    const [run] = await allRuns();
    const [delivery] = deliveries();
    expect(delivery?.text).toContain(`--after ${longSeq - 1}`);
    await received(run?.id ?? "", delivery?.seen.flatMap((place) => place.messages.map((message) => message.id)) ?? []);
    await turnEnds(run?.id ?? "");
    expect(await receiptsOf(channel, firstSeq)).toEqual([`${agentHandle()}:read`]);
    expect(await receiptsOf(channel, longSeq)).toEqual([`${agentHandle()}:pending`]);

    // As the delivery says: the page from there on, which cannot move the read cursor over the gap before it.
    const page = await api.read(asRunOf(run?.id ?? ""), channel, `?after=${longSeq - 1}`);
    expect(page.body.last_read_seq).toBe(0);
    expect(await receiptsOf(channel, longSeq)).toEqual([`${agentHandle()}:read`]);
  });

  it("count as read only what the turn that ended well was given, not a delivery that came after it", async () => {
    await say(mention, "one");
    const [run] = await allRuns();
    // A person speaks again while the turn is ending: the second delivery begins a turn of its own.
    await say(mention, "two");
    const ids = deliveries().map((frame) => frame.seen.flatMap((place) => place.messages.map((message) => message.id)));
    expect(ids).toHaveLength(2);
    await received(run?.id ?? "", ids[1] ?? []);

    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: deliveries()[0]?.delivery_seq ?? 0 });
    expect(await receiptsOf(mention, 1)).toEqual([`${agentHandle()}:read`]);
    expect(await receiptsOf(mention, 2)).toEqual([`${agentHandle()}:received`]);
  });

  it("stay received when the turn fails", async () => {
    await say(channel, `${mention} one`);
    const seq = await lastSeqIn(workspace.channelId);
    const [first] = await allRuns();
    await received(first?.id ?? "", deliveries()[0]?.seen.flatMap((place) => place.messages.map((message) => message.id)) ?? []);
    await turnEnds(first?.id ?? "", "error", { errorClass: "runtime_exited" });
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:received`]);
  });

  it("stay read when a turn fails after the agent read the message", async () => {
    const task = await give();
    await say(task.ref, "please also check the docs");
    const taskSeq = await lastSeqIn(task.workroom_conversation_id);
    const run = await runFor(task);
    expect((await api.read(asRunOf(run?.id ?? ""), task.ref, "?unread=true")).status).toBe(200);
    expect(await receiptsOf(task.ref, taskSeq)).toEqual([`${agentHandle()}:read`]);
    await turnEnds(run?.id ?? "", "error", { errorClass: "runtime_exited" });
    expect(await receiptsOf(task.ref, taskSeq)).toEqual([`${agentHandle()}:read`]);
  });

  it("keep who a message was for when the Task goes to someone else", async () => {
    const other = await anotherAgent();
    const task = await give();
    await say(task.ref, "for whoever has it now");
    const seq = await lastSeqIn(task.workroom_conversation_id);
    await changeTask(workspace.owner, task, { assignee: other.handle });
    await say(task.ref, "and this one for the new owner");

    expect(await receiptsOf(task.ref, seq)).toEqual([`${agentHandle()}:pending`]);
    expect(await receiptsOf(task.ref, await lastSeqIn(task.workroom_conversation_id))).toEqual([`${other.handle}:pending`]);
  });

  it("show a person read a message once their read cursor passes it, and say so to the pages", async () => {
    const person = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "human");
      await joinConversation(tx, workspace.channelId, actor.id);
      return actor;
    });
    await say(channel, `@${person.handle} have a look`);
    const seq = await lastSeqIn(workspace.channelId);
    expect(await receiptsOf(channel, seq)).toEqual([`${person.handle}:pending`]);

    expect((await api.markRead(person, channel, { up_to_seq: seq })).status).toBe(200);
    expect(await receiptsOf(channel, seq)).toEqual([`${person.handle}:read`]);
    expect(receiptsAnnounced).toEqual([workspace.channelId]);

    const stretch = await api.call<{ receipts: Record<string, { handle: string; state: string; at?: string }[]> }>(
      workspace.owner.token,
      "GET",
      `/api/conversations/${encodeURIComponent(channel)}/receipts?from_seq=1&to_seq=${seq}`,
    );
    expect(Object.values(stretch.body.receipts).flat()).toMatchObject([{ handle: person.handle, state: "read", at: expect.any(String) }]);
  });
});

const drain = (busy: RunnerDrainFrame["busy"]) => orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy, quiet: busy.length === 0 });
const eventsIn = async (task: TaskDto) =>
  (await database.db.select({ content: messages.content, metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, task.workroom_conversation_id)).orderBy(messages.convSeq))
    .filter((row) => row.metadata !== null && ("upgrade_notice" in row.metadata || "upgrade_cut" in row.metadata));
const announce = () => orchestrator.announceUpgradeInterrupt(workspace.runnerId, "upgrade-1", 2);
const interrupt = () => orchestrator.interruptForUpgrade(workspace.runnerId, "upgrade-1");
const lift = () => orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
const stepPath = (step: string) => `/api/runner/pause/upgrade-1/${step}`;

describe("an upgrade that may cut work short (T-737)", () => {

  it("announces a Task's turn in flight, stops it only once it is due, and hands the turn to it again once, after the pause", async () => {
    await ready();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await pause();
    expect(await announce()).toEqual({ kind: "no_report" });
    await drain([{ run_id: run?.id ?? "", why: "turn" }]);
    announced = [];

    expect(await announce()).toEqual({ kind: "announced", interrupt_at: new Date(now.getTime() + 2 * MINUTE).toISOString(), announced: [run?.id], blocking: [] });
    advance(MINUTE);
    // Asked again, the same Run keeps its first time, and is not said again.
    expect(await announce()).toMatchObject({ kind: "announced", interrupt_at: new Date(now.getTime() + MINUTE).toISOString() });
    expect((await eventsIn(task)).map((row) => row.content)).toEqual([expect.stringContaining(`if this Run of ${task.ref} is still busy at 12:02 UTC, it is stopped then`)]);
    expect(await interrupt()).toMatchObject({ kind: "blocked", blocking: [expect.stringContaining("is due at")] });
    expect((await runFor(task))?.status).not.toBe("stopped");

    advance(MINUTE);
    sent = [];
    // Those with the workroom open see the notice, and then the stop, as each is written.
    expect(announced).toEqual([task.workroom_conversation_id]);
    expect(await interrupt()).toEqual({ kind: "interrupted", stopped: [run?.id] });
    expect(announced.filter((each) => each !== "runs")).toEqual([task.workroom_conversation_id, task.workroom_conversation_id]);
    expect(stops()).toEqual([{ type: "run:stop", run_id: run?.id, reason: "ended" }]);
    expect(await runFor(task)).toMatchObject({ status: "stopped", retryThrough: expect.any(Number), failureReason: expect.stringContaining("was upgraded at 12:02 UTC") });
    // Its daemon says it stopped, as it does; nothing is said or stopped again.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "fenced" });
    expect(await interrupt()).toEqual({ kind: "interrupted", stopped: [] });
    expect(await eventsIn(task)).toHaveLength(2);
    expect((await eventsIn(task))[1]?.metadata).not.toHaveProperty("wakes_assignee");

    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    await lift();
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const handed = deliveries().filter((frame) => frame.text.includes("ended before it finished"));
    expect(handed).toHaveLength(1);
    expect(handed[0]?.text).toContain("check what it had already done");
  });

  it("stops a Run with only tasks of its own while its Task waits outside Pier, and wakes it once, still waiting", async () => {
    await ready();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "waiting", waiting_on: "external" });
    await turnEnds(run?.id ?? "", "ok", { session: "task-session" });
    await pause();
    await drain([{ run_id: run?.id ?? "", why: "background" }]);
    await announce();
    advance(2 * MINUTE);
    expect(await interrupt()).toEqual({ kind: "interrupted", stopped: [run?.id] });
    expect((await eventsIn(task))[1]).toMatchObject({ content: expect.stringContaining("tasks its runtime ran on its own were ended"), metadata: { wakes_assignee: true, self_wake: true } });

    sent = [];
    await lift();
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    expect(starts()).toMatchObject([{ resume: "task-session" }]);
    expect(deliveries().filter((frame) => frame.text.includes("tasks its runtime ran on its own were ended"))).toHaveLength(1);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "waiting", waiting_on: "external" });
  });

  it("stops a Run with only tasks of its own while its Task is in progress, and wakes it once after the pause", async () => {
    await ready();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await turnEnds(run?.id ?? "", "ok", { session: "task-session" });
    await pause();
    await drain([{ run_id: run?.id ?? "", why: "background" }]);
    await announce();
    advance(2 * MINUTE);
    expect(await interrupt()).toEqual({ kind: "interrupted", stopped: [run?.id] });
    expect((await runFor(task))?.retryThrough ?? null).toBeNull();
    expect((await eventsIn(task))[1]?.metadata).toMatchObject({ wakes_assignee: true });
    expect((await eventsIn(task))[1]?.metadata).not.toHaveProperty("self_wake");

    sent = [];
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    await lift();
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    expect(starts()).toMatchObject([{ resume: "task-session" }]);
    expect(deliveries().filter((frame) => frame.text.includes("tasks its runtime ran on its own were ended"))).toHaveLength(1);
    expect(deliveries().filter((frame) => frame.text.includes("ended before it finished"))).toEqual([]);
  });

  it("stops no turn in flight whose Task its own Run handed to someone else: it would not be handed back", async () => {
    await ready();
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await pause();
    await drain([{ run_id: run?.id ?? "", why: "turn" }]);
    await announce();
    // As its own Run handing it over leaves that Run going (updateTask.ts).
    await database.db.update(taskRows).set({ assigneeId: other.id }).where(eq(taskRows.id, task.id));
    advance(2 * MINUTE);
    expect(await interrupt()).toMatchObject({ kind: "blocked", blocking: [expect.stringContaining("was handed to someone else")] });
    expect((await runsFor(task)).find((each) => each.id === run?.id)?.status).not.toBe("stopped");
  });

  it("stops the Runs of several Tasks together, in one go", async () => {
    await ready();
    const first = await give();
    const second = await give();
    const pair = [await runFor(first), await runFor(second)];
    await changeTask(asRunOf(pair[0]?.id ?? ""), first, { status: "in_progress" });
    await changeTask(asRunOf(pair[1]?.id ?? ""), second, { status: "in_progress" });
    await pause();
    await drain(pair.map((run) => ({ run_id: run?.id ?? "", why: "turn" as const })));
    await announce();
    advance(2 * MINUTE);
    expect(await interrupt()).toMatchObject({ kind: "interrupted", stopped: expect.arrayContaining(pair.map((run) => run?.id)) });
    expect((await eventsIn(first)).map((row) => row.content)).toEqual([expect.stringContaining("is stopped then"), expect.stringContaining("its turn is handed to it again")]);
    expect((await eventsIn(second)).map((row) => row.content)).toEqual([expect.stringContaining("is stopped then"), expect.stringContaining("its turn is handed to it again")]);
  });

  it("stops nothing while work outside a Task keeps the computer busy, nor once the upgrade lifted its pause", async () => {
    await ready();
    await say(channel, `${mention} look at this`);
    const [elsewhere] = await allRuns();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await pause();
    await drain([
      { run_id: elsewhere?.id ?? "", why: "turn" },
      { run_id: run?.id ?? "", why: "turn" },
    ]);
    expect(await announce()).toMatchObject({ announced: [run?.id], blocking: [expect.stringContaining("works outside a Task")] });
    advance(2 * MINUTE);
    expect(await interrupt()).toMatchObject({ kind: "blocked", blocking: [expect.stringContaining("works outside a Task")] });
    expect((await allRuns()).every((each) => each.status !== "stopped")).toBe(true);

    await lift();
    expect(await interrupt()).toEqual({ kind: "not_paused" });
    expect(await announce()).toEqual({ kind: "not_paused" });
    expect((await allRuns()).every((each) => each.status !== "stopped")).toBe(true);
  });

  it("lets the daemon announce and interrupt over HTTP, only under its own pause and within the limits", async () => {
    await ready();
    expect((await api.call(runnerToken(), "POST", stepPath("announce"), { body: { minutes: 2 } })).status).toBe(409);
    await pause();
    for (const minutes of [0, 11, "2"]) expect((await api.call(runnerToken(), "POST", stepPath("announce"), { body: { minutes } })).status).toBe(400);
    const early = await api.call<{ kind: string }>(runnerToken(), "POST", stepPath("announce"), { body: { minutes: 2 } });
    expect([early.status, early.body.kind]).toEqual([409, "no_report"]);
    await drain([]);
    expect((await api.call<{ kind: string }>(runnerToken(), "POST", stepPath("announce"), { body: { minutes: 2 } })).body.kind).toBe("announced");
    expect((await api.call<{ kind: string }>(runnerToken(), "POST", stepPath("interrupt"))).body).toEqual({ kind: "interrupted", stopped: [] });
    expect((await api.call(workspace.agent.token, "POST", stepPath("interrupt"))).status).not.toBe(200);
    // A Run's proxy sends the runner token too, naming the Run: no runner route is the Run's to use.
    const run = (await allRuns())[0]?.id ?? "any-run";
    const asRun = { headers: { [RUN_ID_HEADER]: run } };
    for (const [method, path] of [["GET", "/api/runner"], ["POST", "/api/runner/pause"], ["POST", stepPath("announce")], ["POST", stepPath("interrupt")], ["DELETE", "/api/runner/pause/upgrade-1"]] as const) {
      expect((await api.call(runnerToken(), method, path, method === "GET" ? asRun : { ...asRun, body: { id: "upgrade-2", minutes: 2 } })).status).toBe(401);
    }
    expect((await api.call(runnerToken(), "GET", "/api/runner")).status).toBe(200);
  });
});

const pause = (id = "upgrade-1") => orchestrator.pauseRunner(workspace.runnerId, { id, by: "upgrade", reason: "Changing to 0.2.0" });
const sentTypes = () => sent.map((frame) => frame.type);
const runnerToken = () => workspace.runnerToken;

const changeRuntime = (runtime: string, enabled: boolean, agents: string[] = [], token = workspace.owner.token) =>
  api.call(token, "PATCH", `/api/runners/${workspace.runnerId}`, {
    body: { runtime_change: { runtime, enabled, ...(enabled ? {} : { agents }) } },
  });

describe("turning off one runtime on one computer", () => {
  it("requires the owner and a current list, preserves concurrent settings, and leaves the computer available", async () => {
    await ready();
    const handles = [workspace.agent.handle];
    expect((await changeRuntime("claude", false, handles, workspace.agent.token)).status).toBe(403);
    expect((await changeRuntime("other", false)).status).toBe(400);
    expect((await changeRuntime("claude", false)).error?.message).toContain("agents on this runtime changed");
    expect(orchestrator.runtimeEnabled(workspace.runnerId, "claude")).toBe(true);

    const results = await Promise.all([
      changeRuntime("claude", false, handles),
      changeRuntime("antigravity", false),
      api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 2, idle_stop_minutes: 15 } }),
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    const list = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(list.body.runners[0]).toMatchObject({ task_slots: 2, idle_stop_minutes: 15, accepts_work: true, pause: null });
    expect(list.body.runners[0]?.disabled_runtimes?.toSorted()).toEqual(["antigravity", "claude"]);
    expect(orchestrator.runtimeEnabled(workspace.runnerId, "codex")).toBe(true);
    expect((await changeRuntime("claude", true)).status).toBe(200);
    expect(orchestrator.runtimeEnabled(workspace.runnerId, "antigravity")).toBe(false);
  });

  it("starts another runtime on the same machine while the disabled one waits", async () => {
    const other = await anotherAgent("codex");
    await ready();
    expect((await changeRuntime("claude", false, [workspace.agent.handle])).status).toBe(200);
    await say(channel, `${mention} and @${other.handle} please check`);
    expect(starts()).toMatchObject([{ runtime: "codex", agent_handle: other.handle }]);
    expect(await queued()).toMatchObject([{ reason: "runtime_disabled", runtime: "claude" }]);
  });

  it("keeps an offline choice across catalog refreshes, reconnects, a new server, and a whole-machine pause", async () => {
    expect((await changeRuntime("claude", false, [workspace.agent.handle])).status).toBe(200);
    await ready();
    await say(channel, `${mention} wait until enabled`);
    expect(await queued()).toMatchObject([{ reason: "runtime_disabled", runtime: "claude" }]);
    await database.db.update(runners).set({ runtimeModels: { claude: { status: "ok", models: [] } } }).where(eq(runners.id, workspace.runnerId));
    orchestrator.runnerDisconnected(workspace.runnerId);
    await ready();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(0);
    await orchestrator.stop();
    build();
    await ready();
    await pause();
    await orchestrator.resumeRunner(workspace.runnerId, "any");
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runtime_disabled" }]);
    expect(starts()).toHaveLength(0);
    await pause();
    expect((await changeRuntime("claude", true)).status).toBe(200);
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runner_paused" }]);
    await orchestrator.resumeRunner(workspace.runnerId, "any");
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    expect(deliveries()[0]?.text).toContain("wait until enabled");
  });

  it("lets a turn finish without steering it or sending a notice, then holds idle deliveries and new Task Runs", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const id = starts()[0]!.run_id;
    expect((await changeRuntime("claude", false, [workspace.agent.handle])).status).toBe(200);
    await say(channel, `${mention} second`);
    await say(mention, "in private");
    expect(deliveries()).toHaveLength(1);
    await turnEnds(id, "ok", { session: "first" });
    await say(channel, `${mention} third`);
    await api.createTask(workspace.owner, { title: "Wait for Claude", assignee: workspace.agent.handle });
    await orchestrator.reconcile();
    expect(stops()).toHaveLength(0);
    expect(starts()).toHaveLength(1);
    expect(deliveries()).toHaveLength(1);
    expect(await queued()).toContainEqual(expect.objectContaining({ for_task: true, reason: "runtime_disabled" }));
    expect((await changeRuntime("claude", true)).status).toBe(200);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(2);
    const resumed = deliveries().filter((delivery) => delivery.run_id === id && delivery.text.includes("second"));
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.text).toContain("third");
  });
});

describe("a paused runner", () => {

  it("is sent no work after the pause, which comes after everything sent before it, and gets the held work once lifted", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    expect(sentTypes()).toEqual(["runner:welcome", "run:start", "run:deliver"]);

    expect(await pause()).toMatchObject({ kind: "paused", pause: { id: "upgrade-1", by: "upgrade", reason: "Changing to 0.2.0" } });
    expect(sent.at(-1)).toMatchObject({ type: "runner:paused", pause: { id: "upgrade-1" } });
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    const sentBefore = sent.length;

    // Neither to the Run between turns, nor a new Run for something else, nor a notice.
    await say(channel, `${mention} second`);
    await say(mention, "in private");
    await orchestrator.reconcile();
    expect(sent.length).toBe(sentBefore);
    expect(await allRuns()).toHaveLength(1);

    expect(await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" })).toEqual({ kind: "lifted" });
    await orchestrator.reconcile();
    expect(sent[sentBefore]).toEqual({ type: "runner:resumed" });
    const second = deliveries().filter((frame) => frame.text.includes(`${mention} second`));
    expect(second).toHaveLength(1);
    expect(second[0]?.run_id).toBe(run?.id);
  });

  it("stays paused across its daemon's reconnects and the server's restarts, and is told so on each", async () => {
    await ready();
    await pause();
    orchestrator.runnerDisconnected(workspace.runnerId);
    sent = [];

    await ready();
    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [], pause: expect.objectContaining({ id: "upgrade-1" }) }]);
    await say(channel, `${mention} anyone?`);
    expect(await allRuns()).toEqual([]);

    // A new server process knows only what the database keeps.
    await orchestrator.stop();
    build();
    orchestrator.start();
    await ready();
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    expect(await allRuns()).toHaveLength(1);
  });

  it("can be paused while its daemon is away, which then learns of it when it connects", async () => {
    connected = false;
    expect(await pause()).toMatchObject({ kind: "paused" });
    connected = true;
    sent = [];
    await ready();
    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [], pause: expect.objectContaining({ id: "upgrade-1" }) }]);
  });

  it("says what waits for it waits for a pause, and whose, not for a machine gone away; one gone away while paused is offline", async () => {
    await ready();
    await pause();
    await say(channel, `${mention} first`);
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runner_paused", paused_by: "upgrade", conversation: { target: channel } }]);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.pauseRunner(workspace.runnerId, { id: "owner-1", by: "owner", reason: "" });
    await say(channel, `${mention} second`);
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runner_paused", paused_by: "owner" }]);

    orchestrator.runnerDisconnected(workspace.runnerId);
    await say(channel, `${mention} third`);
    await orchestrator.reconcile();
    const [waiting] = await queued();
    expect(waiting).toMatchObject({ reason: "runner_offline" });
    expect(waiting).not.toHaveProperty("paused_by");
  });

  it("is seen again when its daemon connects while paused, as a deployment's check of reconnected runners reads it", async () => {
    await ready();
    await pause();
    const lastSeen = async () =>
      (await database.db.select({ at: runners.lastSeenAt }).from(runners).where(eq(runners.id, workspace.runnerId)))[0]?.at?.getTime() ?? 0;
    const before = await lastSeen();
    orchestrator.runnerDisconnected(workspace.runnerId);
    now = new Date(now.getTime() + 60_000);
    await ready();
    expect(await lastSeen()).toBeGreaterThan(before);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
  });

  it("keeps what its daemon says it drains for, for the pause it is under only, and forgets it once lifted", async () => {
    await ready();
    const drainShown = async () => (await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners")).body.runners[0]?.drain;
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy: [{ run_id: "r-1", why: "turn" }], quiet: false });
    expect(orchestrator.drainOf(workspace.runnerId)).toBeUndefined();

    await pause();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-0", busy: [{ run_id: "r-1", why: "turn" }], quiet: false });
    expect(await drainShown()).toBeUndefined();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy: [{ run_id: "r-2", why: "background" }], quiet: false });
    expect(await drainShown()).toEqual({ busy: [{ run_id: "r-2", why: "background" }], quiet: false, reported_at: now.toISOString() });

    // A new connection says it again; until then nothing is shown.
    orchestrator.runnerDisconnected(workspace.runnerId);
    await ready();
    expect(await drainShown()).toBeUndefined();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy: [], quiet: true });
    expect(await drainShown()).toMatchObject({ busy: [], quiet: true });

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    expect(await drainShown()).toBeUndefined();
  });

  it("is lifted only by naming its pause, and an owner lifts any", async () => {
    await ready();
    await orchestrator.pauseRunner(workspace.runnerId, { id: "owner-1", by: "owner", reason: "" });

    // Another pause does not take its place, and the same one asked again is the same.
    expect(await pause()).toMatchObject({ kind: "paused_by_another", pause: { id: "owner-1", by: "owner" } });
    expect(await orchestrator.pauseRunner(workspace.runnerId, { id: "owner-1", by: "owner", reason: "" })).toMatchObject({ kind: "paused" });
    // A daemon's upgrade cannot lift an owner's pause, even by its id.
    expect(await orchestrator.resumeRunner(workspace.runnerId, { id: "owner-1", by: "upgrade" })).toMatchObject({ kind: "paused_by_another" });
    expect(await orchestrator.resumeRunner(workspace.runnerId, "any")).toEqual({ kind: "lifted" });
    expect(await orchestrator.resumeRunner(workspace.runnerId, "any")).toEqual({ kind: "not_paused" });
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(true);
  });

  it("ends a Run its daemon stops at rest for an upgrade, and gives what came meanwhile to a new Run once lifted, which resumes the session", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    await pause();
    await say(channel, `${mention} second`);

    // `pier daemon upgrade` waits for the server to hold nothing of the daemon's open before it stops it.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "requested" });
    expect((await allRuns()).map((each) => each.status)).toEqual(["stopped"]);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const fresh = (await allRuns()).filter((each) => each.id !== run?.id);
    expect(fresh.map((each) => each.status)).toEqual(["starting"]);
    expect(starts().at(-1)).toMatchObject({ run_id: fresh[0]?.id, resume: "session-1" });
    expect(deliveries().filter((frame) => frame.text.includes(`${mention} second`))).toHaveLength(1);
  });

  it("hands what a lost delivery carried to a new Run once lifted, and to it alone", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    const through = deliveries()[0]?.delivery_seq as number;
    // The delivery goes out as the connection is lost, and the upgrade pauses the runner meanwhile.
    connected = false;
    await say(channel, `${mention} second`);
    orchestrator.runnerDisconnected(workspace.runnerId);
    await pause();
    connected = true;
    sent = [];
    advance(MINUTE);

    await ready([run?.id ?? ""], { [run?.id ?? ""]: through });
    await orchestrator.reconcile();
    expect((await allRuns()).map((each) => each.status)).toEqual(["failed"]);
    expect(starts()).toEqual([]);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const all = await allRuns();
    expect(all.map((each) => each.status)).toEqual(["failed", "starting"]);
    expect(starts()).toMatchObject([{ run_id: all[1]?.id, resume: "session-1" }]);
    expect(deliveries().filter((frame) => frame.text.includes(`${mention} second`))).toHaveLength(1);
  });
});

describe("a runner's daemon as it says what it is", () => {
  it("is given work again after it reconnects from shutting down, as daemons from before pauses expect", async () => {
    await ready();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:draining" });
    await say(channel, `${mention} one`);
    expect(await allRuns()).toEqual([]);
    orchestrator.runnerDisconnected(workspace.runnerId);

    await ready();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
  });

  it("stays gone when its daemon disconnects while the server records that it is ready", async () => {
    // The database answers the readiness update only once the daemon has gone.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: updating, resolve: reached } = Promise.withResolvers<void>();
    const db = database.db;
    const slow = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "update") return Reflect.get(target, key, receiver) as unknown;
        return (table: typeof runners) => {
          if (table !== runners) return target.update(table);
          return {
            set: (values: Parameters<ReturnType<typeof db.update<typeof runners>>["set"]>[0]) => ({
              where: (where: Parameters<ReturnType<ReturnType<typeof db.update<typeof runners>>["set"]>["where"]>[0]) => ({
                returning: async (columns: typeof pauseColumns) => {
                  reached();
                  await held;
                  return target.update(table).set(values).where(where).returning(columns);
                },
              }),
            }),
          };
        };
      },
    });
    await orchestrator.stop();
    orchestrator = createOrchestrator({ db: slow, send: () => true, config: { now: () => now } });

    const readying = orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
    await updating;
    orchestrator.runnerDisconnected(workspace.runnerId);
    release();
    await readying;

    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    await say(channel, `${mention} anyone?`);
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);
  });

  it("is given no work when it speaks no protocol version of the server's", async () => {
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "9.0.0", active_run_ids: [], protocols: [99] });
    await say(channel, `${mention} one`);
    expect(await allRuns()).toEqual([]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    const listed = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(listed.body.runners[0]).toMatchObject({ version: "9.0.0", speaks: false, accepts_work: false, pause: null });

    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "0.2.0", active_run_ids: [], protocols: [1, 99] });
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
  });

  it("is kept as it last said, version and commit", async () => {
    const sha = "a".repeat(40);
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "0.2.0+aaaaaaaaaaaa", active_run_ids: [], build_sha: sha });
    const listed = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(listed.body.runners[0]).toMatchObject({ version: "0.2.0+aaaaaaaaaaaa", build_sha: sha, speaks: true, accepts_work: true });

    // A daemon from before this says neither commit nor protocols: it speaks the first.
    await ready();
    const again = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(again.body.runners[0]).toMatchObject({ version: "test", build_sha: null, speaks: true });
  });
});

describe("pausing over HTTP", () => {

  it("lets a runner's daemon read what the server knows of it, by its runner token alone", async () => {
    await ready();
    await say(channel, `${mention} hello`);
    const read = await api.call<RunnerSelfResponse>(runnerToken(), "GET", "/api/runner");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      runner: { id: workspace.runnerId, online: true, accepts_work: true, pause: null },
      server_protocols: [1],
      in_flight: { side_questions: 0, limit_resets: 0 },
      runs: [{ agent: workspace.agent.handle, at_work: true, task: null, conversation_id: workspace.channelId }],
    });
    // An actor's token is not a runner's.
    expect((await api.call(workspace.owner.token, "GET", "/api/runner")).status).toBe(401);
    expect((await api.call(undefined, "GET", "/api/runner")).status).toBe(401);
  });

  it("lets the daemon pause its runner under a name of its own, and lift that pause alone", async () => {
    await ready();
    expect((await api.call(runnerToken(), "POST", "/api/runner/pause", { body: { reason: "no name" } })).status).toBe(400);
    const paused = await api.call<RunnerPauseResponse>(runnerToken(), "POST", "/api/runner/pause", { body: { id: "upgrade-7", reason: "to 0.2.0" } });
    expect(paused.status).toBe(200);
    expect(paused.body.pause).toMatchObject({ id: "upgrade-7", by: "upgrade", reason: "to 0.2.0" });
    expect(sent.at(-1)).toMatchObject({ type: "runner:paused" });
    expect((await api.call<RunnerSelfResponse>(runnerToken(), "GET", "/api/runner")).body.runner).toMatchObject({ accepts_work: false, pause: { id: "upgrade-7" } });

    const other = await api.call(runnerToken(), "DELETE", "/api/runner/pause/upgrade-8");
    expect(other.status).toBe(409);
    expect(other.error?.code).toBe("RUNNER_PAUSED");
    const lifted = await api.call<RunnerResumeResponse>(runnerToken(), "DELETE", "/api/runner/pause/upgrade-7");
    expect(lifted.body).toEqual({ lifted: true });
    expect((await api.call<RunnerResumeResponse>(runnerToken(), "DELETE", "/api/runner/pause/upgrade-7")).body).toEqual({ lifted: false });
  });

  it("lets an owner pause a computer and lift any pause, and nobody else", async () => {
    await ready();
    const path = `/api/runners/${workspace.runnerId}/pause`;
    expect((await api.call(workspace.agent.token, "POST", path, { body: {} })).status).toBe(403);
    expect((await api.call(runnerToken(), "POST", "/api/runner/pause", { body: { id: "upgrade-1" } })).status).toBe(200);
    // Held by the upgrade: the owner's own pause is refused, and lifting takes the upgrade's away.
    expect((await api.call(workspace.owner.token, "POST", path, { body: {} })).status).toBe(409);
    expect((await api.call(workspace.agent.token, "DELETE", path)).status).toBe(403);
    expect((await api.call<RunnerResumeResponse>(workspace.owner.token, "DELETE", path)).body).toEqual({ lifted: true });

    const mine = await api.call<RunnerPauseResponse>(workspace.owner.token, "POST", path, { body: { reason: "keeping it quiet" } });
    expect(mine.body.pause).toMatchObject({ by: "owner", reason: "keeping it quiet" });
    expect((await api.call(runnerToken(), "DELETE", `/api/runner/pause/${mine.body.pause.id}`)).status).toBe(409);
    expect((await api.call(workspace.owner.token, "POST", "/api/runners/not-an-id/pause", { body: {} })).status).toBe(404);
  });

  it("pauses and resumes the connected runner when an owner writes its id in capitals", async () => {
    await ready();
    const path = `/api/runners/${workspace.runnerId.toUpperCase()}/pause`;
    expect((await api.call(workspace.owner.token, "POST", path, { body: {} })).status).toBe(200);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    expect(sent.at(-1)).toMatchObject({ type: "runner:paused" });
    expect((await api.call<RunnerResumeResponse>(workspace.owner.token, "DELETE", path)).body).toEqual({ lifted: true });
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "runner:resumed" });
  });
});

/** A daemon that heeds `fresh_session`, unless told it is older. */
const readyAs = (features: string[] = [FRESH_SESSION_FEATURE]) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [], features });

/** A wake of the agent's own in the workroom that comes due now: `pier wake --every 1h`, or `--in` without `every`. */
const comesDue = async (task: TaskDto, every: string | null = "1h"): Promise<void> => {
  await database.db.insert(wakes).values({
    agentId: workspace.agentId,
    conversationId: task.workroom_conversation_id,
    dueAt: now,
    reason: "look for a new release; with none, end",
    every,
    wakeDepth: 1,
    setSeq: 0,
  });
};

/** What the Task's pull request did while it waited: an own wake that names no wake (tasks/prWatch.ts). */
const prResult = (task: TaskDto) =>
  database.db.transaction((tx) =>
    appendMessage(tx, {
      conversationId: task.workroom_conversation_id,
      senderId: workspace.agentId,
      kind: "event",
      content: "PR #3 was merged",
      metadata: { by_server: true, ...wake.SELF_WAKE },
      wakeDepth: 1,
      countsUnread: false,
      breaksFreshness: false,
    }),
  );

/** The agent's Task, its Run's first turn ended with this context, and the Run left idle. */
async function idleWith(tokens: number | null): Promise<{ task: TaskDto; runId: string }> {
  const task = await give();
  const run = await runFor(task);
  await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens, endedAt: now } });
  sent = [];
  return { task, runId: run?.id ?? "" };
}

/** Context sizes over and under the floor of `DEFAULT_FRESH_SESSION_POLICY`. */
const WAKE_LARGE = 200_000;
const WAKE_SMALL = 50_000;

/** The agent's Task, its Run left idle with a large context and then stopped; within the hour, `setUp` wakes it there again. */
async function nextRunAfter(setUp: (task: TaskDto) => Promise<unknown>) {
  await readyAs();
  const { task, runId } = await idleWith(WAKE_LARGE);
  await stoppedIdle(runId);
  // Well within the hour after which a large session is not resumed anyway.
  advance(30 * MINUTE);
  await setUp(task);
  await orchestrator.reconcile();
  return nextStart((await runFor(task))?.id ?? "");
}

describe("a session given only the agent's own wakes with a rule (T-629)", () => {
  describe("in an idle Run", () => {
    it("is given in a new session asked of the daemon, shown how the Task stands", async () => {
      await readyAs();
      const { task, runId } = await idleWith(WAKE_LARGE);
      await comesDue(task);
      const log = vi.spyOn(console, "info").mockImplementation(() => undefined);

      await orchestrator.reconcile();

      expect(deliveries()).toMatchObject([{ run_id: runId, fresh_session: true, text: expect.stringContaining("<pier-task") }]);
      expect(stops()).toEqual([]);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/a new session asked of Run .*: woken only by its own --every wake, context 200000 tokens/));
      log.mockRestore();
    });

    it.each([
      { what: "a small context", tokens: WAKE_SMALL, setUp: (task: TaskDto) => comesDue(task) },
      { what: "a context of unknown size", tokens: null, setUp: (task: TaskDto) => comesDue(task) },
      { what: "a wake that comes due once", tokens: WAKE_LARGE, setUp: (task: TaskDto) => comesDue(task, null) },
      { what: "what a pull request did", tokens: WAKE_LARGE, setUp: (task: TaskDto) => prResult(task) },
      {
        what: "a person's message beside the wake",
        tokens: WAKE_LARGE,
        setUp: async (task: TaskDto) => {
          await comesDue(task);
          await api.send(workspace.owner, task.ref, { content: "and look at the logs", force: true });
        },
      },
      {
        what: "a wake that comes due once beside the one with a rule",
        tokens: WAKE_LARGE,
        setUp: async (task: TaskDto) => {
          await comesDue(task);
          await comesDue(task, null);
        },
      },
    ])("goes on in the same session with $what", async ({ tokens, setUp }) => {
      await readyAs();
      const { task, runId } = await idleWith(tokens);
      await setUp(task);

      await orchestrator.reconcile();

      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.run_id).toBe(runId);
      expect(deliveries()[0]?.fresh_session).toBeUndefined();
      expect(deliveries()[0]?.text).not.toContain("<pier-task");
    });

    it("goes on in the same session on a daemon that does not heed fresh_session", async () => {
      await readyAs([]);
      const { task } = await idleWith(WAKE_LARGE);
      await comesDue(task);

      await orchestrator.reconcile();

      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.fresh_session).toBeUndefined();
    });
  });

  describe("after its Run ended, within the hour", () => {
    it("starts anew with only a wake with a rule", async () => {
      const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
      expect(await nextRunAfter((task) => comesDue(task))).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/fresh session instead of resuming the-session: woken only by its own --every wake, context 200000 tokens >= 128000/));
      log.mockRestore();
    });

    it.each([
      { what: "a wake that comes due once", setUp: (task: TaskDto) => comesDue(task, null) },
      { what: "what a pull request did", setUp: (task: TaskDto) => prResult(task) },
      {
        what: "a person's message beside the wake",
        setUp: async (task: TaskDto) => {
          await comesDue(task);
          await api.send(workspace.owner, task.ref, { content: "and look at the logs", force: true });
        },
      },
    ])("resumes with $what", async ({ setUp }) => {
      expect(await nextRunAfter(setUp)).toEqual({ resume: "the-session", sessionStart: "resumed" });
    });
  });
});
