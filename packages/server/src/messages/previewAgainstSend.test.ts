// The preview works out whom a draft is for without sending it (previewSend.ts). Here it is held to the send itself,
// rolled back, which is how it was worked out until T-1748: the same recipients, Task, conversations or refusal, for
// drafts picked by a fixed seed, in a world that changes between them.

import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { taskRef, type SendPreviewResponse, type TaskDto } from "@pier/shared/protocol";

import { findConversation, parseTarget } from "../conversations/access.ts";
import type { Database, DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, firstRow, joinConversation, seedWorkspace, startRun, watchFromStart, type TestActor } from "../db/testing.ts";
import { ApiError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { retryWhenReportMoves } from "./passToTask.ts";
import { previewSend } from "./previewSend.ts";
import { sendMessage } from "./sendMessage.ts";

let database: Database;
let api: ApiClient;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

type Sender = Parameters<typeof previewSend>[1];

class RolledBack extends Error {
  readonly preview: SendPreviewResponse;
  constructor(preview: SendPreviewResponse) {
    super("sent, read and rolled back");
    this.preview = preview;
  }
}

/** What the send of the draft would record: it is sent, what it recorded is read, and all of it is rolled back. */
async function previewBySending(db: DbPool, sender: Sender, target: string, content: string): Promise<SendPreviewResponse> {
  try {
    await retryWhenReportMoves(() =>
      db.transaction(async (tx) => {
        const existing = await existingConversation(tx, sender, target);
        const sent = await sendMessage(tx, sender, target, { content }, undefined);
        const receipts = sent.message.receipts ?? [];
        const ids = receipts.map((receipt) => receipt.actor_id);
        const awake = new Set(
          ids.length === 0 ? [] : (await tx.select({ id: actors.id }).from(actors).where(and(inArray(actors.id, ids), isNull(actors.archivedAt)))).map(({ id }) => id),
        );
        const passedTo =
          sent.passedEvent === undefined
            ? undefined
            : firstRow(await tx.select({ number: tasks.taskNumber }).from(tasks).where(eq(tasks.workroomConversationId, sent.passedEvent.conversation_id)));
        throw new RolledBack({
          recipients: receipts.filter((receipt) => awake.has(receipt.actor_id)).map(({ actor_id, handle, kind }) => ({ actor_id, handle, kind })),
          ...(passedTo === undefined ? {} : { task_ref: taskRef(passedTo.number) }),
          ...(existing === undefined ? {} : { conversation_id: existing.id }),
          ...(existing === undefined || existing.rootId === existing.id ? {} : { parent_conversation_id: existing.rootId }),
        });
      }),
    );
  } catch (error) {
    if (error instanceof RolledBack) return error.preview;
    throw error;
  }
  throw new Error("The send committed");
}

async function existingConversation(tx: DbTx, sender: Sender, target: string) {
  try {
    return await findConversation(tx, sender.id, parseTarget(target));
  } catch {
    return undefined;
  }
}

type Outcome = SendPreviewResponse | { readonly refused: string; readonly message: string };
const outcomeOf = async (work: Promise<SendPreviewResponse>): Promise<Outcome> => {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { refused: `${error.status} ${error.code}`, message: error.message };
  }
};

/** A number from 0 up to 1, the same row of them for the same seed (mulberry32). */
function numbersFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

const at = (who: TestActor) => `@${who.handle}`;

/** People, agents and conversations of every kind, some archived, some hidden from who writes the drafts. */
async function busyWorld() {
  const world = await inTx(seedWorkspace);
  const { owner } = world;
  const made = await inTx(async (tx) => {
    const agent = (values: Partial<typeof actors.$inferInsert> = {}) => createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId, ...values });
    const colleague = await createActor(tx, "human", { role: "member" });
    const [watcher, follower, hidden, outside, archivedInside, archivedOutside] = [await agent(), await agent(), await agent(), await agent(), await agent(), await agent()];
    for (const inside of [colleague, watcher, follower, archivedInside]) await joinConversation(tx, world.channelId, inside.id);
    const closed = await createConversation(tx, { kind: "private" }, [owner.id, hidden.id]);
    const unseen = await createConversation(tx, { kind: "private" }, [colleague.id, hidden.id]);
    const shut = await createConversation(tx, { kind: "channel" }, [owner.id, world.agentId]);
    // A direct conversation the owner is not one of, and one with a thread from before those ended (T-669).
    const others = await createConversation(tx, { kind: "dm", dmKey: [watcher.id, follower.id].toSorted().join(":") }, [watcher.id, follower.id]);
    return { colleague, watcher, follower, hidden, outside, archivedInside, archivedOutside, closed, unseen, shut, others };
  });
  await watchFromStart(database.db, world.channelId, made.watcher.id);
  const [open, closed, unseen, shut] = [`#${world.channelName}`, `#${made.closed.name}`, `#${made.unseen.name}`, `#${made.shut.name}`];
  const say = async (as: TestActor, target: string, content: string) => {
    const sent = await api.send(as, target, { content, force: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body.message;
  };

  // Topics by and for all sorts, some with a thread under them.
  await say(owner, open, `${at(world.agent)} look at this`);
  await say(owner, open, "Nobody in particular");
  await say(made.colleague, open, `${at(made.outside)} and ${at(owner)}, have a look`);
  await say(owner, open, "@all stand-up in five");
  await say(world.agent, open, "Done with the import");
  await say(owner, open, `${at(made.archivedInside)} are you there?`);
  await say(made.follower, `${open}:1`, "I can take it");
  await say(owner, `${open}:2`, `${at(made.watcher)} or you`);
  await say(owner, closed, `${at(made.hidden)} between us`);
  await say(owner, closed, "Also this");
  await say(made.colleague, unseen, `${at(made.hidden)} not for the owner`);
  await say(owner, shut, "Last words");
  await say(owner, `${shut}:1`, "And a reply");
  await say(owner, at(world.agent), "Directly");
  const old = await say(world.agent, at(owner), "A topic of its own, once");
  const underDirect = await inTx((tx) => createConversation(tx, { kind: "thread", parentConversationId: old.conversation_id, parentMessageId: old.id }));
  const doc = (await api.createDoc(owner, { title: "Plan", content: "One line.\n", home: open })).body.doc;

  // Tasks reporting in threads: at work, asking the owner, asking with another agent in between, closed, handed on.
  const taskUnder = async (title: string, as = world.agent) => {
    const topic = await say(owner, open, title);
    const task = (await api.createTask(owner, { title, assignee: as.handle, from_message: { target: open, seq: topic.conv_seq } })).body.task;
    const run = await inTx((tx) => startRun(tx, world, { agentId: as.id, taskId: task.id, targetConversationId: task.workroom_conversation_id }));
    const update = async (body: Record<string, unknown>) => expect((await api.updateTask(run.asRun, task.ref, body)).status).toBe(200);
    await update({ status: "in_progress" });
    return { task, update, thread: `${open}:${topic.conv_seq}` };
  };
  const question = { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Merge as is?" };
  const atWork = await taskUnder("Import the list");
  const asking = await taskUnder("Merge the export");
  await asking.update(question);
  const interrupted = await taskUnder("Rename the flag");
  await interrupted.update(question);
  await say(made.follower, interrupted.thread, "I have seen that flag before");
  const closedTask = await taskUnder("Write it down");
  await closedTask.update({ status: "done", result: "Written." });
  const handedOn = await taskUnder("Clean up");
  await api.updateTask(owner, handedOn.task.ref, { assignee: made.hidden.handle });
  const ownersOwn = (await api.createTask(owner, { title: "Mine", assignee: owner.handle })).body.task;
  const everyTask: TaskDto[] = [atWork.task, asking.task, interrupted.task, closedTask.task, handedOn.task, ownersOwn];

  await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, made.shut.id));
  await database.db.update(actors).set({ archivedAt: new Date() }).where(inArray(actors.id, [made.archivedInside.id, made.archivedOutside.id]));
  return { world, ...made, open, closed, unseen, shut, shutId: made.shut.id, underDirect, doc, everyTask, reported: [atWork, asking, interrupted, closedTask, handedOn].map(({ thread }) => thread), say };
}

/** What a run of drafts met, so that none of the cases it is for goes missing unnoticed. */
const met = new Map<string, number>();
const note = (what: string, so: boolean): void => {
  if (so) met.set(what, (met.get(what) ?? 0) + 1);
};

const lastSeqOf = async (id: string) => firstRow(await database.db.select({ seq: conversations.lastSeq }).from(conversations).where(eq(conversations.id, id))).seq;

async function compareDrafts(seed: number, drafts: number): Promise<void> {
  const next = numbersFrom(seed);
  const chance = (part: number): boolean => next() < part;
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)] as T;
  const w = await busyWorld();
  const { owner } = w.world;
  const people: Sender[] = [
    { id: owner.id, kind: "human", handle: owner.handle, role: "owner" },
    { id: w.colleague.id, kind: "human", handle: w.colleague.handle, role: "member" },
  ];
  const agents = [w.world.agent, w.watcher, w.follower, w.hidden, w.outside, w.archivedInside, w.archivedOutside];
  const topic = async () => 1 + Math.floor(next() * ((await lastSeqOf(w.world.channelId)) + 1));

  const target = async (): Promise<string> => {
    return pick([
      () => w.open,
      () => w.open,
      async () => `${w.open}:${await topic()}`,
      async () => `${w.open}:${await topic()}`,
      async () => `${w.world.channelId}:${await topic()}`,
      async () => `${w.open}:${await topic()}:1`,
      () => pick(w.reported),
      () => pick(w.reported),
      () => pick(w.reported),
      () => w.closed,
      () => `${w.closed}:${pick([1, 2])}`,
      () => pick([w.unseen, `${w.unseen}:1`, "#no-such-channel", "#no-such-channel:1", "nonsense", "T-9999"]),
      // Archived, it is found by its id alone: its name is free for another.
      () => pick([w.shut, w.shutId, `${w.shutId}:1`, `${w.shutId}:2`]),
      () => `@${pick([...agents, ...people]).handle}`,
      () => `@${pick([...agents, ...people]).handle}`,
      () => pick([w.others.id, w.underDirect.id, `@${w.world.agent.handle}:2`, `@${w.world.agent.handle}:2:1`, "@no-such-actor"]),
      () => pick(w.everyTask).ref,
      () => pick(w.everyTask).workroom_conversation_id,
      () => w.doc.ref,
    ])();
  };
  const content = (): string => {
    if (chance(0.35)) return "Go on then";
    const named = Array.from({ length: Math.floor(next() * 3) }, () => pick([...agents, ...people, { handle: "no-such-actor" }]).handle);
    const parts = named.map((handle) => pick([`@${handle}`, `@${handle}`, `@${handle}`, `\`@${handle}\``, `@${handle.toUpperCase()}`]));
    return [...parts, ...(chance(0.2) ? ["@all"] : []), "have a look"].join(" ");
  };

  /** Something that changes whom the next drafts are for. */
  const something = async (sender: Sender, where: string, draft: string): Promise<void> => {
    const as = sender.id === owner.id ? owner : w.colleague;
    await pick([
      // Sent for good, whatever comes of it: a thread or a direct conversation is made, someone joins or follows.
      () => api.send(as, where, { content: draft }),
      () => api.send(as, where, { content: draft }),
      () => api.send(pick(agents.slice(0, 3)), pick(w.reported), { content: "A word from an agent", force: true }),
      () => api.watch(pick(agents.slice(0, 3)), pick([w.open, `${w.open}:1`, `${w.open}:2`]), chance(0.5)),
      () => w.say(owner, w.open, `Another topic ${chance(0.5) ? at(pick(agents)) : ""}`),
      () => database.db.update(actors).set({ archivedAt: chance(0.5) ? new Date() : null }).where(eq(actors.id, w.outside.id)),
      () => database.db.delete(conversationMembers).where(and(eq(conversationMembers.conversationId, w.world.channelId), eq(conversationMembers.actorId, w.outside.id))),
      () => api.updateTask(owner, pick(w.everyTask).ref, { assignee: pick([w.world.agent, w.follower, owner]).handle }),
      () => api.updateTask(owner, pick(w.everyTask).ref, { status: pick(["in_progress", "done"]) }),
    ])();
  };

  for (let count = 1; count <= drafts; count += 1) {
    const sender = chance(0.75) ? (people[0] as Sender) : (people[1] as Sender);
    const [where, draft] = [await target(), content()];
    const members = (await database.db.select().from(conversationMembers)).length;
    const said = (await database.db.select({ id: messages.id }).from(messages)).length;
    const previewed = await outcomeOf(previewSend(database.db, sender, where, draft));
    const by = { seed, count, from: sender.role, where, draft };
    expect({ by, ...previewed }).toEqual({ by, ...(await outcomeOf(previewBySending(database.db, sender, where, draft))) });
    // Neither left anything behind.
    expect((await database.db.select().from(conversationMembers)).length).toBe(members);
    expect((await database.db.select({ id: messages.id }).from(messages)).length).toBe(said);

    if ("refused" in previewed) note(previewed.refused, true);
    else {
      note("a thread not made yet", /:\d+$/.test(where) && previewed.conversation_id === undefined);
      note("a direct conversation not made yet", where.startsWith("@") && previewed.conversation_id === undefined);
      note("passed to a Task", previewed.task_ref !== undefined);
      note("under a channel", previewed.parent_conversation_id !== undefined);
      note("for nobody", previewed.recipients.length === 0);
      note("for several", previewed.recipients.length > 1);
      const inRoom = async (room: string) =>
        new Set((await database.db.select({ id: conversationMembers.actorId }).from(conversationMembers).where(eq(conversationMembers.conversationId, room))).map(({ id }) => id));
      if (where.startsWith(w.open)) {
        const inside = await inRoom(w.world.channelId);
        note("someone it puts in the channel", sender.role === "owner" && previewed.recipients.some(({ actor_id }) => !inside.has(actor_id)));
      }
      note("an archived agent named", [w.archivedInside, w.archivedOutside].some(({ handle }) => draft.includes(`@${handle}`)));
      note("everyone", draft.includes("@all"));
    }
    if (chance(0.4)) await something(sender, where, draft);
  }
}

it.each([1, 2, 3])("says of a draft what sending it would record, seed %i", { timeout: 240_000 }, async (seed) => {
  await compareDrafts(seed, 60);
});

it("met every case it is for", () => {
  const cases = [
    "a thread not made yet",
    "a direct conversation not made yet",
    "passed to a Task",
    "under a channel",
    "for nobody",
    "for several",
    "someone it puts in the channel",
    "an archived agent named",
    "everyone",
    "400 INVALID_REQUEST",
    "404 CONVERSATION_NOT_FOUND",
    "409 CONVERSATION_ARCHIVED",
  ];
  expect(cases.filter((each) => (met.get(each) ?? 0) < 3)).toEqual([]);
});
