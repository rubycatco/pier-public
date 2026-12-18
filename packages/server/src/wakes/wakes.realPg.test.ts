/**
 * A wake in a Task's workroom against the Task being closed, on real PostgreSQL (T-894): closing calls the wakes
 * off in its own transaction and reopening brings none back, so an agent's wakes still to come stay within the
 * limit; setting one and closing the Task take the Task's row first, so they happen one after the other.
 */
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { actors, messages, runs, wakes } from "../db/schema.ts";
import { createActor, createRealPgDatabase, joinConversation, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { WakeRefusedError } from "../errors.ts";
import { createTask } from "../tasks/createTask.ts";
import { updateTask } from "../tasks/updateTask.ts";
import { DEFAULT_WAKE_LIMITS, fireDueWakes, setWake } from "./wakes.ts";

const DAY = 24 * 60 * 60_000;

let server: RealPgDatabase;
let database: Database;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await server.drop();
});

const owner = (): Actor => ({ id: workspace.ownerId, handle: workspace.owner.handle, kind: "human", role: "owner" });

/** An agent in the workspace's channel, with a Run at work in `conversationId`: one asked for an answer there, say. */
async function agentAtWorkIn(conversationId: string, taskId: string | null = null): Promise<Actor> {
  const agent =
    taskId === null
      ? await database.db.transaction(async (tx) => {
          const made = await createActor(tx, "agent");
          await joinConversation(tx, workspace.channelId, made.id);
          return made;
        })
      : { id: workspace.agentId };
  const [run] = await database.db
    .insert(runs)
    .values({ agentId: agent.id, runnerId: workspace.runnerId, targetConversationId: conversationId, taskId, status: "running" })
    .returning({ id: runs.id });
  const [row] = await database.db.select({ id: actors.id, handle: actors.handle }).from(actors).where(eq(actors.id, agent.id));
  if (run === undefined || row === undefined) throw new Error("No Run was written");
  return { id: row.id, handle: row.handle, kind: "agent", role: "member", run: { id: run.id, runnerId: workspace.runnerId } };
}

async function aTask(title: string) {
  const created = await database.db.transaction((tx) => createTask(tx, owner(), { title, assignee: workspace.agent.handle, home: `#${workspace.channelName}` }));
  return created.task;
}

const set = (agent: Actor, inDays: number, now = new Date()) =>
  database.db.transaction((tx) => setWake(tx, agent, { in_seconds: Math.round(inDays * 86_400), reason: "start on the brief" }, DEFAULT_WAKE_LIMITS, now));
const close = (ref: string) => database.db.transaction((tx) => updateTask(tx, owner(), ref, { status: "canceled" }));
const stillToCome = async (agentId: string) =>
  (await database.db.select().from(wakes).where(and(eq(wakes.agentId, agentId), isNull(wakes.firedAt), isNull(wakes.canceledAt)))).length;
const lastWords = async (conversationId: string) =>
  (await database.db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(messages.convSeq)).at(-1)?.content;

/** The same agent at work in several places at once: its one Run outside Tasks, and one Run in each Task. */
async function runOf(agent: Actor, conversationId: string, taskId: string | null): Promise<Actor> {
  const [run] = await database.db
    .insert(runs)
    .values({ agentId: agent.id, runnerId: workspace.runnerId, targetConversationId: conversationId, taskId, status: "running" })
    .returning({ id: runs.id });
  if (run === undefined) throw new Error("No Run was written");
  return { ...agent, run: { id: run.id, runnerId: workspace.runnerId } };
}
const setIn = (at: Actor, body: { in_seconds: number } | { every: string }) =>
  database.db.transaction((tx) => setWake(tx, at, { ...body, reason: "look again" }, DEFAULT_WAKE_LIMITS, new Date()));

describe("a wake in a Task's workroom, as the Task is closed, on real PostgreSQL", () => {
  it("is called off by the closing, which says so, and reopening brings none back: an agent never has more than its limit in one Task", async () => {
    const first = await aTask("Come back in January");
    const asker = await agentAtWorkIn(first.workroom_conversation_id);
    const numbers: number[] = [];
    for (let at = 1; at <= DEFAULT_WAKE_LIMITS.maxPending; at += 1) numbers.push((await set(asker, 20 + at)).wake.number);

    await close(first.ref);
    expect(await lastWords(first.workroom_conversation_id)).toContain(`called off ${numbers.map((number) => `@${asker.handle}'s wake ${number}`).join(", ")}`);
    expect(await stillToCome(asker.id)).toBe(0);

    // Five more, in another open Task; then the first is reopened.
    const second = await aTask("Come back in February");
    // The same Run, as if it had been asked there now: an agent has one Run outside its own Tasks at a time.
    await database.db.update(runs).set({ targetConversationId: second.workroom_conversation_id }).where(eq(runs.id, asker.run?.id ?? ""));
    for (let at = 1; at <= DEFAULT_WAKE_LIMITS.maxPending; at += 1) await set(asker, 40 + at);
    await database.db.transaction((tx) => updateTask(tx, owner(), first.ref, { status: "todo" }));

    expect(await stillToCome(asker.id)).toBe(DEFAULT_WAKE_LIMITS.maxPending);
    await expect(set(asker, 1)).rejects.toThrow(WakeRefusedError);
  });

  it("is refused once the Task is closed, one-off or by a rule, and the reason says how to reopen it", async () => {
    const task = await aTask("Closed before the wake");
    const asker = await agentAtWorkIn(task.workroom_conversation_id);
    await close(task.ref);

    await expect(set(asker, 0.01)).rejects.toThrow(`No wake was set. ${task.ref} is canceled, and a closed Task's wakes are called off.`);
    await expect(
      database.db.transaction((tx) => setWake(tx, asker, { every: "6h", reason: "look again" }, DEFAULT_WAKE_LIMITS, new Date())),
    ).rejects.toThrow(WakeRefusedError);
    expect(await stillToCome(asker.id)).toBe(0);
  });

  it("set while the Task is being closed waits for the closing, and is then refused", async () => {
    const task = await aTask("Closed while a wake is set");
    const asker = await agentAtWorkIn(task.workroom_conversation_id);
    const closed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closing = database.db.transaction(async (tx) => {
      await updateTask(tx, owner(), task.ref, { status: "canceled" });
      closed.resolve();
      await release.promise;
    });
    await closed.promise;

    let settled = false;
    const setting = set(asker, 30).finally(() => {
      settled = true;
    });
    const refused = expect(setting).rejects.toThrow(WakeRefusedError);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);

    release.resolve();
    await closing;
    await refused;
    expect(await stillToCome(asker.id)).toBe(0);
  });

  it("closing the Task while its own Run sets a wake waits for the wake, then calls it off: it never comes due", async () => {
    const task = await aTask("A wake set while the Task is closed");
    const own = await agentAtWorkIn(task.workroom_conversation_id, task.id);
    const isSet = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const setting = database.db.transaction(async (tx) => {
      const made = await setWake(tx, own, { in_seconds: 30 * 86_400, reason: "start on the brief" }, DEFAULT_WAKE_LIMITS, new Date());
      isSet.resolve(made.wake.number);
      await release.promise;
    });
    const number = await isSet.promise;

    let settled = false;
    const closing = close(task.ref).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);

    release.resolve();
    await setting;
    await closing;
    expect(await lastWords(task.workroom_conversation_id)).toContain(`called off @${own.handle}'s wake ${number}`);

    await fireDueWakes(database.db, new Date(Date.now() + 31 * DAY));
    const [row] = await database.db.select().from(wakes).where(eq(wakes.wakeNumber, number));
    expect(row).toMatchObject({ firedAt: null, canceledBy: workspace.ownerId });
    expect(await lastWords(task.workroom_conversation_id)).toContain(`called off @${own.handle}'s wake ${number}`);
  });
});

describe("where a wake counts toward the limit, on real PostgreSQL (T-1037)", () => {
  it("counts an open Task's wakes in that Task only, and the agent's others apart from every Task's", async () => {
    const limit = DEFAULT_WAKE_LIMITS.maxPending;
    const inChannel = await agentAtWorkIn(workspace.channelId);
    const a = await aTask("Task A");
    const b = await aTask("Task B");
    const inA = await runOf(inChannel, a.workroom_conversation_id, a.id);
    const inB = await runOf(inChannel, b.workroom_conversation_id, b.id);

    for (let at = 1; at < limit; at += 1) await setIn(inChannel, { in_seconds: at * 3_600 });
    await setIn(inA, { every: "7d" });
    for (let at = 2; at <= limit; at += 1) await setIn(inA, { in_seconds: at * 86_400 });

    // A full Task leaves room in another Task and outside Tasks…
    expect((await setIn(inB, { in_seconds: 86_400 })).wake.number).toBeGreaterThan(0);
    expect((await setIn(inChannel, { in_seconds: limit * 3_600 })).wake.number).toBeGreaterThan(0);
    // …and each place refuses its own one too many, saying which wakes to call off.
    await expect(setIn(inA, { in_seconds: 60 })).rejects.toThrow(
      `No wake was set. You have ${limit} still to come in ${a.ref}, the most an agent may have in one Task: pier wake list ${a.ref} shows them`,
    );
    await expect(setIn(inChannel, { in_seconds: 60 })).rejects.toThrow(
      `No wake was set. You have ${limit} still to come outside open Tasks, the most an agent may have there:`,
    );
    expect(await stillToCome(inChannel.id)).toBe(2 * limit + 1);

    // Closing Task A calls its wakes off: they never move into the count outside Tasks.
    await close(a.ref);
    await expect(setIn(inChannel, { in_seconds: 60 })).rejects.toThrow(WakeRefusedError);
    expect(await stillToCome(inChannel.id)).toBe(limit + 1);
  });
});
