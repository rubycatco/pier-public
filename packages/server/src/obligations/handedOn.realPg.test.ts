/**
 * What an agent owes of what was said in a Task's workroom before it got the Task, having been asked something there or
 * spoken there itself (T-1786). Said to the one that has the Task and to the one it asks, a message is owed by both, and
 * by the second only while it is asked; given the Task, that one is to hear it once, unless a turn of its own was done
 * with it. On a real Postgres server alone, to run once in CI: the rule is a statement in SQL (settle.ts `handOn`).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SEEN_UP_TO_SEQ_HEADER, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { obligations } from "../db/schema.ts";
import { createActor, createRealPgDatabase, joinConversation, seedWorkspace, startRun, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery, type Delivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries, endRun, keepForRetry, pendingOf } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

/** Who asks something of the API: a person, an agent, or a Run of its. */
type Caller = Parameters<ApiClient["updateTask"]>[0];

/** What a delivery shows, and what is too long for any: that one says where to read it. */
const SHORT = "Do not publish yet.";
const LONG = "Do not publish yet. ".repeat(2_000);

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let world: Workspace;
/** The agent that has the Task to begin with, and the one that gets it. */
let first: TestActor;
let next: TestActor;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await server.drop();
});
beforeEach(async () => {
  world = await inTx(seedWorkspace);
  first = world.agent;
  next = await inTx(async (tx) => {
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

/** What Pier would hand the agent in the workroom now: for which Task's Run, and the messages that bring it. */
const handed = async (who: TestActor, task: TaskDto) => {
  const need = (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).find((each) => each.agentId === who.id && each.conversationId === task.workroom_conversation_id);
  return need === undefined ? undefined : { taskId: need.taskId, causes: need.causes.map((cause) => cause.id) };
};

/** A turn in flight, given what the orchestrator would give it: in the Task's own Run when the agent has the Task. */
async function begin(who: TestActor, task: TaskDto): Promise<Turn> {
  const conversationId = task.workroom_conversation_id;
  const need = await handed(who, task);
  const delivery = await composeDelivery(database.db, who, conversationId, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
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

/** The turn failed, and is to be done again. */
const fail = (turn: Turn): Promise<void> =>
  inTx(async (tx) => {
    const ended = await endRun(tx, turn.id, "failed", new Date());
    if (ended === undefined) throw new Error("the Run was live");
    await keepForRetry(tx, ended, "it broke");
  });

/** The turn ended well, or (`stopped`) was stopped, which counts as given what it was handed. */
const end = (who: TestActor, turn: Turn, how: "well" | "stopped" = "well"): Promise<void> =>
  inTx(async (tx) => {
    const ended = await endRun(tx, turn.id, "stopped", new Date());
    if (ended === undefined) throw new Error("the Run was live");
    // As the daemon reports it, dated after all that the turn read.
    const ending = { toCome: {}, endedAt: new Date(Date.now() + 1_000).toISOString() };
    await acknowledgeDeliveries(tx, who.id, ended.pending, { markRead: how === "well", runId: turn.id, ...(how === "well" ? { ending } : {}) });
  });

const say = async (caller: Caller, task: TaskDto, content: string, headers: Record<string, string> = {}) => {
  const sent = await api.send(caller, task.ref, { content, force: true }, headers);
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return sent.body.message;
};
const change = async (caller: Caller, task: TaskDto, body: unknown): Promise<void> => {
  const changed = await api.updateTask(caller, task.ref, body);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
};
const giveTo = (who: TestActor, task: TaskDto) => change(world.owner, task, { assignee: who.handle });
const withdraw = (task: TaskDto) => change(world.owner, task, { status: "in_progress" });

const rowOf = async (debtor: TestActor, causeId: string) =>
  (await database.db.select().from(obligations).where(and(eq(obligations.debtorId, debtor.id), eq(obligations.causeId, causeId))))[0];
const OPEN_AS_ASSIGNEE = { reason: "workroom", settledAt: null, settledHow: null, settledRunId: null };

/** The first agent's Task at work, all it was given so far done with. */
async function taskAtWork(): Promise<TaskDto> {
  const { task } = (await api.createTask(world.owner, { title: "Ship the importer", brief: "Ship it.", assignee: first.handle })).body;
  const turn = await begin(first, task);
  await change(turn.asRun, task, { status: "in_progress" });
  await end(first, turn);
  return task;
}

/** Such a Task that asks the next agent something, and what a person said there then, which nobody was given yet. */
async function askedAndTold(content = SHORT) {
  const task = await taskAtWork();
  await change(world.owner, task, { status: "waiting", waiting_on: "answer", waiting_for: next.handle, waiting_note: "Which schema?" });
  const said = await say(world.owner, task, content);
  expect([(await rowOf(first, said.id))?.reason, (await rowOf(next, said.id))?.reason]).toEqual(["workroom", "asked_chat"]);
  return { task, said };
}

/** Given the Task, the agent is handed the message in the Task's own Run, for what it is to it now, and once that turn ended no more. */
async function hearsItOnce(task: TaskDto, causeId: string) {
  expect(await rowOf(first, causeId)).toMatchObject({ settledHow: "handed_on" });
  expect(await rowOf(next, causeId)).toMatchObject(OPEN_AS_ASSIGNEE);
  expect(await handed(next, task)).toEqual({ taskId: task.id, causes: expect.arrayContaining([causeId]) });
  const turn = await begin(next, task);
  expect(turn.delivery.causesHere).toContain(causeId);
  await end(next, turn);
  expect(await rowOf(next, causeId)).toMatchObject({ settledHow: "given", settledRunId: turn.id });
  expect(await handed(next, task)).toBeUndefined();
}

const causesFor = async (who: TestActor, task: TaskDto) => (await handed(who, task))?.causes ?? [];

describe("what an agent owes once a Task is given to it", () => {
  describe.each([
    ["once it is asked no more", true],
    ["while it is still asked", false],
  ])("given it %s", (_when, askedNoMore) => {
    const give = async (task: TaskDto) => {
      if (askedNoMore) await withdraw(task);
      await giveTo(next, task);
    };

    it("hears what was said while it was asked, which no turn was given", async () => {
      const { task, said } = await askedAndTold();
      await give(task);
      // Also while the Task waits for the owner, who is asked instead.
      await hearsItOnce(task, said.id);
    });

    it("hears what a turn of its own was given that failed", async () => {
      const { task, said } = await askedAndTold();
      await fail(await begin(next, task));
      await give(task);
      await hearsItOnce(task, said.id);
    });

    it("does not hear again what a turn of its own was done with", async () => {
      const { task, said } = await askedAndTold();
      const turn = await begin(next, task);
      await end(next, turn);
      await give(task);
      expect(await rowOf(next, said.id)).toMatchObject({ settledHow: "given", settledRunId: turn.id });
      expect(await causesFor(next, task)).not.toContain(said.id);
    });

    it("does not hear again what it replied to there", async () => {
      const { task, said } = await askedAndTold();
      const turn = await begin(next, task);
      await say(turn.asRun, task, "Understood.", { [SEEN_UP_TO_SEQ_HEADER]: String(said.conv_seq) });
      await fail(turn);
      await give(task);
      expect(await rowOf(next, said.id)).toMatchObject({ settledHow: "answered", settledRunId: turn.id });
      expect(await causesFor(next, task)).not.toContain(said.id);
    });

    it.each([
      ["shown", "ends well", SHORT, "well"],
      ["shown", "is stopped", SHORT, "stopped"],
      ["told where to read", "ends well", LONG, "well"],
    ] as const)("leaves what a turn of its own in flight was %s to that turn, which %s", async (given, _ends, content, how) => {
      const { task, said } = await askedAndTold(content);
      const turn = await begin(next, task);
      const { shown = [], announced = [] } = pendingOf(turn.delivery);
      expect((given === "shown" ? shown : announced).map(({ id }) => id)).toContain(said.id);
      await give(task);
      expect(await rowOf(next, said.id)).toMatchObject({ ...OPEN_AS_ASSIGNEE, givenRunId: turn.id });
      expect(await causesFor(next, task)).not.toContain(said.id);
      await end(next, turn, how);
      expect(await rowOf(next, said.id)).toMatchObject({ settledHow: "given", settledRunId: turn.id });
      expect(await causesFor(next, task)).not.toContain(said.id);
    });

    it("hears what a turn of its own in flight was given, once that turn fails", async () => {
      const { task, said } = await askedAndTold();
      const turn = await begin(next, task);
      await give(task);
      expect(await causesFor(next, task)).not.toContain(said.id);
      await fail(turn);
      await hearsItOnce(task, said.id);
    });
  });

  it("hears what no turn of its own was shown, though a later message there was given to one", async () => {
    const { task, said } = await askedAndTold();
    await withdraw(task);
    const named = await say(world.owner, task, `@${next.handle} have a look at the exporter too.`);
    const turn = await begin(next, task);
    expect(turn.delivery.causesHere).toEqual([named.id]);
    await end(next, turn);
    expect(await rowOf(next, said.id)).toMatchObject({ settledHow: "withdrawn", settledRunId: null });

    await giveTo(next, task);
    await hearsItOnce(task, said.id);
  });

  it.each([
    ["shown", "ended well", SHORT, "well"],
    ["shown", "was stopped", SHORT, "stopped"],
    ["told where to read", "ended well", LONG, "well"],
  ] as const)("does not hear again what a turn of its own was %s before the question ended, once that turn %s", async (_given, _ended, content, how) => {
    const { task, said } = await askedAndTold(content);
    const turn = await begin(next, task);
    await withdraw(task);
    await end(next, turn, how);
    expect(await rowOf(next, said.id)).toMatchObject({ reason: "asked_chat", settledHow: "withdrawn", settledRunId: turn.id });

    await giveTo(next, task);
    expect(await causesFor(next, task)).not.toContain(said.id);
  });

  it.each([
    ["does not hear again", "ended well", "well"],
    ["hears", "was stopped", "stopped"],
  ] as const)("%s what its Run read there before the question ended, once that turn %s", async (hears, _ended, how) => {
    const { task } = await askedAndTold();
    const turn = await begin(next, task);
    const later = await say(world.owner, task, "Nor on Friday.");
    expect((await api.read(turn.asRun, task.ref)).status).toBe(200);
    expect(await rowOf(next, later.id)).toMatchObject({ settledAt: null, givenRunId: turn.id });
    await withdraw(task);
    await end(next, turn, how);

    await giveTo(next, task);
    expect((await causesFor(next, task)).includes(later.id)).toBe(hears === "hears");
  });

  it("hears again what it passed on while it had the Task, whatever a turn that answers a question there shows with it", async () => {
    const task = await taskAtWork();
    const said = await say(world.owner, task, SHORT);
    await giveTo(next, task);
    await giveTo(first, task);
    expect(await rowOf(next, said.id)).toMatchObject({ reason: "workroom", settledHow: "handed_on" });
    await change(world.owner, task, { status: "waiting", waiting_on: "answer", waiting_for: next.handle, waiting_note: "Which schema?" });
    const turn = await begin(next, task);
    expect(pendingOf(turn.delivery).shown?.map(({ id }) => id)).toContain(said.id);

    await giveTo(next, task);
    expect(await causesFor(next, task)).toContain(said.id);
  });

  it("hears what was said while it was asked, though it answered the question without being given it", async () => {
    const task = await taskAtWork();
    await change(world.owner, task, { status: "waiting", waiting_on: "answer", waiting_for: next.handle, waiting_note: "Which schema?" });
    const turn = await begin(next, task);
    const said = await say(world.owner, task, "Do not publish yet.");
    expect((await api.answerTask(turn.asRun, task.ref, { answer: "v2." }, { upToSeq: said.conv_seq - 1 })).status).toBe(200);
    await end(next, turn);
    expect(await rowOf(next, said.id)).toMatchObject({ settledHow: "answered", settledRunId: null });

    await giveTo(next, task);
    await hearsItOnce(task, said.id);
  });

  it("keeps what names it as a mention, and the question that ended as it ended", async () => {
    const { task } = await askedAndTold();
    const named = await say(world.owner, task, `@${next.handle} have a look at the exporter too.`);
    const [question] = await database.db.select().from(obligations).where(and(eq(obligations.debtorId, next.id), eq(obligations.reason, "question")));
    if (question === undefined) throw new Error("nothing was asked");
    // Both are the former assignee's to hear of as well, and passed on.
    expect(await causesFor(first, task)).toContain(named.id);
    expect(await rowOf(first, question.causeId)).toMatchObject({ reason: "task_change", settledAt: null });
    await withdraw(task);
    await giveTo(next, task);
    expect(await rowOf(next, named.id)).toMatchObject({ reason: "mention", settledAt: null });
    expect(await rowOf(next, question.causeId)).toMatchObject({ reason: "question", settledHow: "withdrawn" });
  });

  it("hears it as many hops on as the handover, when a turn of the former assignee's was given it (T-1779)", async () => {
    const { task, said } = await askedAndTold();
    await withdraw(task);
    const turn = await begin(first, task);
    expect(turn.delivery.causesHere).toContain(said.id);
    await change(turn.asRun, task, { assignee: next.handle });
    expect(await rowOf(next, said.id)).toMatchObject({ ...OPEN_AS_ASSIGNEE, depth: 1 });
  });

  it("does not hear its own words, but what others said and what it did to the Task itself", async () => {
    const task = await taskAtWork();
    const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: next.id, targetConversationId: world.channelId }));
    const own = await say(elsewhere.asRun, task, "It fails on empty files.");
    const others = await say(world.owner, task, "Use the staging bucket.");
    await change(elsewhere.asRun, task, { title: "Ship the importer for empty files" });
    const renamed = (await causesFor(first, task)).at(-1) ?? "";
    expect(await causesFor(first, task)).toEqual([own.id, others.id, renamed]);
    await change(world.owner, task, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "Skip them or fail?" });

    await giveTo(next, task);
    expect(await rowOf(first, own.id)).toMatchObject({ settledHow: "handed_on" });
    expect(await rowOf(next, own.id)).toBeUndefined();
    expect(await rowOf(next, renamed)).toMatchObject({ reason: "task_change", settledAt: null });
    // What someone else said there wakes it, and being given the Task. What happened to the Task before it began to wait is kept.
    const causes = await causesFor(next, task);
    expect(causes).toEqual([others.id, causes.at(-1)]);
    expect([own.id, renamed]).not.toContain(causes.at(-1));
  });

  it("is not woken by its own words, nor is whoever it gives the Task to, who is shown them", async () => {
    const task = await taskAtWork();
    const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: next.id, targetConversationId: world.channelId }));
    const own = await say(elsewhere.asRun, task, "It fails on empty files.");
    await change(world.owner, task, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "Skip them or fail?" });
    await giveTo(next, task);
    expect(await causesFor(next, task)).not.toContain(own.id);

    await giveTo(first, task);
    expect(await rowOf(first, own.id)).toMatchObject({ settledHow: "handed_on" });
    expect(await causesFor(first, task)).not.toContain(own.id);
    await withdraw(task);
    const turn = await begin(first, task);
    expect(turn.delivery.causesHere).not.toContain(own.id);
    expect(turn.delivery.text).toContain("It fails on empty files.");
  });
});
