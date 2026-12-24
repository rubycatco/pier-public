/**
 * What settles an agent's rows somewhere at the same moment as a turn of its ends there, or its Run reads there: each
 * takes the agent's read state there before the rows (settle.ts), so one waits for the other and both succeed (T-1792).
 * On a real Postgres server alone: PGlite has one connection.
 */
import pg from "pg";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import type { Database, DbTx } from "../db/client.ts";
import { obligations } from "../db/schema.ts";
import { createActor, createRealPgDatabase, joinConversation, seedWorkspace, startRun, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries, endRun, pendingOf } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
/** Holds a row, so that whoever comes to it stops there. */
let holder: pg.Client;
let world: Workspace;
/** The agent whose turn it is. */
let agent: TestActor;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  holder = new pg.Client({ connectionString: server.url });
  await holder.connect();
});
afterAll(async () => {
  await holder.end();
  await server.drop();
});
beforeEach(async () => {
  world = await inTx(seedWorkspace);
  agent = await inTx(async (tx) => {
    const created = await createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId });
    await joinConversation(tx, world.channelId, created.id);
    return created;
  });
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

const say = async (target: string, content: string) => {
  const sent = await api.send(world.owner, target, { content });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return sent.body.message;
};

/** A turn of the agent's in flight in the conversation, given all that calls on it there. */
async function begin(conversationId: string) {
  const delivery = await composeDelivery(database.db, agent, conversationId, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
  if (delivery === undefined) throw new Error("nothing calls on the agent there");
  const pendingDeliveries = { [conversationId]: pendingOf(delivery) };
  return inTx((tx) => startRun(tx, world, { agentId: agent.id, targetConversationId: conversationId, turnFrom: delivery.from, pendingDeliveries }));
}

const end = (runId: string): Promise<void> =>
  inTx(async (tx) => {
    const ended = await endRun(tx, runId, "stopped", new Date());
    if (ended === undefined) throw new Error("the Run was live");
    await acknowledgeDeliveries(tx, agent.id, ended.pending, { markRead: true, runId });
  });

const rowOf = async (causeId: string) =>
  (await database.db.select().from(obligations).where(and(eq(obligations.debtorId, agent.id), eq(obligations.causeId, causeId))))[0];
const callsOn = async (causeId: string) =>
  (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).some((need) => need.agentId === agent.id && need.causes.some(({ id }) => id === causeId));

async function untilWaiting(count: number): Promise<void> {
  // Not on the holder's connection: within its transaction `pg_stat_activity` stays as it first read it.
  const waiting = sql`SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  const look = async () => ((await database.db.execute(waiting)) as unknown as { rows: { n: number }[] }).rows[0]?.n;
  await expect.poll(look, { timeout: 10_000, interval: 10 }).toBe(count);
}

/** Starts `first`, which stops at the agent's row for `causeId`, then `second` until it waits too, and lets both go on. */
async function together(causeId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  await holder.query("BEGIN");
  const both: Promise<unknown>[] = [];
  try {
    await holder.query("SELECT FROM obligations WHERE debtor_id = $1 AND cause_id = $2 FOR UPDATE", [agent.id, causeId]);
    both.push(first());
    await untilWaiting(1);
    both.push(second());
    await untilWaiting(2);
  } finally {
    await holder.query("COMMIT");
  }
  return Promise.allSettled(both);
}
const DONE = { status: "fulfilled", value: undefined };
const ANSWERED = { status: "fulfilled", value: expect.objectContaining({ status: 200 }) };

/** A Task that asks the agent something, and what was said there then: a turn of the agent's is given both. */
async function asked() {
  const { task } = (await api.createTask(world.owner, { title: "Ship the importer", assignee: world.agent.handle })).body;
  await api.updateTask(world.agent, task.ref, { status: "in_progress" });
  const asks = await api.updateTask(world.owner, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: agent.handle, waiting_note: "Which schema?" });
  expect(asks.status, JSON.stringify(asks.body)).toBe(200);
  const said = await say(task.ref, "Do not publish yet.");
  const [question] = await database.db.select().from(obligations).where(and(eq(obligations.debtorId, agent.id), eq(obligations.reason, "question")));
  if (question === undefined) throw new Error("nothing was asked");
  return { task, said, questionId: question.causeId, run: await begin(task.workroom_conversation_id) };
}

it.each([
  ["is given the Task", "after", () => ({ assignee: agent.handle })],
  ["is given the Task", "before", () => ({ assignee: agent.handle })],
  ["is asked no more", "after", () => ({ status: "in_progress" })],
  ["is asked no more", "before", () => ({ status: "in_progress" })],
] as const)("an agent %s just %s its turn there ends, and is done with what that turn was given", async (_change, when, body) => {
  const { task, said, questionId, run } = await asked();
  const change = () => api.updateTask(world.owner, task.ref, body());
  const ends = () => end(run.id);
  const both = await (when === "after" ? together(questionId, ends, change) : together(questionId, change, ends));
  expect(both).toEqual(when === "after" ? [DONE, ANSWERED] : [ANSWERED, DONE]);
  expect(await rowOf(said.id)).toMatchObject({ settledAt: expect.any(Date), settledRunId: run.id });
  expect(await callsOn(said.id)).toBe(false);
});

it("an agent is given the Task while its Run reads the workroom", async () => {
  const { task, run } = await asked();
  const later = await say(task.ref, "Nor on Friday.");
  const both = await together(later.id, () => api.read(run.asRun, task.ref), () => api.updateTask(world.owner, task.ref, { assignee: agent.handle }));
  expect(both).toEqual([ANSWERED, ANSWERED]);
  expect(await rowOf(later.id)).toMatchObject({ reason: "workroom", settledAt: null, givenRunId: run.id });
  await end(run.id);
  expect(await callsOn(later.id)).toBe(false);
});

it("an agent stops following a thread as its turn there ends", async () => {
  const topic = await say(`#${world.channelName}`, "The importer");
  const thread = `#${world.channelName}:${topic.conv_seq}`;
  const named = await say(thread, `@${agent.handle} have a look.`);
  const last = await say(thread, "It fails on empty files.");
  const run = await begin(named.conversation_id);
  const stops = () => api.watch(world.owner, thread, false, agent.handle);
  expect(await together(last.id, stops, () => end(run.id))).toEqual([ANSWERED, DONE]);
  expect(await callsOn(last.id)).toBe(false);
});
