/**
 * `pier consult` on the server (T-1386): who may ask, which advisors answer, which earlier answer a session continues
 * from, and the one event that wakes nobody. The daemon's side, whether a session can continue, is in
 * `packages/daemon/src/panels/consultSessions.test.ts`.
 */

import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CONSULT_RUN_FEATURE,
  PANEL_RUN_FEATURE,
  type ChannelAdvisorInput,
  type PanelAnswerFrame,
  type PanelConclusionDto,
  type PanelStartFrame,
  type RuntimeCatalogDto,
  type ServerFrame,
} from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { conversations, messageReceipts, messages, panelRuns, panels, runners, runs } from "../db/schema.ts";
import { createConversation, createRealPgDatabase, seedWorkspace, startRun, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { SELF_WAKE } from "../runs/wake.ts";
import { createPanels, type Panels } from "./service.ts";

const CATALOG: Record<string, RuntimeCatalogDto> = {
  claude: {
    status: "ok",
    models: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5", default: true }],
    isolated_panel: true,
  },
  codex: {
    status: "ok",
    models: [{ id: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", default: true, effort_levels: ["low", "medium", "high"] }],
    isolated_panel: true,
  },
};

const TWO_ADVISORS: readonly ChannelAdvisorInput[] = [
  { runtime: "codex", model: "gpt-6.2-astra", effort: "high" },
  { runtime: "claude", name: "opus", model: "claude-opus-5-5" },
];

let server: RealPgDatabase;
let database: Database;
let workspace: Workspace;
let service: Panels;
let api: ApiClient;
let started: PanelStartFrame[];
let canDispatch: boolean;
let clock: Date;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  workspace = await database.db.transaction(seedWorkspace);
  await database.db.update(runners).set({ runtimeModels: CATALOG }).where(eq(runners.id, workspace.runnerId));
  clock = new Date();
  service = createPanels({
    db: database.db,
    send: (_runnerId: string, frame: ServerFrame) => {
      if (frame.type === "panel:start") started.push(frame);
      return true;
    },
    isRunnerOnline: () => true,
    acceptsWork: () => true,
    runtimeEnabled: () => canDispatch,
    wakeDepthLimit: 4,
    now: () => clock,
    sweepEveryMs: 0,
  });
  await service.ready(workspace.runnerId, [PANEL_RUN_FEATURE, CONSULT_RUN_FEATURE], []);
  api = apiClient(createApp({ db: database.db, isDraining: () => false, panels: service }));
});

afterAll(async () => {
  service?.close();
  await server.drop();
});

beforeEach(() => {
  canDispatch = true;
  started = [];
  clock = new Date(clock.getTime() + 60 * 60_000);
});

/** A new channel with the owner and the agent in it, its advisors set by the owner, and the agent's Run there. */
async function channelWithAdvisors(advisors: readonly ChannelAdvisorInput[] = TWO_ADVISORS) {
  const channel = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]));
  if (advisors.length > 0) {
    const set = await api.setChannelAdvisors(workspace.owner, channel.name!, advisors);
    expect(set.status, JSON.stringify(set.error)).toBe(200);
  }
  const run = await coordinatorRun(channel.id);
  return { id: channel.id, name: channel.name!, run };
}

/** The agent's Run outside a Task, in `conversationId`: it has one at a time, so the one before is ended. */
async function coordinatorRun(conversationId: string, values: Partial<typeof runs.$inferInsert> = {}) {
  await database.db
    .update(runs)
    .set({ status: "stopped", endedAt: new Date() })
    .where(and(eq(runs.agentId, workspace.agentId), isNull(runs.taskId), inArray(runs.status, ["starting", "running", "idle"])));
  return (await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: conversationId, ...values }))).asRun;
}

/** The agent's Run in the channel, its turn now in flight given what came after `from` up to `through`. */
const turnIn = (channelId: string, from: number, through: number) =>
  coordinatorRun(channelId, { turnFrom: from, pendingDeliveries: { [channelId]: { delivered: through } } });

/** The consults' events in a conversation. */
const consultEventsIn = async (conversationId: string) =>
  (await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, conversationId))).filter((each) =>
    Object.hasOwn(each.metadata, "panel"),
  );

/** The advisor's answer, as the daemon sends it: ended a minute after it was asked unless said otherwise. */
async function answer(frame: PanelStartFrame, overrides: Partial<PanelAnswerFrame> = {}, from = workspace.runnerId): Promise<void> {
  await service.answered(from, {
    type: "panel:answer",
    panel_run_id: frame.panel_run_id,
    outcome: "completed",
    output: `Answer of ${frame.runtime}.`,
    model: frame.model ?? `${frame.runtime}-default`,
    usage: { input_new: 300, cache_read: 9_000, cache_write: 1_200, output: 450, input: 10_500 },
    session_turn: frame.consult?.continue_from == null ? 1 : 2,
    ended_at: new Date(clock.getTime() + 60_000).toISOString(),
    ...overrides,
  });
}

const conclusionOf = (metadata: Record<string, unknown>) => metadata.panel as PanelConclusionDto;

describe("pier consult on the server (T-1386)", () => {
  it("lets only the owner set a channel's advisors, names them, keeps their ids, and records the change", async () => {
    const channel = await channelWithAdvisors([]);
    const refused = await api.setChannelAdvisors(channel.run, channel.name, TWO_ADVISORS);
    expect(refused.status).toBe(403);

    const set = await api.setChannelAdvisors(workspace.owner, channel.name, TWO_ADVISORS);
    expect(set.status).toBe(200);
    expect(set.body.advisors.map(({ name, runtime, model, effort }) => ({ name, runtime, model, effort }))).toEqual([
      { name: "codex-astra", runtime: "codex", model: "gpt-6.2-astra", effort: "high" },
      { name: "opus", runtime: "claude", model: "claude-opus-5-5", effort: null },
    ]);
    const [codex, opus] = set.body.advisors;

    // Renamed and reordered: each keeps its id. The same list again changes nothing and says nothing.
    const changed = await api.setChannelAdvisors(workspace.owner, channel.name, [
      { id: opus!.id, name: "opus", runtime: "claude", model: "claude-opus-5-5" },
      { id: codex!.id, name: "astra", runtime: "codex", model: "gpt-6.2-astra", effort: "high" },
    ]);
    expect(changed.body.advisors.map((each) => [each.id, each.name])).toEqual([
      [opus!.id, "opus"],
      [codex!.id, "astra"],
    ]);
    const before = await database.db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, channel.id));
    await api.setChannelAdvisors(workspace.owner, channel.name, changed.body.advisors);
    const after = await database.db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, channel.id));
    expect(after).toHaveLength(before.length);
    expect(after.at(-1)?.content).toContain("set this channel's advisors: opus (claude · claude-opus-5-5), astra (codex · gpt-6.2-astra · high)");

    const listed = (await api.channels(workspace.owner)).body.channels.find((each) => each.id === channel.id);
    expect(listed?.advisors?.map((each) => each.name)).toEqual(["opus", "astra"]);
  });

  it("refuses people, places without advisors, direct conversations and unknown names, saying what there is", async () => {
    const channel = await channelWithAdvisors();
    const person = await api.consult(workspace.owner, { question: "Should we?" });
    expect(person.status).toBe(403);
    expect(person.error?.message).toContain("ask an agent to consult one");

    const bare = await channelWithAdvisors([]);
    const none = await api.consult(bare.run, { question: "Should we?" });
    expect(none.status).toBe(400);
    expect(none.error?.message).toContain(`#${bare.name} has no advisors`);

    const dm = await database.db.transaction((tx) => createConversation(tx, { kind: "dm", dmKey: `consult:${bare.id}` }, [workspace.ownerId, workspace.agentId]));
    const direct = await api.consult(await coordinatorRun(dm.id), { question: "Should we?" });
    expect(direct.status).toBe(400);
    expect(direct.error?.message).toContain("A direct conversation has no advisors");

    const homeless = (await api.createTask(workspace.owner, { title: "No Home", assignee: workspace.agent.handle })).body.task;
    const homelessRun = await database.db.transaction((tx) =>
      startRun(tx, workspace, { taskId: homeless.id, targetConversationId: homeless.workroom_conversation_id }),
    );
    const noHome = await api.consult(homelessRun.asRun, { question: "Should we?" });
    expect(noHome.status).toBe(400);
    expect(noHome.error?.message).toContain("This Task has no Home channel");

    const unknown = await api.consult(await coordinatorRun(channel.id), { question: "Should we?", advisors: ["gemini"] });
    expect(unknown.status).toBe(400);
    expect(unknown.error?.message).toContain("no advisor named gemini. Its advisors: codex-astra (codex · gpt-6.2-astra, default), opus (claude · claude-opus-5-5)");
    expect(started).toEqual([]);
  });

  it("asks the first advisor by default, sends files to it only, and writes one event that wakes nobody", async () => {
    const channel = await channelWithAdvisors();
    const runsBefore = await database.db.select({ id: runs.id }).from(runs);
    const asked = await api.consult(channel.run, {
      question: "Is a partial index enough here?",
      files: [{ name: "plan.md", text: "SECRET-PLAN-TEXT" }],
      idempotency_key: "first",
    });
    expect(asked.status).toBe(202);
    expect(started).toHaveLength(1);
    const [frame] = started as [PanelStartFrame];
    expect(frame).toMatchObject({ kind: "consult", runtime: "codex", model: "gpt-6.2-astra", effort: "high", consult: { continue_from: null } });
    expect(frame.output_schema).toBeUndefined();
    expect(frame.prompt).toContain("Is a partial index enough here?");
    expect(frame.prompt).toContain('<file name="plan.md">\nSECRET-PLAN-TEXT\n</file>');
    expect(asked.body.panel.subject).toMatchObject({ kind: "question", channel: `#${channel.name}`, files: [{ name: "plan.md", length: 16 }] });
    expect(JSON.stringify(asked.body.panel.subject)).not.toContain("SECRET-PLAN-TEXT");

    // The same key again starts nothing more.
    const replayed = await api.consult(channel.run, { question: "Is a partial index enough here?", idempotency_key: "first" });
    expect([replayed.status, replayed.body.panel.id, started.length]).toEqual([200, asked.body.panel.id, 1]);

    await answer(frame, { output: "Yes, if the predicate matches every query." });
    const settled = (await api.panel(channel.run, asked.body.panel.id)).body.panel;
    expect(settled.status).toBe("completed");
    expect(settled.models[0]).toMatchObject({
      advisor: "codex-astra",
      effort: "high",
      body: "Yes, if the predicate matches every query.",
      session: { turn: 1 },
      tokens: { input: 10_500, cache_read: 9_000, output: 450 },
    });

    const [event] = await database.db
      .select({ id: messages.id, content: messages.content, metadata: messages.metadata, countsUnread: messages.countsUnread, kind: messages.kind })
      .from(messages)
      .where(eq(messages.id, (await database.db.select({ id: panels.settledMessageId }).from(panels).where(eq(panels.id, settled.id)))[0]!.id!));
    expect(event!.kind).toBe("event");
    expect(event!.countsUnread).toBe(false);
    expect(event!.content).toBe(
      `${workspace.agent.handle} consulted codex-astra with 1 file: "Is a partial index enough here?"\n` +
        "- codex-astra (codex · gpt-6.2-astra · high), new session: 10.5k in (9k from cache), 450 out, 60 s",
    );
    expect(event!.content).not.toContain("SECRET-PLAN-TEXT");
    expect(JSON.stringify(event!.metadata)).not.toContain("SECRET-PLAN-TEXT");
    expect(conclusionOf(event!.metadata).models[0]?.body).toBe("Yes, if the predicate matches every query.");
    expect(await database.db.select().from(messageReceipts).where(eq(messageReceipts.messageId, event!.id))).toEqual([]);
    expect(await database.db.select({ id: runs.id }).from(runs)).toHaveLength(runsBefore.length);
  });

  it("asks every advisor with --all, blind to each other, and keeps the answers of those a machine can run", async () => {
    const channel = await channelWithAdvisors();
    const asked = await api.consult(channel.run, { question: "Which is safer?", all: true });
    expect(asked.status).toBe(202);
    expect(started.map((frame) => frame.runtime)).toEqual(["codex", "claude"]);
    expect(new Set(started.map((frame) => frame.prompt)).size).toBe(1);
    await Promise.all(started.map((frame) => answer(frame)));
    const settled = (await api.panel(channel.run, asked.body.panel.id)).body.panel;
    expect(settled.models.map((run) => [run.advisor, run.status])).toEqual([
      ["codex-astra", "completed"],
      ["opus", "completed"],
    ]);
    // Both answered at once, and it settled into exactly one event.
    const events = await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, channel.id));
    expect(events.filter((each) => Object.hasOwn(each.metadata, "panel"))).toHaveLength(1);

    // Named: only those. One no machine can run is unavailable with its reason, and the other still answers.
    started = [];
    await database.db
      .update(runners)
      .set({ runtimeModels: { ...CATALOG, codex: { status: "unavailable", reason: "codex is not signed in" } } })
      .where(eq(runners.id, workspace.runnerId));
    try {
      const partly = await api.consult(channel.run, { question: "And now?", advisors: ["opus", "codex-astra"] });
      expect(partly.status).toBe(202);
      expect(started.map((frame) => frame.runtime)).toEqual(["claude"]);
      expect(partly.body.panel.models.map((run) => [run.advisor, run.status])).toEqual([
        ["opus", "running"],
        ["codex-astra", "unavailable"],
      ]);
      await answer(started[0]!);
      const done = (await api.panel(channel.run, partly.body.panel.id)).body.panel;
      expect(done.status).toBe("completed");
      expect(done.models[1]?.reason).toContain("codex is not signed in");

      const onlyCodex = await api.consult(channel.run, { question: "Codex?", advisors: ["codex-astra"] });
      expect(onlyCodex.status).toBe(503);
    } finally {
      await database.db.update(runners).set({ runtimeModels: CATALOG }).where(eq(runners.id, workspace.runnerId));
    }
  });

  it("continues the advisor's last answer while it is recent, never one before --new, failed ones or changed settings", async () => {
    const channel = await channelWithAdvisors();
    // Each question two minutes after the last: answers end in the order they were asked.
    const ask = async (body: { readonly new?: boolean } = {}) => {
      clock = new Date(clock.getTime() + 2 * 60_000);
      started = [];
      const response = await api.consult(channel.run, { question: "Next?", ...body });
      expect(response.status, JSON.stringify(response.error)).toBe(202);
      return started[0]!;
    };

    const a = await ask();
    expect(a.consult?.new_reason).toBeUndefined();
    await answer(a);
    const b = await ask();
    expect(b.consult).toEqual({ session_key: a.consult!.session_key, continue_from: a.panel_run_id });
    await answer(b);

    // A, then B, then --new C, then D: D continues C, never A or B.
    const c = await ask({ new: true });
    expect(c.consult).toMatchObject({ continue_from: null, new_reason: "a new session was asked for" });
    await answer(c, { session_turn: 1, session_note: "Asked for a new session." });
    const d = await ask();
    expect(d.consult?.continue_from).toBe(c.panel_run_id);

    // After a failed answer, a new session.
    await answer(d, { outcome: "failed", output: undefined, reason: "The runtime failed.", session_turn: undefined });
    const e = await ask();
    expect(e.consult).toMatchObject({ continue_from: null, new_reason: "its last answer here failed" });
    await answer(e);

    // After more than 10 minutes, a new session.
    clock = new Date(clock.getTime() + 11 * 60_000);
    const f = await ask();
    expect(f.consult).toMatchObject({ continue_from: null, new_reason: "its last answer here was 12 minutes ago" });
    await answer(f);

    // The advisor set another way is another session, though its id is the same.
    const [first] = (await api.channels(workspace.owner)).body.channels.find((each) => each.id === channel.id)!.advisors!;
    await api.setChannelAdvisors(workspace.owner, channel.name, [{ ...first!, effort: "medium" }]);
    const g = await ask();
    expect(g.effort).toBe("medium");
    expect(g.consult).toMatchObject({ continue_from: null, new_reason: "its settings changed since its last answer here" });
    expect(g.consult?.session_key).toBe(a.consult!.session_key);
    await answer(g);
  });

  it("runs one consult at a time per agent and conversation, saying which one runs", async () => {
    const channel = await channelWithAdvisors();
    const [one, two] = await Promise.all([
      api.consult(channel.run, { question: "One?" }),
      api.consult(channel.run, { question: "Two?" }),
    ]);
    expect([one.status, two.status].toSorted()).toEqual([202, 409]);
    const running = one.status === 202 ? one : two;
    const again = await api.consult(channel.run, { question: "Three?" });
    expect(again.status).toBe(409);
    expect(again.error?.message).toContain(`pier consult --panel ${running.body.panel.id}`);
    await answer(started[0]!);
  });

  it("runs beside a review of the same Task, each settling on its own", async () => {
    const task = (await api.createTask(workspace.owner, { title: "Consult beside a review", assignee: workspace.agent.handle, home: `#${workspace.channelName}` })).body.task;
    const taskRun = await database.db.transaction((tx) =>
      startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
    );
    await api.setChannelAdvisors(workspace.owner, workspace.channelName, TWO_ADVISORS);
    const plan = (await api.send(workspace.owner, task.ref, "The plan: add a partial index.")).body.message;
    const review = await api.reviewTask(workspace.owner, task.ref, { plan: `${task.ref}:${plan.conv_seq}` });
    expect(review.status, JSON.stringify(review.error)).toBe(202);
    const consult = await api.consult(taskRun.asRun, { question: "Is the plan sound?", advisors: ["opus"] });
    expect(consult.status, JSON.stringify(consult.error)).toBe(202);
    const [reviewFrame, consultFrame] = started as [PanelStartFrame, PanelStartFrame];
    expect([reviewFrame.kind, consultFrame.kind]).toEqual(["review", "consult"]);

    await Promise.all([
      answer(consultFrame),
      service.answered(workspace.runnerId, {
        type: "panel:answer",
        panel_run_id: reviewFrame.panel_run_id,
        outcome: "completed",
        output: JSON.stringify({ verdict: "pass", summary: "Sound.", body: "Sound.", prior_findings: [], new_findings: [] }),
      }),
    ]);
    const kinds = await database.db
      .select({ kind: panels.kind, status: panels.status, settled: panels.settledMessageId })
      .from(panels)
      .where(inArray(panels.id, [review.body.panel.id, consult.body.panel.id]));
    expect(kinds.map(({ kind, status, settled }) => [kind, status, settled !== null]).toSorted()).toEqual([
      ["consult", "completed", true],
      ["review", "completed", true],
    ]);
  });

  it("cancels a consult in a Task's workroom when the Task closes, writing no event", async () => {
    const task = (await api.createTask(workspace.owner, { title: "Consult in a Task", assignee: workspace.agent.handle, home: `#${workspace.channelName}` })).body.task;
    const taskRun = await database.db.transaction((tx) =>
      startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
    );
    // The Task's Home is the seeded channel: give it advisors.
    await api.setChannelAdvisors(workspace.owner, workspace.channelName, TWO_ADVISORS);
    const asked = await api.consult(taskRun.asRun, { question: "Before I close it?" });
    expect(asked.status, JSON.stringify(asked.error)).toBe(202);
    expect(asked.body.panel.conversation.id).toBe(task.workroom_conversation_id);
    const [frame] = started as [PanelStartFrame];

    const closed = await api.updateTask(workspace.owner, task.ref, { status: "canceled" });
    expect(closed.status).toBe(200);
    // The server's Task hook sends the stop to the machine (server.ts); here, the run is ended for it.
    const [aborted] = await database.db.select({ status: panelRuns.status, reason: panelRuns.failureReason }).from(panelRuns).where(eq(panelRuns.id, frame.panel_run_id));
    expect(aborted).toEqual({ status: "aborted", reason: "The Task was closed before the answer came." });
    await answer(frame);
    const [row] = await database.db.select({ status: panels.status, settled: panels.settledMessageId }).from(panels).where(eq(panels.id, asked.body.panel.id));
    expect(row).toEqual({ status: "canceled", settled: null });
    const events = await database.db
      .select({ metadata: messages.metadata })
      .from(messages)
      .where(eq(messages.conversationId, task.workroom_conversation_id));
    expect(events.filter((each) => Object.hasOwn(each.metadata, "panel"))).toEqual([]);
  });

  it("records the consult for a channel's message in its thread, where a reply's Run continues the advisor's session (T-1403)", async () => {
    const channel = await channelWithAdvisors();
    const mention = `@${workspace.agent.handle}`;
    const topic = (await api.send(workspace.owner, `#${channel.name}`, `${mention} should we split the column?`)).body.message;
    // The Run is the channel's: the message woke it there, and it answers in the message's thread.
    const run = await turnIn(channel.id, topic.conv_seq - 1, topic.conv_seq);
    const question = { question: "Split the column, or add a partial index?", idempotency_key: "in-thread" };
    const asked = await api.consult(run, question);
    expect(asked.status, JSON.stringify(asked.error)).toBe(202);
    expect(asked.body.panel.conversation).toMatchObject({ kind: "thread", target: `#${channel.name}:${topic.conv_seq}` });
    expect(asked.body.panel.subject).toMatchObject({ channel: `#${channel.name}` });
    const thread = asked.body.panel.conversation.id;
    const [first] = started as [PanelStartFrame];

    // Another message given to the turn before the same request comes again: it gets the first consult, and no other.
    const other = (await api.send(workspace.owner, `#${channel.name}`, `${mention} unrelated?`)).body.message;
    await database.db
      .update(runs)
      .set({ pendingDeliveries: { [channel.id]: { delivered: other.conv_seq } } })
      .where(eq(runs.id, run.runId));
    const retried = await api.consult(run, question);
    expect([retried.status, retried.body.panel.id, started.length]).toEqual([200, asked.body.panel.id, 1]);
    await answer(first);
    expect(await consultEventsIn(thread)).toHaveLength(1);
    expect(await consultEventsIn(channel.id)).toEqual([]);

    // A reply in the thread wakes the agent's Run there: its consult is in the same thread and continues the session.
    clock = new Date(clock.getTime() + 2 * 60_000);
    started = [];
    await api.send(workspace.owner, `#${channel.name}:${topic.conv_seq}`, `${mention} and with the index?`);
    const again = await api.consult(await coordinatorRun(thread), { question: "And with the index?" });
    expect(again.status, JSON.stringify(again.error)).toBe(202);
    expect(again.body.panel.conversation.id).toBe(thread);
    expect(started[0]?.consult).toEqual({ session_key: first.consult!.session_key, continue_from: first.panel_run_id });
    await answer(started[0]!);
    expect(await consultEventsIn(thread)).toHaveLength(2);
    expect(await consultEventsIn(channel.id)).toEqual([]);
  });

  it("keeps the consult in the channel when its Run's turn answers no one message there", async () => {
    const channel = await channelWithAdvisors();
    const mention = `@${workspace.agent.handle}`;
    const one = (await api.send(workspace.owner, `#${channel.name}`, `${mention} first?`)).body.message;
    const two = (await api.send(workspace.owner, `#${channel.name}`, `${mention} second?`)).body.message;
    const both = await api.consult(await turnIn(channel.id, one.conv_seq - 1, two.conv_seq), { question: "Which one?" });
    expect(both.status, JSON.stringify(both.error)).toBe(202);
    expect(both.body.panel.conversation.id).toBe(channel.id);
    await answer(started[0]!);

    // Woken by its own `pier wake` alone, a turn answers nobody's message.
    started = [];
    const wake = await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: channel.id,
        senderId: workspace.agentId,
        kind: "event",
        content: "Your wake came.",
        metadata: { ...SELF_WAKE, wake: 1 },
        wakeDepth: 0,
        countsUnread: false,
        breaksFreshness: false,
      }),
    );
    const woke = await api.consult(await turnIn(channel.id, wake.convSeq - 1, wake.convSeq), { question: "Still?" });
    expect(woke.status, JSON.stringify(woke.error)).toBe(202);
    expect(woke.body.panel.conversation.id).toBe(channel.id);
    await answer(started[0]!);
    expect(await consultEventsIn(channel.id)).toHaveLength(2);
    const threads = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, channel.id)));
    expect(threads).toEqual([]);
  });

  it("cancels running consults when their channel is archived", async () => {
    const channel = await channelWithAdvisors();
    const asked = await api.consult(channel.run, { question: "Still there?" });
    expect(asked.status).toBe(202);
    const archived = await api.archiveChannel(workspace.owner, channel.id);
    expect(archived.status).toBe(200);
    const [row] = await database.db.select({ status: panels.status }).from(panels).where(eq(panels.id, asked.body.panel.id));
    expect(row?.status).toBe("canceled");
    const [conversation] = await database.db.select({ archivedAt: conversations.archivedAt }).from(conversations).where(eq(conversations.id, channel.id));
    expect(conversation?.archivedAt).not.toBeNull();
    const runRows = await database.db
      .select({ status: panelRuns.status })
      .from(panelRuns)
      .where(and(eq(panelRuns.panelId, asked.body.panel.id), inArray(panelRuns.status, ["aborted"])));
    expect(runRows).toHaveLength(1);
  });

  it("skips the idle Claude computer even for its warm session when turned off, then lets it answer again", async () => {
    const [row] = await database.db.insert(runners).values({
      name: "spare", kind: "local_daemon", tokenHash: "spare-not-a-real-hash", ownerActorId: workspace.ownerId, runtimeModels: CATALOG,
    }).returning({ id: runners.id });
    const spare = row!.id;
    await service.ready(spare, [PANEL_RUN_FEATURE, CONSULT_RUN_FEATURE], []);
    const channel = await channelWithAdvisors();
    const set = async (id: string, enabled: boolean) => {
      const agents = id === spare ? [] : [workspace.agent.handle];
      const change = { runtime: "claude", enabled, ...(enabled ? {} : { agents }) };
      expect((await api.call(workspace.owner.token, "PATCH", `/api/runners/${id}`, { body: { runtime_change: change } })).status).toBe(200);
    };
    const ask = async (expected: string, fresh = false) => {
      clock = new Date(clock.getTime() + 2 * 60_000);
      const asked = await api.consult(channel.run, { advisors: ["opus"], question: "Where?", new: fresh });
      expect(asked.status, JSON.stringify(asked.error)).toBe(202);
      const frame = started.at(-1)!;
      const [actual] = await database.db.select({ id: panelRuns.runnerId }).from(panelRuns).where(eq(panelRuns.id, frame.panel_run_id));
      expect(actual?.id).toBe(expected);
      expect(frame.consult?.continue_from).toBeNull();
      await answer(frame, {}, expected);
    };
    try {
      await ask(spare);
      await set(spare, false);
      await ask(workspace.runnerId);
      await ask(workspace.runnerId, true);
      await set(workspace.runnerId, false);
      const none = await api.consult(channel.run, { advisors: ["opus"], question: "Anyone?" });
      expect(none.status).toBe(503);
      expect(none.error?.message).toContain("claude is turned off on spare");
      await set(spare, true);
      await ask(spare, true);
    } finally {
      await set(workspace.runnerId, true);
      service.disconnected(spare);
      await database.db.update(runners).set({ runtimeModels: null }).where(eq(runners.id, spare));
    }
  });

  it("settles without sending if the owner turns off the chosen runtime before dispatch", async () => {
    const channel = await channelWithAdvisors();
    canDispatch = false;
    const asked = await api.consult(channel.run, { question: "Too late?", advisors: ["opus"] });
    expect(asked.status).toBe(202);
    expect(started).toEqual([]);
    const settled = (await api.panel(channel.run, asked.body.panel.id)).body.panel;
    expect(settled.models[0]?.reason).toContain("stopped taking work");
  });

  it("passes over a machine whose Claude is not logged in, though it is the least busy (T-1454)", async () => {
    const NOT_LOGGED_IN: RuntimeCatalogDto = { status: "unavailable", reason: "It is not logged in on this machine." };
    const [idle] = await database.db
      .insert(runners)
      .values({ name: "idle-machine", kind: "local_daemon", tokenHash: "idle-machine-not-a-real-hash", ownerActorId: workspace.ownerId, runtimeModels: CATALOG })
      .returning({ id: runners.id });
    await service.ready(idle!.id, [PANEL_RUN_FEATURE, CONSULT_RUN_FEATURE], []);
    /** Asks opus in a new channel, whose Run keeps the workspace's machine busy, and says which machine it went to. */
    const machineAsked = async () => {
      const channel = await channelWithAdvisors();
      started = [];
      const asked = await api.consult(channel.run, { question: "Which machine?", advisors: ["opus"] });
      expect(asked.status, JSON.stringify(asked.error)).toBe(202);
      const [row] = await database.db.select({ runnerId: panelRuns.runnerId }).from(panelRuns).where(eq(panelRuns.id, started[0]!.panel_run_id));
      await answer(started[0]!, {}, row!.runnerId!);
      return row!.runnerId;
    };
    try {
      // Logged in on both: the idle machine answers.
      expect(await machineAsked()).toBe(idle!.id);

      // Not logged in there, as its daemon now reports: the busy machine that is logged in answers.
      await database.db.update(runners).set({ runtimeModels: { ...CATALOG, claude: NOT_LOGGED_IN } }).where(eq(runners.id, idle!.id));
      expect(await machineAsked()).toBe(workspace.runnerId);

      // Logged in nowhere: the asker is told which machine cannot answer, and why.
      await database.db.update(runners).set({ runtimeModels: { ...CATALOG, claude: NOT_LOGGED_IN } }).where(eq(runners.id, workspace.runnerId));
      const channel = await channelWithAdvisors();
      const refused = await api.consult(channel.run, { question: "Anyone?", advisors: ["opus"] });
      expect(refused.status).toBe(503);
      expect(refused.error?.message).toContain("claude on idle-machine: It is not logged in on this machine.");
    } finally {
      await database.db.update(runners).set({ runtimeModels: null }).where(eq(runners.id, idle!.id));
      await database.db.update(runners).set({ runtimeModels: CATALOG }).where(eq(runners.id, workspace.runnerId));
    }
  });
});
