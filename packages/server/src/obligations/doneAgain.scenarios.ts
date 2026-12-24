import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SEEN_PARENT_FROM_SEQ_HEADER, SEEN_UP_TO_SEQ_HEADER, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { messages, obligations, runs, wakes } from "../db/schema.ts";
import { createActor, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery, type Delivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries, endRun, keepForRetry, pendingOf } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, taskWakeDepthLimit, type Need } from "../runs/wake.ts";
import { fireDueWakes } from "../wakes/wakes.ts";
import { forgetSettled, SETTLED_RETENTION_MS } from "./owed.ts";
import { REMINDS_KEY, UNANSWERED_KEY } from "./owedBy.ts";
import { RECALL_AFTER_MS, recallUnanswered } from "./recall.ts";

/** Who asks something of the API: a person, an agent, or a Run of its. */
type Caller = Parameters<ApiClient["updateTask"]>[0];

/** The `conv_seq` of the messages of the conversation the delivery shows. */
const shownIn = (delivery: Delivery | undefined, conversationId: string): number[] =>
  (delivery?.seen ?? []).filter((place) => place.conversation_id === conversationId).flatMap((place) => place.messages.map((message) => message.conv_seq));

const HOLD = { status: "waiting", waiting_on: "external", waiting_note: "CI" };
const asks = (whom: TestActor, note: string) => ({ status: "waiting", waiting_on: "answer", waiting_for: whom.handle, waiting_note: note });

/**
 * What a turn that failed is done again for, and what it is shown then, read from the record of who owes a response
 * (T-1529): on PGlite with the other unit tests and on a real Postgres server with `pnpm test:pg`. A turn settles what
 * it saw as it answers, and may fail after that: being settled says neither that the turn is done nor what it was given.
 */
export function describeDoneAgain(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
  let database: Database;
  let close: () => Promise<void>;
  let api: ApiClient;
  let world: Workspace;
  /** The agent most cases are about, and another. */
  let agent: TestActor;
  let other: TestActor;
  let channel: string;

  beforeAll(async () => {
    ({ database, close } = await open());
    api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  });
  afterAll(async () => {
    await close();
  });
  beforeEach(async () => {
    world = await inTx(seedWorkspace);
    agent = world.agent;
    channel = `#${world.channelName}`;
    other = await inTx(async (tx) => {
      const created = await createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId });
      await joinConversation(tx, world.channelId, created.id);
      return created;
    });
  });

  const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

  interface Turn {
    readonly id: string;
    readonly asRun: Caller;
    readonly delivery: Delivery;
  }

  const needOf = async (who: TestActor, conversationId: string): Promise<Need | undefined> =>
    (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).find((need) => need.agentId === who.id && need.conversationId === conversationId);

  /** What a turn of the agent's there would be given now. */
  const deliveryTo = async (who: TestActor, conversationId: string): Promise<Delivery | undefined> =>
    composeDelivery(database.db, who, conversationId, {
      wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT,
      firstOfRun: false,
      retry: (await needOf(who, conversationId))?.retry,
    });

  /** A turn in flight, given what the orchestrator would give it: in the Task's own Run when the agent has the Task. */
  async function begin(who: TestActor, conversationId: string): Promise<Turn> {
    const need = await needOf(who, conversationId);
    const delivery = await deliveryTo(who, conversationId);
    if (need === undefined || delivery === undefined) throw new Error("nothing calls on the agent there");
    const run = await inTx((tx) =>
      startRun(tx, world, {
        agentId: who.id,
        taskId: need.taskId,
        targetConversationId: conversationId,
        turnFrom: delivery.from,
        pendingDeliveries: { [conversationId]: pendingOf(delivery) },
        wakeDepth: delivery.wakeDepth,
      }),
    );
    return { ...run, delivery };
  }

  const fail = (turn: Turn): Promise<void> =>
    inTx(async (tx) => {
      const ended = await endRun(tx, turn.id, "failed", new Date());
      if (ended === undefined) throw new Error("the Run was live");
      await keepForRetry(tx, ended, "it broke");
    });

  const endWell = (who: TestActor, turn: Turn): Promise<void> =>
    inTx(async (tx) => {
      const ended = await endRun(tx, turn.id, "stopped", new Date());
      if (ended === undefined) throw new Error("the Run was live");
      await acknowledgeDeliveries(tx, who.id, ended.pending, { markRead: true, runId: turn.id });
    });

  const say = async (caller: Caller, target: string, content: string, headers: Record<string, string> = {}) => {
    const sent = await api.send(caller, target, { content, force: true }, headers);
    expect(sent.status).toBe(201);
    return sent.body.message;
  };
  /** Says it in the conversation having seen all of it, which answers what is there. */
  const reply = (turn: Turn, target: string, content: string) => say(turn.asRun, target, content, { [SEEN_UP_TO_SEQ_HEADER]: "1000" });

  const change = async (caller: Caller, task: TaskDto, body: unknown): Promise<TaskDto> => {
    const changed = await api.updateTask(caller, task.ref, body);
    expect(changed.status).toBe(200);
    return changed.body.task;
  };
  const newTask = async (creator: Caller, body: Record<string, unknown> = {}): Promise<TaskDto> => {
    const created = await api.createTask(creator, { title: "Ship the importer", brief: "Ship it.", home: channel, ...body });
    expect(created.status).toBe(201);
    return created.body.task;
  };

  /** The hourly cleanup, as it runs 31 days from now. */
  const cleanUp = () => forgetSettled(database.db, new Date(Date.now() + SETTLED_RETENTION_MS + 24 * 60 * 60_000), DEFAULT_WAKE_DEPTH_LIMIT);

  const rowOf = async (debtor: TestActor, causeId: string) =>
    (await database.db.select().from(obligations).where(and(eq(obligations.debtorId, debtor.id), eq(obligations.causeId, causeId))))[0];
  /** As a server before T-1779 recorded what named the agent asked while a Task asked it: as talk that goes with the question. */
  const recordedAsAsked = (causeId: string, taskId: string) =>
    database.db.update(obligations).set({ reason: "asked_chat", taskId }).where(and(eq(obligations.causeId, causeId), eq(obligations.reason, "mention")));
  const eventCiting = async (conversationId: string, key: string) => {
    const [found] = await database.db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), sql`${messages.metadata} ? ${sql.raw(`'${key}'`)}`));
    if (found === undefined) throw new Error(`nothing said there has ${key}`);
    return found;
  };

  /** The agent's Task at work, all it was given so far done with. */
  async function taskAtWork(): Promise<TaskDto> {
    const task = await newTask(world.owner, { assignee: agent.handle });
    const first = await begin(agent, task.workroom_conversation_id);
    await change(first.asRun, task, { status: "in_progress" });
    await endWell(agent, first);
    return task;
  }

  /** The agent answered what a person said in its Task, put the Task on hold, and then its turn failed. */
  async function answeredThenFailed() {
    const task = await taskAtWork();
    const room = task.workroom_conversation_id;
    const said = await say(world.owner, task.ref, "And the exporter too");
    const turn = await begin(agent, room);
    await reply(turn, task.ref, "Will do");
    await change(turn.asRun, task, HOLD);
    await fail(turn);
    expect((await rowOf(agent, said.id))?.settledHow).toBe("answered");
    return { task, room, said };
  }

  /** The agent's Task asked `other`, who said nothing twice; the agent was told, and said so in the workroom. */
  async function toldAndReplied() {
    const task = await taskAtWork();
    const room = task.workroom_conversation_id;
    await change(agent, task, asks(other, "Which schema?"));
    const later = new Date(Date.now() + RECALL_AFTER_MS + 60_000);
    for (const _ of ["the question", "the reminder"]) {
      await endWell(other, await begin(other, room));
      expect(await recallUnanswered(database.db, later, DEFAULT_WAKE_DEPTH_LIMIT)).toContain(room);
    }
    const told = await eventCiting(room, UNANSWERED_KEY);
    const turn = await begin(agent, room);
    await reply(turn, task.ref, "Looking into who else can say");
    expect((await rowOf(agent, told.id))?.settledHow).toBe("answered");
    return { task, room, told, turn };
  }

  /** As `deliveryTo`, for a new Run. */
  const firstDelivery = async (room: string): Promise<Delivery | undefined> =>
    composeDelivery(database.db, agent, room, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: true, retry: (await needOf(agent, room))?.retry });

  /** A Task of `other`'s asked the agent, which was given the question, said nothing, and is reminded of it. */
  async function reminded() {
    const task = await newTask(world.owner, { assignee: other.handle });
    const room = task.workroom_conversation_id;
    await change(other, task, { status: "in_progress" });
    await change(other, task, asks(agent, "Which schema?"));
    await endWell(agent, await begin(agent, room));
    expect(await recallUnanswered(database.db, new Date(Date.now() + RECALL_AFTER_MS + 60_000), DEFAULT_WAKE_DEPTH_LIMIT)).toContain(room);
    return { task, room, reminder: await eventCiting(room, REMINDS_KEY) };
  }

  /** `other`'s Task asked the agent, whose Run in the channel read that in the workroom and answered it: no turn there was given it. */
  async function answeredElsewhere({ namedBefore = false, saidMeanwhile = false } = {}) {
    const task = await newTask(world.owner, { assignee: other.handle });
    const room = task.workroom_conversation_id;
    await change(other, task, { status: "in_progress" });
    const elsewhere = await inTx((tx) => startRun(tx, world, { targetConversationId: world.channelId }));
    const early = namedBefore ? await say(world.owner, task.ref, `@${agent.handle} check the logs`) : undefined;
    const waiting = await change(other, task, asks(agent, "Which schema?"));
    if (saidMeanwhile) await say(world.owner, task.ref, "The importer can wait");
    const page = await api.read(elsewhere.asRun, task.ref);
    expect(page.body.messages.map((message) => message.id)).toContain(waiting.waiting_event_id);
    expect((await api.answerTask(elsewhere.asRun, task.ref, { answer: "The second one." }, { upToSeq: page.body.last_seq })).status).toBe(200);
    await inTx((tx) => endRun(tx, elsewhere.id, "stopped", new Date()));
    expect((await rowOf(agent, waiting.waiting_event_id ?? ""))?.settledHow).toBe("answered");
    return { task, room, early };
  }

  describe(`a failed turn, by the record of who owes a response, ${where} (T-1529)`, () => {
    it("is done again in a Task on hold for what a person said there, though the turn answered it before it failed", async () => {
      const { room, said } = await answeredThenFailed();
      expect(await needOf(agent, room)).toMatchObject({ causes: [], retry: { through: said.conv_seq } });
      expect(shownIn(await deliveryTo(agent, room), room)).toEqual([said.conv_seq]);
    });

    it("is not done again in a Task on hold for what was said there before the agent had the Task", async () => {
      const task = await newTask(world.owner);
      const room = task.workroom_conversation_id;
      const early = await say(world.owner, task.ref, "Mind the schema");
      await change(world.owner, task, { assignee: agent.handle });
      const turn = await begin(agent, room);
      // Shown it, as all that was said there, and never called on by it.
      expect(shownIn(turn.delivery, room)).toContain(early.conv_seq);
      expect(await rowOf(agent, early.id)).toBeUndefined();
      await change(turn.asRun, task, { status: "in_progress" });
      await change(turn.asRun, task, HOLD);
      await fail(turn);
      expect(await needOf(agent, room)).toBeUndefined();

      // The Task coming back is what wakes it, for what happened to the Task: no turn is done again.
      await change(world.owner, task, { status: "in_progress" });
      const need = await needOf(agent, room);
      expect(need?.retry).toBeUndefined();
      expect(need?.causes.length).toBeGreaterThan(0);
      expect(need?.causes.map((cause) => cause.id)).not.toContain(early.id);
    });

    it("shows what the agent was asked and answered again, without asking it again", async () => {
      const task = await newTask(world.owner, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await change(other, task, { status: "in_progress" });
      const waiting = await change(other, task, asks(agent, "Which schema?"));
      const meant = await say(other, task.ref, "I mean the importer's");
      const turn = await begin(agent, room);
      expect(turn.delivery.text).toContain("You are asked.");
      expect((await api.answerTask(turn.asRun, task.ref, { answer: "The second one." }, { upToSeq: meant.conv_seq })).status).toBe(200);
      await fail(turn);

      expect(await needOf(agent, room)).toMatchObject({ causes: [], retry: { through: meant.conv_seq } });
      const again = await deliveryTo(agent, room);
      expect(shownIn(again, room)).toEqual([meant.conv_seq - 1, meant.conv_seq]);
      expect(again?.text).toContain("Which schema?");
      expect(again?.text).not.toContain("You are asked.");
      expect(again).toMatchObject({ causes: [], fromHuman: false });
      // Nor in the Task's block of a new Run, nor in what the agent still owes.
      const fresh = await firstDelivery(room);
      expect(fresh?.text).not.toContain("You are asked.");
      expect((await rowOf(agent, waiting.waiting_event_id ?? ""))?.settledHow).toBe("answered");
    });

    it.each([
      ["what was said meanwhile", { saidMeanwhile: true }],
      ["mentions before and after it", { namedBefore: true, saidMeanwhile: true }],
    ])("does not show it a question answered from elsewhere that it was not given, with %s (T-1529:22)", async (_, before) => {
      const { task, room, early } = await answeredElsewhere(before);
      const later = await say(world.owner, task.ref, `@${agent.handle} please check the exporter too`);
      const turn = await begin(agent, room);
      const given = [...(early === undefined ? [] : [early.conv_seq]), later.conv_seq];
      expect(shownIn(turn.delivery, room)).toEqual(given);
      await fail(turn);
      const fresh = await firstDelivery(room);
      expect(fresh?.causes).toEqual(turn.delivery.causes);
      expect(shownIn(fresh, room)).toEqual(given);
    });

    it("does not show it a question that an earlier turn of its Run answered, and that it was not given", async () => {
      const task = await newTask(world.owner, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await change(other, task, { status: "in_progress" });
      await say(world.owner, task.ref, `@${agent.handle} check the logs`);
      const first = await begin(agent, room);
      // Both come while that turn is under way. It reads the question alone, and answers it.
      const second = await say(world.owner, task.ref, `@${agent.handle} and the exporter`);
      const waiting = await change(other, task, asks(agent, "Which schema?"));
      const meant = await say(other, task.ref, "I mean the importer's");
      expect((await api.read(first.asRun, task.ref, `?after=${second.conv_seq}`)).status).toBe(200);
      expect((await api.answerTask(first.asRun, task.ref, { answer: "The second one." }, { upToSeq: meant.conv_seq })).status).toBe(200);
      await inTx((tx) => acknowledgeDeliveries(tx, agent.id, { [room]: pendingOf(first.delivery) }, { markRead: true, runId: first.id }));
      expect((await rowOf(agent, waiting.waiting_event_id ?? ""))?.settledHow).toBe("answered");

      const later = await say(world.owner, task.ref, `@${agent.handle} any news?`);
      const next = await deliveryTo(agent, room);
      if (next === undefined) throw new Error("the mentions call on the agent");
      expect(shownIn(next, room)).toEqual([second.conv_seq, later.conv_seq]);
      // The same Run's next turn.
      await inTx((tx) => tx.update(runs).set({ turnFrom: next.from, pendingDeliveries: { [room]: pendingOf(next) } }).where(eq(runs.id, first.id)));
      await fail({ ...first, delivery: next });
      expect(shownIn(await deliveryTo(agent, room), room)).toEqual([second.conv_seq, later.conv_seq]);
    });

    it("shows it what the agent answered in a turn before that failed too, and not what it answered from elsewhere since", async () => {
      const task = await newTask(world.owner, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await change(other, task, { status: "in_progress" });
      const asked = await change(other, task, asks(agent, "Which schema?"));
      const turn = await begin(agent, room);
      expect((await api.answerTask(turn.asRun, task.ref, { answer: "The second one." }, { upToSeq: 1000 })).status).toBe(200);
      await fail(turn);
      const question = turn.delivery.seen.flatMap((place) => place.messages).find((message) => message.id === asked.waiting_event_id)?.conv_seq;
      const again = await begin(agent, room);
      expect(shownIn(again.delivery, room)).toEqual([question]);
      const anew = await change(other, task, asks(agent, "Which importer?"));
      await fail(again);
      const third = await begin(agent, room);
      expect(third.delivery.causes).toEqual([anew.waiting_event_id]);
      expect(shownIn(third.delivery, room)).toContain(question);
      // Still to be answered as that turn fails: another session's answer is not one the turn gave.
      await fail(third);
      expect((await api.answerTask(agent, task.ref, { answer: "The new one." }, { upToSeq: 1000 })).status).toBe(200);
      expect(shownIn(await deliveryTo(agent, room), room)).toEqual([question]);
    });

    it("points it again to what was said with a question and is too long to show", async () => {
      const task = await newTask(world.owner, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await change(other, task, { status: "in_progress" });
      await change(other, task, asks(agent, "Which schema?"));
      const long = await say(world.owner, task.ref, "Mind every one of these. ".repeat(1_500));
      const turn = await begin(agent, room);
      expect(shownIn(turn.delivery, room)).not.toContain(long.conv_seq);
      expect(turn.delivery.pending.announced?.map((message) => message.id)).toEqual([long.id]);
      expect((await api.answerTask(turn.asRun, task.ref, { answer: "The second one." }, { upToSeq: long.conv_seq })).status).toBe(200);
      await fail(turn);
      expect((await deliveryTo(agent, room))?.text).toContain(`pier read '${task.ref}' --after ${long.conv_seq - 1}`);
    });

    it.each([HOLD, { status: "done", result: "All done." }])(
      "is not done again in a Task the agent has now for what that Task asked it before, once $status (T-1529:22)",
      async (body) => {
        const { task, room } = await answeredElsewhere();
        expect(await needOf(agent, room)).toBeUndefined();
        await change(world.owner, task, { assignee: agent.handle, status: "in_progress" });
        const turn = await begin(agent, room);
        await change(turn.asRun, task, body);
        await fail(turn);
        expect(await needOf(agent, room)).toBeUndefined();
      },
    );

    it("shows again a mention in a channel that the turn answered in its thread", async () => {
      const named = await say(world.owner, channel, `@${agent.handle} can you look at the importer?`);
      const turn = await begin(agent, world.channelId);
      await say(turn.asRun, `${channel}:${named.conv_seq}`, "On it", { [SEEN_PARENT_FROM_SEQ_HEADER]: "0" });
      await fail(turn);
      expect((await rowOf(agent, named.id))?.settledHow).toBe("answered");
      expect(shownIn(await deliveryTo(agent, world.channelId), world.channelId)).toEqual([named.conv_seq]);
    });

    it("shows again a reply in a thread that the turn answered, though the agent follows the thread no more", async () => {
      const topic = await say(world.owner, channel, `@${agent.handle} can you look at the importer?`);
      const thread = `${channel}:${topic.conv_seq}`;
      const first = await begin(agent, world.channelId);
      const on = await say(first.asRun, thread, "On it", { [SEEN_PARENT_FROM_SEQ_HEADER]: "0" });
      await endWell(agent, first);
      const said = await say(world.owner, thread, "And the exporter too");
      const turn = await begin(agent, on.conversation_id);
      expect(shownIn(turn.delivery, on.conversation_id)).toContain(said.conv_seq);
      await reply(turn, thread, "Will do");
      expect((await api.watch(turn.asRun, thread, false)).status).toBe(200);
      await fail(turn);
      expect((await rowOf(agent, said.id))?.settledHow).toBe("answered");
      expect(shownIn(await deliveryTo(agent, on.conversation_id), on.conversation_id)).toContain(said.conv_seq);
    });

    it("shows again the brief the agent wrote itself in another session, once the turn has answered there", async () => {
      const task = await newTask(agent, { assignee: agent.handle });
      const room = task.workroom_conversation_id;
      const turn = await begin(agent, room);
      expect(shownIn(turn.delivery, room)).toEqual([1, 2]);
      await reply(turn, task.ref, "Starting");
      await fail(turn);
      expect(shownIn(await deliveryTo(agent, room), room)).toEqual([1, 2]);
    });

    describe("given that a question went unanswered", () => {
      it("is done again and shown it while the question stands, though its own row is settled", async () => {
        const { room, told, turn } = await toldAndReplied();
        await fail(turn);
        expect(await needOf(agent, room)).toMatchObject({ causes: [], retry: { through: told.convSeq } });
        const again = await deliveryTo(agent, room);
        expect(shownIn(again, room)).toContain(told.convSeq);
        expect(again).toMatchObject({ causes: [], fromHuman: false });
      });

      it("is not done again once the turn has asked something else instead", async () => {
        const { task, room, turn } = await toldAndReplied();
        const anew = await change(turn.asRun, task, asks(other, "Then which importer?"));
        await fail(turn);
        expect(await needOf(agent, room)).toBeUndefined();
        // The one asked is asked the new question; the reminder of the one before went with it.
        const reminder = await eventCiting(room, REMINDS_KEY);
        expect((await rowOf(other, reminder.id))?.settledHow).toBe("replaced");
        const causes = (await needOf(other, room))?.causes.map((cause) => cause.id);
        expect(causes).toContain(anew.waiting_event_id);
        expect(causes).not.toContain(reminder.id);
      });

      it("is not shown it any more with what a person says once the question was replaced (T-1529:15)", async () => {
        const { task, room, turn } = await toldAndReplied();
        await change(turn.asRun, task, asks(other, "Which importer?"));
        await fail(turn);
        expect(await needOf(agent, room)).toBeUndefined();
        const newest = await say(world.owner, task.ref, "Please review");
        const fresh = await firstDelivery(room);
        expect(fresh?.text).toContain(newest.content);
        expect(fresh?.text).not.toContain("has not answered");
        expect(fresh?.causes).toEqual([newest.id]);
      });
    });

    describe("given the reminder of a question and a mention", () => {
      it.each(["answered", "withdrawn"])("is done again for the mention, and shown it alone, once the question is %s (T-1779)", async (how) => {
        const { task, room } = await reminded();
        const mention = await say(world.owner, task.ref, `@${agent.handle} please check the exporter too`);
        const turn = await begin(agent, room);
        if (how === "answered") {
          expect((await api.answerTask(turn.asRun, task.ref, { answer: "The second one." }, { upToSeq: mention.conv_seq })).status).toBe(200);
        } else {
          await change(other, task, { status: "in_progress" });
        }
        await fail(turn);
        expect((await needOf(agent, room))?.causes.map((cause) => cause.id)).toEqual([mention.id]);
        const fresh = await firstDelivery(room);
        expect(shownIn(fresh, room)).toEqual([mention.conv_seq]);
        expect(fresh?.text).not.toContain("still waits for your answer");
        expect(fresh).toMatchObject({ causes: [mention.id], fromHuman: true });
      });

      it.each(["answered", "withdrawn"])("is shown one recorded before T-1779 alone, and woken by nothing, once the question is %s (T-1529:15)", async (how) => {
        const { task, room, reminder } = await reminded();
        const mention = await say(world.owner, task.ref, `@${agent.handle} please check the exporter too`);
        await recordedAsAsked(mention.id, task.id);
        const turn = await begin(agent, room);
        expect(shownIn(turn.delivery, room)).toEqual([reminder.convSeq, mention.conv_seq]);
        if (how === "answered") {
          expect((await api.answerTask(turn.asRun, task.ref, { answer: "The second one." }, { upToSeq: mention.conv_seq })).status).toBe(200);
        } else {
          await change(other, task, { status: "in_progress" });
        }
        await fail(turn);
        expect((await rowOf(agent, mention.id))?.settledHow).toBe(how);
        expect(await needOf(agent, room)).toMatchObject({ causes: [], retry: { through: mention.conv_seq } });
        const fresh = await firstDelivery(room);
        expect(shownIn(fresh, room)).toEqual([mention.conv_seq]);
        expect(fresh?.text).toContain(mention.content);
        expect(fresh?.text).not.toContain("still waits for your answer");
        expect(fresh).toMatchObject({ causes: [], fromHuman: false });
      });

      it("is shown both again while the question stands", async () => {
        const { task, room, reminder } = await reminded();
        const mention = await say(world.owner, task.ref, `@${agent.handle} please check the exporter too`);
        await fail(await begin(agent, room));
        const again = await firstDelivery(room);
        expect(shownIn(again, room)).toEqual([reminder.convSeq, mention.conv_seq]);
        expect(again?.causes).toEqual([reminder.id, mention.id]);
      });
    });

    it("keeps what it was given on record until it is done again, however long ago that was settled (T-1529:8)", async () => {
      const { task, room, said } = await answeredThenFailed();
      // As old, and given to no turn that failed: the brief of the same Task.
      const brief = (await database.db.select().from(messages).where(and(eq(messages.conversationId, room), eq(messages.convSeq, 2))))[0];
      expect((await rowOf(agent, brief?.id ?? ""))?.settledHow).toBe("given");

      await cleanUp();
      expect(await rowOf(agent, brief?.id ?? "")).toBeUndefined();
      expect(await needOf(agent, room)).toMatchObject({ retry: { through: said.conv_seq } });
      const again = await begin(agent, room);
      expect(shownIn(again.delivery, room)).toEqual([said.conv_seq]);

      // Done again well, it is past: `retry_through` stays on the failed Run, and holds nothing any more.
      await endWell(agent, again);
      expect(await needOf(agent, room)).toBeUndefined();
      await cleanUp();
      expect(await rowOf(agent, said.id)).toBeUndefined();
      expect((await api.task(world.owner, task.ref)).body.task.status).toBe("waiting");
    });

    describe("31 days after what it was given was settled", () => {
      it("leaves nothing on record when it closed the Task before it failed, as it is not done again (T-1529:30)", async () => {
        const task = await newTask(world.owner, { assignee: agent.handle });
        const room = task.workroom_conversation_id;
        const turn = await begin(agent, room);
        const [cause = ""] = turn.delivery.causes;
        await change(turn.asRun, task, { status: "in_progress" });
        await change(turn.asRun, task, { status: "done", result: "All done." });
        await fail(turn);
        expect(await needOf(agent, room)).toBeUndefined();
        expect((await rowOf(agent, cause))?.settledHow).toBe("closed");
        await cleanUp();
        expect(await rowOf(agent, cause)).toBeUndefined();
        expect(await needOf(agent, room)).toBeUndefined();
      });

      it("leaves nothing on record when its workroom became the agent's own meanwhile", async () => {
        const task = await newTask(world.owner, { assignee: other.handle });
        const room = task.workroom_conversation_id;
        await change(other, task, { status: "in_progress" });
        const asked = await change(other, task, asks(agent, "Which schema?"));
        const turn = await begin(agent, room);
        expect((await api.answerTask(turn.asRun, task.ref, { answer: "The second one." }, { upToSeq: 1000 })).status).toBe(200);
        await fail(turn);
        expect((await needOf(agent, room))?.retry).toBeDefined();
        await change(world.owner, task, { assignee: agent.handle });
        await change(world.owner, task, { status: "done", result: "All done." });
        expect(await needOf(agent, room)).toBeUndefined();
        await cleanUp();
        expect(await rowOf(agent, asked.waiting_event_id ?? "")).toBeUndefined();
      });

      it("keeps what a person said once the Task was closed, which it answered and is done again for (T-1529:30)", async () => {
        const task = await taskAtWork();
        const room = task.workroom_conversation_id;
        await change(agent, task, { status: "done", result: "All done." });
        const said = await say(world.owner, task.ref, "Can you explain the result?");
        const turn = await begin(agent, room);
        await reply(turn, task.ref, "Yes, one moment.");
        await fail(turn);
        expect((await rowOf(agent, said.id))?.settledHow).toBe("answered");
        // Not what was as far into another conversation, and is done with too.
        let elsewhere = await say(world.owner, channel, `@${agent.handle} hello`);
        while (elsewhere.conv_seq < said.conv_seq) elsewhere = await say(world.owner, channel, `@${agent.handle} hello`);
        await endWell(agent, await begin(agent, world.channelId));
        expect((await rowOf(agent, elsewhere.id))?.settledHow).toBe("given");
        await cleanUp();
        expect(await rowOf(agent, elsewhere.id)).toBeUndefined();
        expect(await needOf(agent, room)).toMatchObject({ causes: [], retry: { through: said.conv_seq } });
        expect(shownIn(await deliveryTo(agent, room), room)).toContain(said.conv_seq);
      });

      it("keeps what named the agent while it was under way, and it answered too, until it is done again", async () => {
        const task = await newTask(world.owner, { assignee: other.handle });
        const room = task.workroom_conversation_id;
        const toOther = await begin(other, room);
        await endWell(other, toOther);
        const named = await say(world.owner, task.ref, `@${agent.handle} check the logs`);
        const turn = await begin(agent, room);
        const meanwhile = await say(world.owner, task.ref, `@${agent.handle} and the exporter`);
        await reply(turn, task.ref, "On both");
        await fail(turn);
        expect(await needOf(agent, room)).toMatchObject({ causes: [], retry: { through: named.conv_seq } });
        expect(shownIn(await deliveryTo(agent, room), room)).toEqual([named.conv_seq, meanwhile.conv_seq]);
        await cleanUp();
        // What another agent was given there is done with, and goes.
        for (const cause of toOther.delivery.causes) expect(await rowOf(other, cause)).toBeUndefined();
        const again = await begin(agent, room);
        expect(shownIn(again.delivery, room)).toEqual([named.conv_seq, meanwhile.conv_seq]);
        await endWell(agent, again);
        await cleanUp();
        for (const cause of [named, meanwhile]) expect(await rowOf(agent, cause.id)).toBeUndefined();
      });
    });
  });

  describe(`what a delivery shows besides what brings it, ${where} (T-1529)`, () => {
    it("shows an agent the brief it wrote for another that handed the Task to it", async () => {
      const task = await newTask(agent, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await endWell(other, await begin(other, room));
      await change(world.owner, task, { assignee: agent.handle });

      const [created, brief] = [1, 2];
      const given = await deliveryTo(agent, room);
      expect(shownIn(given, room)).toEqual([created, brief, 3]);
      // The handover alone brings it.
      expect(given?.causes).toHaveLength(1);
      expect(given?.fromHuman).toBe(true);
    });

    it("shows with a person's word what the agent did to its Task too many hops on, which wakes nobody and changes no hop", async () => {
      const task = await taskAtWork();
      const room = task.workroom_conversation_id;
      const far = await inTx((tx) => startRun(tx, world, { targetConversationId: world.channelId, wakeDepth: taskWakeDepthLimit(DEFAULT_WAKE_DEPTH_LIMIT) - 1 }));
      await change(far.asRun, task, { title: "Ship the exporter" });
      expect(await needOf(agent, room)).toBeUndefined();
      expect(await deliveryTo(agent, room)).toBeUndefined();

      const said = await say(world.owner, task.ref, "Go on");
      const given = await deliveryTo(agent, room);
      expect(given?.text).toContain("Ship the exporter");
      expect(given).toMatchObject({ causes: [said.id], fromHuman: true, wakeDepth: 0 });
    });

    it("leaves what named the agent in a Task it handed on to whoever has the Task now", async () => {
      const task = await taskAtWork();
      const room = task.workroom_conversation_id;
      const before = await say(world.owner, task.ref, `@${agent.handle} mind the schema`);
      await change(world.owner, task, { assignee: other.handle });
      const after = await say(world.owner, task.ref, `@${agent.handle} can you help out?`);

      const given = await deliveryTo(agent, room);
      expect(shownIn(given, room)).toEqual([after.conv_seq]);
      expect((await needOf(other, room))?.causes.map((cause) => cause.id)).toContain(before.id);
    });

    it("shows with a later mention one from before T-1779 that the agent was never given, though it was withdrawn with its question", async () => {
      const task = await newTask(world.owner, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await change(other, task, { status: "in_progress" });
      await change(other, task, asks(agent, "Which schema?"));
      const early = await say(world.owner, task.ref, `@${agent.handle} please check the exporter too`);
      await recordedAsAsked(early.id, task.id);
      await say(world.owner, task.ref, "The importer can wait");
      await change(other, task, { status: "in_progress" });
      // Withdrawn with the question, it wakes nobody by itself.
      expect((await rowOf(agent, early.id))?.settledHow).toBe("withdrawn");
      expect(await needOf(agent, room)).toBeUndefined();
      const later = await say(world.owner, task.ref, `@${agent.handle} any news?`);
      const given = await firstDelivery(room);
      expect(shownIn(given, room)).toEqual([early.conv_seq, later.conv_seq]);
      expect(given?.causes).toEqual([later.id]);
    });

    it.each([{ watching: false }, { watching: true }])("shows with one still owed in a channel a later one the agent answered from elsewhere (watching: $watching)", async ({ watching }) => {
      if (watching) expect((await api.watch(agent, channel, true)).status).toBe(200);
      const { workroom_conversation_id: room } = await newTask(world.owner, { assignee: other.handle });
      const [early, late] = [
        await say(world.owner, channel, watching ? "The importer is slow" : `@${agent.handle} the importer is slow`),
        await say(world.owner, channel, watching ? "So is the exporter" : `@${agent.handle} so is the exporter`),
      ];
      const elsewhere = await inTx((tx) => startRun(tx, world, { targetConversationId: room }));
      await say(elsewhere.asRun, `${channel}:${late.conv_seq}`, "On it", { [SEEN_PARENT_FROM_SEQ_HEADER]: String(late.conv_seq - 1) });
      expect((await rowOf(agent, late.id))?.settledHow).toBe("answered");
      const given = await deliveryTo(agent, world.channelId);
      expect(shownIn(given, world.channelId)).toEqual([early.conv_seq, late.conv_seq]);
      expect(given?.causes).toEqual([early.id]);
    });

    it("shows with one still owed in a channel a later wake of the agent's own that it read and is done with", async () => {
      await say(world.owner, channel, `@${agent.handle} the importer is slow`);
      const turn = await begin(agent, world.channelId);
      const missed = await say(world.owner, channel, `@${agent.handle} so is the exporter`);
      const now = new Date();
      await database.db.insert(wakes).values({ agentId: agent.id, conversationId: world.channelId, dueAt: new Date(now.getTime() - 60_000), reason: "look at the build", wakeDepth: 1, setSeq: 0 });
      await fireDueWakes(database.db, now);
      // It reads on from the wake, past what was said before it.
      const [woken] = (await api.read(turn.asRun, channel, `?after=${missed.conv_seq}`)).body.messages;
      await endWell(agent, turn);
      expect((await rowOf(agent, woken?.id ?? ""))?.settledHow).toBe("read");
      const given = await deliveryTo(agent, world.channelId);
      expect(shownIn(given, world.channelId)).toEqual([missed.conv_seq, woken?.conv_seq]);
      expect(given?.causes).toEqual([missed.id]);
    });

    it("does not bring back with a later mention a question the agent answered from elsewhere", async () => {
      const task = await newTask(world.owner, { assignee: other.handle });
      const room = task.workroom_conversation_id;
      await change(other, task, { status: "in_progress" });
      const waiting = await change(other, task, asks(agent, "Which schema?"));
      const meant = await say(world.owner, task.ref, "The importer's");
      expect((await api.answerTask(agent, task.ref, { answer: "The second one." }, { upToSeq: meant.conv_seq })).status).toBe(200);
      expect((await rowOf(agent, waiting.waiting_event_id ?? ""))?.settledHow).toBe("answered");
      const later = await say(world.owner, task.ref, `@${agent.handle} any news?`);
      const given = await firstDelivery(room);
      expect(shownIn(given, room)).toEqual([later.conv_seq]);
      expect(given?.causes).toEqual([later.id]);
    });

    it("does not bring one back either once the agent had the Task, handed it on itself, and that turn failed", async () => {
      const { task, room } = await answeredElsewhere({ saidMeanwhile: true });
      await change(world.owner, task, { assignee: agent.handle, status: "in_progress" });
      // Its Task's Run is shown all that was said there, and works on after it handed the Task on.
      const turn = await begin(agent, room);
      await change(turn.asRun, task, { assignee: other.handle });
      await fail(turn);
      const later = await say(world.owner, task.ref, `@${agent.handle} any news?`);
      expect(shownIn(await firstDelivery(room), room)).toEqual([later.conv_seq]);
    });

    it("does not bring back what the agent answered in a Task it then handed on itself, once that turn failed", async () => {
      const task = await taskAtWork();
      const room = task.workroom_conversation_id;
      const said = await say(world.owner, task.ref, "And the exporter too");
      const turn = await begin(agent, room);
      await reply(turn, task.ref, "Better for another");
      await change(turn.asRun, task, { title: "Ship the exporter", assignee: other.handle });
      await fail(turn);
      expect((await rowOf(agent, said.id))?.settledHow).toBe("answered");
      const later = await say(world.owner, task.ref, `@${agent.handle} any news?`);
      expect(shownIn(await firstDelivery(room), room)).toEqual([later.conv_seq]);
    });

    it("leaves out the reminder of a question that the same agent was asked anew since", async () => {
      const { task, room, reminder } = await reminded();
      const anew = await change(other, task, asks(agent, "Which importer?"));
      expect((await rowOf(agent, reminder.id))?.settledHow).toBe("replaced");
      const given = await firstDelivery(room);
      expect(given?.causes).toEqual([anew.waiting_event_id]);
      expect(given?.text).toContain("Which importer?");
      expect(shownIn(given, room)).not.toContain(reminder.convSeq);
    });
  });
}
