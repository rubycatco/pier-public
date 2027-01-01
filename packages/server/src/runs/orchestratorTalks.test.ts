// An agent at work in several conversations outside its Tasks at once (T-2661, talkSeats.ts). What happens while it may be in
// one alone, and everything a single Run does, is in orchestrator.test.ts.

import { and, eq, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { SEEN_MESSAGE_IDS_HEADER, SEEN_PARENT_FROM_SEQ_HEADER, SEEN_UP_TO_SEQ_HEADER } from "@pier/shared/protocol";

import { obligations, readStates } from "../db/schema.ts";
import {
  advance,
  allRuns,
  anotherAgent,
  ANSWER_OR_LEAVE,
  api,
  asRunOf,
  build,
  channel,
  database,
  deliveries,
  forgetSent,
  mention,
  MINUTE,
  notices,
  orchestrator,
  queued,
  ready,
  say,
  starts,
  stops,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";

useOrchestrator();
beforeEach(() => build({ talksPerAgent: 3 }));

/** A topic of the owner's in the channel, and the thread under it. */
async function topic(text: string): Promise<{ readonly seq: number; readonly thread: string }> {
  const seq = (await api.send(workspace.owner, channel, { content: text, force: true })).body.message.conv_seq;
  return { seq, thread: `${channel}:${seq}` };
}
const threads = async (count: number) => {
  const made: string[] = [];
  for (let index = 0; index < count; index += 1) made.push((await topic(`topic ${index}`)).thread);
  return made;
};
const mine = async () => (await allRuns()).filter((run) => run.agentId === workspace.agentId);
const live = async () => (await mine()).filter((run) => ["starting", "running", "idle"].includes(run.status));
const newest = async () => (await mine()).at(-1)?.id ?? "";
/** What each Run was given to begin with, by the order they started in. */
const firstTexts = () => starts().map((start) => deliveries().find((frame) => frame.run_id === start.run_id)?.text ?? "");
/** The owner asks the agent in each of these conversations: the Runs that started for it, in that order. */
async function askIn(targets: readonly string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const target of targets) {
    await say(target, `${mention} a question in ${target}`);
    ids.push(await newest());
    advance(1_000);
  }
  return ids;
}

describe("an agent asked in several conversations", () => {
  beforeEach(() => ready());

  it("is at work in three at once, each in a session of its own, and in a fourth once one of them is done", async () => {
    const [a, b, c, d] = (await threads(4)) as [string, string, string, string];
    const [first, second] = await askIn([a, b, c]);
    expect((await live()).map((run) => run.status)).toEqual(["starting", "starting", "starting"]);
    expect(new Set((await live()).map((run) => run.targetConversationId)).size).toBe(3);

    await say(d, `${mention} a fourth`);
    expect(await live()).toHaveLength(3);
    expect(await queued()).toMatchObject([{ reason: "busy", conversation: { target: d }, held_by: [first] }]);

    await turnEnds(second ?? "");
    await orchestrator.reconcile();
    expect(stops().map((stop) => stop.run_id)).toEqual([second]);
    expect(await live()).toHaveLength(3);
    expect(firstTexts().at(-1)).toContain("a fourth");
    expect(await queued()).toEqual([]);
  });

  it("goes to a person first when a place comes free, though another agent has waited longer", async () => {
    const [a, b, c, byAgent, byPerson] = (await threads(5)) as [string, string, string, string, string];
    const colleague = await anotherAgent();
    const [first] = await askIn([a, b, c]);
    await say(byAgent, `${mention} from a colleague`, colleague);
    advance(MINUTE);
    await say(byPerson, `${mention} from a person`);
    expect(await live()).toHaveLength(3);

    await turnEnds(first ?? "");
    await orchestrator.reconcile();
    expect(firstTexts().at(-1)).toContain("from a person");
    expect(await queued()).toMatchObject([{ reason: "busy", conversation: { target: byAgent } }]);
  });

  it("keeps one session at rest, the last: one at rest elsewhere makes way before one more is started", async () => {
    const [a, b, c] = (await threads(3)) as [string, string, string];
    const [first, second] = await askIn([a, b]);
    await turnEnds(first ?? "");
    expect((await live()).map((run) => [run.id, run.status])).toEqual([[first, "idle"], [second, "starting"]]);

    await turnEnds(second ?? "");
    expect((await live()).map((run) => [run.id, run.status])).toEqual([[second, "idle"]]);

    await askIn([c]);
    expect(stops().map((stop) => stop.run_id)).toEqual([first, second]);
    expect(await live()).toHaveLength(1);
  });

  it("is told in each session where the others are at work, and not to answer what waits elsewhere", async () => {
    const [a, b] = (await threads(2)) as [string, string];
    await askIn([a, b]);
    const [firstText, secondText] = firstTexts();
    expect(firstText).not.toContain("other sessions");
    expect(secondText).toContain(`Your other sessions are at work now in ${a}, and answer there.`);
    expect(secondText).not.toContain("Waiting on you elsewhere");
    expect(notices()).toEqual([]);
  });
});

describe("what is said in a thread under a message that calls on the agent", () => {
  it("goes to the session at work on that message, which is told of it, and gets no other until that turn ends", async () => {
    await ready();
    const { thread } = await topic(`${mention} please look`);
    await say(thread, "Wait, not yet");
    const [run] = await live();
    expect(await live()).toHaveLength(1);
    expect(notices().map((frame) => [frame.run_id, frame.text])).toEqual([
      [run?.id, `[Pier inbox notice] New message from @${workspace.owner.handle} in thread ${thread}: pier read '${thread}' --unread${ANSWER_OR_LEAVE}`],
    ]);
  });

  it("may go first while that message waits to be tried again, and the message then waits for it", async () => {
    await ready();
    const { thread } = await topic(`${mention} please look`);
    await orchestrator.reconcile();
    await turnEnds((await live())[0]?.id ?? "", "error");
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "backoff", conversation: { target: channel } }]);
    await say(thread, `${mention} the nightly one`);
    const [inThread, ...others] = await live();
    expect(others).toEqual([]);

    advance(MINUTE);
    await orchestrator.reconcile();
    expect(await live()).toHaveLength(1);
    expect(await queued()).toMatchObject([{ reason: "busy", conversation: { target: channel }, held_by: [inThread?.id] }]);
    forgetSent();

    await turnEnds(inThread?.id ?? "");
    await orchestrator.reconcile();
    expect(firstTexts()).toEqual([expect.stringContaining("please look")]);
  });

  it("waits with that message while both do, and does not get a session of its own beside it", async () => {
    const { thread } = await topic(`${mention} please look`);
    await say(thread, `${mention} and hurry`);
    await ready();
    await orchestrator.reconcile();
    expect(await live()).toHaveLength(1);
    expect(firstTexts()[0]).toContain("please look");

    forgetSent();
    await turnEnds((await live())[0]?.id ?? "");
    await orchestrator.reconcile();
    expect(firstTexts()[0]).toContain("and hurry");
  });
});

/** The session looks there and says something, having seen all of it, as its daemon tells the server. */
async function looksInAndSays(runId: string, target: string, text: string, headers: Record<string, string> = {}): Promise<void> {
  const page = await api.read(asRunOf(runId), target, "?unread=true");
  const through = page.body.messages.at(-1)?.conv_seq ?? 0;
  const said = await api.send(asRunOf(runId), target, text, { [SEEN_UP_TO_SEQ_HEADER]: String(through), [SEEN_MESSAGE_IDS_HEADER]: "", ...headers });
  expect(said.status).toBe(201);
}

/** How far the agent has read the channel. */
const readTo = async () =>
  (await database.db.select({ seq: readStates.lastReadSeq }).from(readStates)
    .where(and(eq(readStates.actorId, workspace.agentId), eq(readStates.targetId, workspace.channelId))))[0]?.seq ?? 0;

describe("a session that looks in on another conversation", () => {
  beforeEach(() => ready());

  it("takes nothing from the one at work there: what waits for its next turn is still given to it", async () => {
    const [a, b] = (await threads(2)) as [string, string];
    const [first, second] = (await askIn([a, b])) as [string, string];
    await say(a, `${mention} a colleague's word`, await anotherAgent());
    await looksInAndSays(second, a, "I looked in");
    forgetSent();

    await turnEnds(first);
    await orchestrator.reconcile();
    expect(deliveries().map((frame) => [frame.run_id, frame.text])).toEqual([[first, expect.stringContaining("a colleague's word")]]);
  });

  it("nor from the one at work on the message a thread hangs from (T-2661:17)", async () => {
    const { thread } = await topic(`${mention} please look`);
    await orchestrator.reconcile();
    const onTopic = await newest();
    // Runs are told apart by when they started.
    advance(1_000);
    const [elsewhere] = (await askIn(await threads(1))) as [string];
    await say(thread, `${mention} a colleague's word`, await anotherAgent());
    await looksInAndSays(elsewhere, thread, "I looked in");
    forgetSent();

    await turnEnds(onTopic);
    await orchestrator.reconcile();
    expect(firstTexts()).toEqual([expect.stringContaining("a colleague's word")]);
  });

  it("nor from the one at work in the channel, by a reply under what was said there: that stays unread, and what waits is given to it", async () => {
    const callsNobody = (await topic("for whoever has time")).seq;
    const [inChannel] = (await askIn([channel])) as [string];
    const [elsewhere] = (await askIn(await threads(1))) as [string];
    const waits = (await api.send(await anotherAgent(), channel, { content: `${mention} a colleague's word`, force: true })).body.message;
    const before = await readTo();
    const page = await api.read(asRunOf(elsewhere), channel, "?unread=true");
    const given = page.body.messages.find((message) => message.content.includes("a question in"))?.conv_seq;
    for (const seq of [given, callsNobody, waits.conv_seq]) {
      const said = await api.send(asRunOf(elsewhere), `${channel}:${seq}`, "I looked in", { [SEEN_UP_TO_SEQ_HEADER]: "0", [SEEN_MESSAGE_IDS_HEADER]: "", [SEEN_PARENT_FROM_SEQ_HEADER]: "1" });
      expect(said.status).toBe(201);
      expect(await readTo(), `after a reply under ${seq}`).toBe(before);
    }
    forgetSent();

    await turnEnds(inChannel);
    await orchestrator.reconcile();
    expect(deliveries().map((frame) => [frame.run_id, frame.text])).toEqual([[inChannel, expect.stringContaining("a colleague's word")]]);
  });

  it("answers in its thread a message nobody was given yet, and no other that waits in the channel", async () => {
    const [first] = (await askIn(await threads(3))) as [string];
    const waits = (await api.send(workspace.owner, channel, { content: `${mention} the one that waits`, force: true })).body.message;
    const { seq, thread } = await topic(`${mention} the one it answers`);
    const page = await api.read(asRunOf(first), channel, "?unread=true");
    expect(page.body.messages.at(-1)?.conv_seq).toBe(seq);
    await api.send(asRunOf(first), thread, "Here you are", { [SEEN_UP_TO_SEQ_HEADER]: "0", [SEEN_MESSAGE_IDS_HEADER]: "", [SEEN_PARENT_FROM_SEQ_HEADER]: String(seq) });
    const stillOwed = await database.db.select({ id: obligations.causeId }).from(obligations)
      .where(and(eq(obligations.debtorId, workspace.agentId), eq(obligations.conversationId, workspace.channelId), isNull(obligations.settledAt)));
    expect(stillOwed).toEqual([{ id: waits.id }]);
    forgetSent();

    await turnEnds(first);
    await orchestrator.reconcile();
    expect(firstTexts()).toEqual([expect.stringContaining("the one that waits")]);
  });
});
