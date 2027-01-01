// What wakes an agent, and the Runs that come of it. How Runs fail, Tasks and runners have files of their own
// (orchestrator*.test.ts): one file runs on one worker, and together they held up the unit tests (T-1603).

import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  READ_AT_HEADER,
  RUN_ID_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  type RunDeliverFrame,
  type RunnersResponse,
} from "@pier/shared/protocol";

import { actors, conversationMembers, conversations, obligations, readStates, runners, runs } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  joinConversation,
  messagesOf,
  readStatesOf,
  seedWorkspace,
  setAgentRuntime,
} from "../db/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { CURRENT_PRICE_VERSION } from "../usage/prices.ts";
import {
  advance,
  agentDeliveries,
  ago,
  allRuns,
  announced,
  anotherAgent,
  ANSWER_OR_LEAVE,
  api,
  asRunOf,
  build,
  channel,
  database,
  deliveries,
  forgetAnnounced,
  forgetReceipts,
  forgetSent,
  mention,
  MINUTE,
  NO_USAGE,
  notices,
  now,
  orchestrator,
  queued,
  ready,
  receiptsAnnounced,
  say,
  sent,
  setConnected,
  starts,
  stops,
  threadTheAgentTakesPartIn,
  turnEnds,
  useOrchestrator,
  watch,
  workspace,
} from "./orchestratorTesting.ts";

useOrchestrator();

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
    expect(run?.leaseExpiresAt).toEqual(new Date(now.getTime() + 30 * MINUTE));
    expect(sent).toEqual([
      { type: "runner:welcome", live_run_ids: [], idle_report_ms: 120_000 },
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
    forgetSent();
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
    forgetSent();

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
    forgetSent();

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
    forgetSent();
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
    forgetSent();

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
    forgetSent();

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
    forgetSent();

    // Told of it, it reads the thread, says nothing there, and its turn ends.
    const page = await api.read(asRunOf(review?.id ?? ""), thread, "?unread=true");
    expect(page.body.messages.at(-1)?.content).toBe("any news here?");
    await turnEnds(review?.id ?? "");
    await orchestrator.reconcile();

    const there = (await allRuns()).find((run) => run.status !== "stopped");
    expect(there?.targetConversationId).toBe(page.body.conversation.id);
    expect(there?.wakeDepth).toBe(0);
    expect((await agentDeliveries()).map((frame) => frame.text)).toEqual([expect.stringContaining("  │ any news here?")]);
    forgetSent();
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
    forgetReceipts();
    const answered = await api.send(asRunOf(review?.id ?? ""), thread, "None yet.", { [SEEN_UP_TO_SEQ_HEADER]: String(through), [SEEN_MESSAGE_IDS_HEADER]: "" });
    expect(answered.status).toBe(201);
    expect(receiptsAnnounced).toContain(page.body.conversation.id);
    forgetSent();

    await turnEnds(review?.id ?? "");
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
  });

  it("nothing a person's comment on its Doc asked that it answered by a comment while busy elsewhere (T-2183)", async () => {
    const { doc } = (await api.createDoc(workspace.agent, { title: "Release plan", content: "one\n\ntwo", home: null })).body;
    await say(mention, "review this");
    const review = (await allRuns()).find((run) => run.status !== "stopped");
    const asked = (await api.comment(workspace.owner, doc.ref, { body: "Why two?" })).body.comment;
    await orchestrator.reconcile();
    forgetReceipts();
    expect((await api.comment(asRunOf(review?.id ?? ""), doc.ref, { body: "One was not enough.", reply_to: asked.number })).status).toBe(201);
    expect(receiptsAnnounced).toEqual([doc.conversation_id]);
    forgetSent();

    await turnEnds(review?.id ?? "");
    await orchestrator.reconcile();
    expect(sent).toEqual([]);

    // One it has not answered still wakes it there.
    await api.comment(workspace.owner, doc.ref, { body: "And three?" });
    await orchestrator.reconcile();
    expect((await agentDeliveries()).map((frame) => frame.text)).toEqual([expect.stringContaining("And three?")]);
  });

  it("nothing in a thread it followed and can no longer see", async () => {
    await say(mention, "go");
    await turnEnds((await allRuns())[0]?.id ?? "");
    const thread = await threadTheAgentCanNoLongerSee();
    forgetSent();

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
    forgetSent();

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
    forgetSent();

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
    setConnected(false);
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
    setConnected(true);
    await ready([deepRun?.id ?? ""]);
    await orchestrator.reconcile();

    const mine = (await allRuns()).find((run) => run.agentId === workspace.agentId);
    expect(mine?.wakeDepth).toBe(0);
  });
});

const listRunners = () => api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");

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
    expect((await listRunners()).body.runners[0]).toMatchObject({ default_idle_stop_minutes: 2.5, idle_stop_minutes: value });
    expect(stops()).toHaveLength(0);
    await say(mention, "in another conversation");
    expect(starts()).toHaveLength(2);
    expect(starts()[1]?.idle_stop_minutes).toBe(value ?? undefined);
    orchestrator.runnerDisconnected(workspace.runnerId);
    expect((await listRunners()).body.runners[0]).not.toHaveProperty("default_idle_stop_minutes");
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
    setConnected(false);
    orchestrator.runnerDisconnected(workspace.runnerId);
    await say(channel, `@${second.handle} you were asked first`);
    await say(channel, `${mention} and you second`);
    setConnected(true);
    await ready();
    await orchestrator.reconcile();

    expect((await allRuns()).map((run) => run.agentId)).toEqual([second.id]);
  });
});

const waitsOf = async (handle: string) => (await queued()).filter((wake) => wake.agent_handle === handle);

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

    forgetAnnounced();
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

  it("counts a Run's slot, and shows the Run, by the runtime it was started with, whatever its agent is set to since", async () => {
    await ready();
    await database.db.update(runners).set({ config: { task_slots: 0 } }).where(eq(runners.id, workspace.runnerId));
    const onClaude = await anotherAgent();
    const onCodex = await anotherAgent("codex");
    await say(channel, `${mention} first`);
    const [holder] = await allRuns();
    await setAgentRuntime(database.db, workspace.agentId, "codex");
    advance(MINUTE);
    await say(channel, `@${onClaude.handle} @${onCodex.handle} second`);

    expect(await waitsOf(onClaude.handle)).toMatchObject([{ runtime: "claude", reason: "no_slot", held_by: [holder?.id] }]);
    const live = (await api.runs(workspace.owner)).body.runs;
    expect(live).toHaveLength(2);
    expect(live).toMatchObject([
      { id: holder?.id, runtime: "claude" },
      { agent_handle: onCodex.handle, runtime: "codex" },
    ]);

    // A Run from before its runtime was kept goes by its agent's: now it has the slot of Codex's, over what is allowed.
    await database.db.update(runs).set({ runtime: null }).where(eq(runs.id, holder?.id ?? ""));
    await orchestrator.reconcile();
    expect(await waitsOf(onClaude.handle)).toEqual([]);
    expect((await api.runs(workspace.owner)).body.runs[0]).toMatchObject({ id: holder?.id, runtime: "codex" });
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
    forgetSent();
    advance(MINUTE);

    await say(channel, `${mention} second`);

    expect(starts()).toEqual([]);
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]?.text).not.toContain("unread");
    expect(deliveries()[0]).toMatchObject({ run_id: run?.id, mode: "inline" });
    expect(deliveries()[0]?.text).toContain("second");
    expect(deliveries()[0]?.text).not.toContain("first");
    expect(await allRuns()).toMatchObject([
      { id: run?.id, status: "running", leaseExpiresAt: new Date(now.getTime() + 30 * MINUTE) },
    ]);
  });

  it("between turns, needed in another conversation: it is ended and a new Run starts there", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "");
    forgetSent();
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
    forgetSent();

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
    forgetSent();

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
    forgetSent();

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
      leaseExpiresAt: new Date(now.getTime() + 30 * MINUTE),
      endedAt: null,
    });
    expect((await allRuns())[0]?.pendingDeliveries).toEqual({});
    // Given, not read: it was shown one message out of two.
    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([
      { targetId: workspace.channelId, lastDeliveredSeq: 2, lastReadSeq: 0 },
    ]);
    forgetSent();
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
          leaseExpiresAt: new Date(now.getTime() + 30 * MINUTE),
        },
      ]);
      expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 1, lastReadSeq: 1 }]);

      // Nothing is sent a second time, and a need elsewhere does not end a Run that is in a turn.
      forgetSent();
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
      forgetSent();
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
      forgetSent();
      await orchestrator.reconcile();

      expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.text).toContain("one more thing");
      expect(deliveries()[0]?.text).not.toContain("the alpha request");
    });

    it("has that delivery's messages tried again when the process ends before any turn took it, with no turn reported begun", async () => {
      await turnEnds(runId, "error", { errorClass: "runtime_exited", deliveredThrough: first.delivery_seq as number });
      advance(15_001);
      forgetSent();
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
    forgetSent();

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
    expect(await allRuns()).toMatchObject([{ status: "running", lastEventAt: now, leaseExpiresAt: new Date(now.getTime() + 30 * MINUTE) }]);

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

describe("the session a Run continues", () => {
  beforeEach(() => ready());

  it("is the one its agent last had in that conversation, and no other conversation's", async () => {
    await say(channel, `${mention} in the channel`);
    await turnEnds((await allRuns())[0]?.id ?? "", "ok", { session: "channel-session" });
    advance(MINUTE);
    await say(mention, "in private");
    await turnEnds((await allRuns())[1]?.id ?? "", "ok", { session: "private-session" });
    forgetSent();
    advance(MINUTE);

    await say(channel, `${mention} in the channel again`);

    expect(starts()).toMatchObject([{ resume: "channel-session" }]);
    expect(starts()[0]?.run_id).toBe((await allRuns())[2]?.id);
  });

  it("is the latest of several there on this machine", async () => {
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, runtime: "claude" };
    const elsewhere = await database.db.transaction(seedWorkspace);
    await database.db.insert(runs).values([
      // Another machine's runtime keeps its own sessions.
      { ...ended, runnerId: elsewhere.runnerId, status: "stopped", runtimeSessionId: "on-another-machine", startedAt: ago(1), endedAt: ago(1) },
      // Another runtime's, from before the agent was switched back to the one it runs now.
      { ...ended, runtime: "codex", status: "stopped", runtimeSessionId: "of-another-runtime", startedAt: ago(7), endedAt: ago(5) },
      { ...ended, status: "stopped", runtimeSessionId: "the-latest", startedAt: ago(4), endedAt: ago(2) },
      { ...ended, status: "stopped", runtimeSessionId: "an-older-one", startedAt: ago(9), endedAt: ago(8) },
    ]);

    await say(channel, `${mention} once more`);

    expect(starts()).toMatchObject([{ resume: "the-latest" }]);
  });

  it("is a new one after a Run that began anew and ended before it named its session", async () => {
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, runtime: "claude" };
    await database.db.insert(runs).values([
      { ...ended, status: "stopped", runtimeSessionId: "left-behind", startedAt: ago(4), endedAt: ago(2) },
      { ...ended, status: "failed", startedAt: ago(1), endedAt: ago(1) },
    ]);

    await say(channel, `${mention} once more`);

    expect(starts()).toHaveLength(1);
    expect(starts()[0]?.resume).toBeUndefined();
  });

  it.each(["claude", "codex", "antigravity"] as const)("is the one a %s Run had before it was stopped for sitting idle", async (runtime) => {
    await database.db.update(actors).set({ runtime }).where(eq(actors.id, workspace.agentId));
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: `${runtime}-session` });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "idle" });
    forgetSent();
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
    forgetSent();
    advance(MINUTE);

    await say(channel, `${mention} on the new runtime`);
    expect(starts()).toMatchObject([{ runtime }]);
    expect(starts()[0]).not.toHaveProperty("resume");

    const [, next] = await allRuns();
    await turnEnds(next?.id ?? "", "ok", { session: `${runtime}-session` });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: next?.id ?? "", reason: "idle" });
    forgetSent();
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
    forgetSent();

    await say(mention, "in private");

    expect(starts()[0]).not.toHaveProperty("resume");
  });
});

const inboxEntry = async (query = "") => (await api.inbox(workspace.agent, query)).body.entries.find((entry) => entry.conversation.target === channel);

describe("an agent at work, told that something is new", () => {
  let run: { id: string };
  beforeEach(async () => {
    await ready();
    await say(mention, "work on this");
    run = (await allRuns())[0] as { id: string };
    forgetSent();
  });
  it("on standby, gets none for a channel's chatter, which stays unread, and one for a reply in a thread it follows", async () => {
    const rootMessage = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = `${channel}:${rootMessage.body.message.conv_seq}`;
    expect((await watch(true, workspace.agent, thread)).body).toMatchObject({ target: thread, watching: true });
    forgetSent();

    await say(channel, "lunch anyone?");
    expect(notices()).toEqual([]);
    // Unread, listed by `pier inbox --all`; owing nothing, not by its own inbox (T-1262).
    expect((await inboxEntry("?all=true"))?.unread).toBeGreaterThan(0);
    expect(await inboxEntry()).toBeUndefined();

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
    forgetSent();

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
    forgetSent();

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
    forgetSent();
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
    forgetSent();

    await say(thread, "between those who stayed");

    expect(sent).toEqual([]);
  });

  it("gets none while it waits between turns", async () => {
    await turnEnds(run.id);
    forgetSent();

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
    forgetAnnounced();

    // More for the turn it is already in: the Run is as busy as it was.
    await say(channel, `${mention} and one more thing`);
    expect(announced).toEqual([]);

    await turnEnds(run?.id ?? "");
    expect(announced).toEqual(["runs"]);

    await say(channel, `${mention} second`);
    expect(announced).toEqual(["runs", "runs"]);

    await turnEnds(run?.id ?? "");
    forgetAnnounced();
    await say(mention, "now in private");
    // The Run in the channel ended, and one started in the direct conversation.
    expect(announced).toEqual(["runs", "runs"]);
  });

  it("that a Run ended when its daemon says so, once however often it is said", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    // At rest, so that nothing is left to start another Run for.
    await turnEnds(run?.id ?? "");
    forgetAnnounced();

    for (let times = 0; times < 2; times += 1) {
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "idle" });
    }

    expect(announced).toEqual(["runs"]);
  });

  it("where Pier itself posted that a Run failed: at the first failure, and not at one it says nothing about", async () => {
    await say(channel, `${mention} first`);
    forgetAnnounced();

    await turnEnds((await allRuns()).at(-1)?.id ?? "", "error");
    expect(announced).toEqual(["runs", workspace.channelId]);

    advance(MINUTE);
    await orchestrator.reconcile();
    forgetAnnounced();
    await turnEnds((await allRuns()).at(-1)?.id ?? "", "error");
    expect(announced).toEqual(["runs"]);
  });

  it("nothing about a conversation when a Run is lost without it being held against the agent", async () => {
    await say(channel, `${mention} first`);
    forgetAnnounced();
    setConnected(false);

    await ready([]);

    expect(announced.filter((entry) => entry !== "runs")).toEqual([]);
    expect(announced[0]).toBe("runs");
  });
});

describe("when the daemon cannot be reached", () => {
  it("nothing is started or sent, and nothing is lost for it", async () => {
    await ready();
    setConnected(false);
    orchestrator.runnerDisconnected(workspace.runnerId);

    await say(channel, `${mention} are you there?`);
    expect(await allRuns()).toEqual([]);

    setConnected(true);
    await ready();
    await orchestrator.reconcile();
    expect(deliveries()[0]?.text).toContain("are you there?");
  });
});
