import { and, eq, lte } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { conversationMembers, conversations, messages, obligations, readStates, runs } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, emptyDatabase, insertTask, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createDoc, submitDoc } from "../docs/changeDoc.ts";
import { createComment, publishReview, updateComment } from "../docs/comments.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, SELF_WAKE } from "../runs/wake.ts";
import { appendMessage } from "./appendMessage.ts";
import { readMessages } from "./readMessages.ts";
import { receiptsOf, type ReceiptChanges } from "./receipts.ts";
import { sendMessage, type SeenCursor } from "./sendMessage.ts";

let database: Database;
let workspace: Workspace;
let owner: Actor;
let colleague: TestActor;
/** The agent as its Run outside Tasks asks, at work on a review in the workroom of someone else's Task. */
let busy: Actor;
let channel: string;
let mention: string;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  await database.db.transaction(async (tx) => {
    workspace = await seedWorkspace(tx);
    colleague = await createActor(tx, "agent");
    await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: colleague.id });
    const review = await insertTask(tx, workspace.ownerId, { assigneeId: colleague.id, status: "in_progress", homeId: workspace.channelId });
    const run = await startRun(tx, workspace, { targetConversationId: review.workroomId });
    busy = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member", run: { id: run.id, runnerId: workspace.runnerId } };
  });
  owner = { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" };
  channel = `#${workspace.channelName}`;
  mention = `@${workspace.agent.handle}`;
});

const say = async (as: Actor, target: string, content: string) =>
  (await database.db.transaction((tx) => sendMessage(tx, as, target, { content, force: true }, undefined))).message;
const byColleague = (target: string, content: string) =>
  say({ id: colleague.id, kind: "agent", handle: colleague.handle, role: "member" }, target, content);
const look = (target: string, query: { unread?: "true"; after?: number } = { unread: "true" }) =>
  database.db.transaction((tx) => readMessages(tx, busy, target, { limit: 50, ...query }));
/** The agent answers from its busy Run, with what its daemon says the Run has seen. */
const answer = async (
  target: string,
  evidence: { seen?: SeenCursor; parentSeenFrom?: number; changes?: ReceiptChanges; force?: boolean } = {},
) => {
  const { seen, force = false, ...rest } = evidence;
  return (await database.db.transaction((tx) => sendMessage(tx, busy, target, { content: "Here is the answer.", force }, seen, rest))).message;
};
const position = async (conversationId: string): Promise<number> => {
  const [state] = await database.db
    .select({ lastReadSeq: readStates.lastReadSeq })
    .from(readStates)
    .where(and(eq(readStates.actorId, workspace.agentId), eq(readStates.targetId, conversationId)));
  return state?.lastReadSeq ?? 0;
};
/** Where the agent is still to be woken, with the number of each message that wakes it there. */
const toWake = async () =>
  Object.fromEntries(
    (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT))
      .filter((need) => need.agentId === workspace.agentId)
      .map((need) => [need.conversationId, need.causes.map((cause) => cause.convSeq)]),
  );
/** How far the agent has got with a message, as the person who wrote it is shown. */
const receipt = async (messageId: string) =>
  (await receiptsOf(database.db, [messageId])).get(messageId)?.find((each) => each.actor_id === workspace.agentId)?.state;
/** A turn of the agent's there that ended well, shown the conversation up to `through` (T-1136). */
async function givenTurn(conversationId: string, through: number): Promise<void> {
  const shown = (
    await database.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), lte(messages.convSeq, through)))
  ).map(({ id }) => ({ id, delivery: 0 }));
  await database.db.transaction((tx) => acknowledgeDeliveries(tx, workspace.agentId, { [conversationId]: { delivered: through, shown } }, { markRead: true }));
}
/** A thread under a message of a colleague's that the agent follows, having read all of it in a turn there that ended well. */
async function followedThread(): Promise<{ readonly id: string; readonly target: string }> {
  const topic = await byColleague(channel, "The release.");
  const target = `${channel}:${topic.conv_seq}`;
  const first = await byColleague(target, `${mention} could you look?`);
  await givenTurn(first.conversation_id, first.conv_seq);
  await database.db
    .insert(readStates)
    .values({ actorId: workspace.agentId, targetKind: "conv", targetId: first.conversation_id, following: true, lastReadSeq: 1 })
    .onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: { following: true, lastReadSeq: 1 } });
  return { id: first.conversation_id, target };
}

describe("what a person says, read by a Run at work elsewhere (T-1075)", () => {
  it("is only looked at in a thread the agent follows: the agent is still woken there for it", async () => {
    const thread = await followedThread();
    const said = await say(owner, thread.target, "Any news?");

    const page = await look(thread.target);
    expect(page.messages.map((message) => message.content)).toEqual(["Any news?"]);
    expect(page.last_read_seq).toBe(1);
    expect(await toWake()).toEqual({ [thread.id]: [said.conv_seq] });
    expect(await receipt(said.id)).toBe("pending");
  });

  it("is only looked at wherever it wakes the agent: a direct message, a mention, a new topic where it watches, a Task that asks it", async () => {
    const direct = await say(owner, mention, "A word in private.");
    const named = await say(owner, channel, `${mention} a question`);
    const watched = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]));
    await database.db
      .update(conversationMembers)
      .set({ watchFromSeq: 0 })
      .where(and(eq(conversationMembers.conversationId, watched.id), eq(conversationMembers.actorId, workspace.agentId)));
    await say(owner, `#${watched.name}`, "A new topic.");
    const asking = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { assigneeId: colleague.id, status: "waiting", waitingOn: "answer", waitingForId: workspace.agentId, homeId: workspace.channelId }),
    );
    await say(owner, `T-${asking.number}`, "Mind the importer too.");
    const expected = { [direct.conversation_id]: [1], [named.conversation_id]: [1], [watched.id]: [1], [asking.workroomId]: [1] };
    expect(await toWake()).toEqual(expected);

    for (const target of [`@${workspace.owner.handle}`, channel, `#${watched.name}`, `T-${asking.number}`]) await look(target);
    expect(await toWake()).toEqual(expected);
  });

  it("counts as read what wakes nobody, and stops at what calls on the agent whoever said it (T-1136:39)", async () => {
    await say(owner, channel, "Lunch anyone?");
    const named = await byColleague(channel, `${mention} a question`);

    await look(channel);
    // An agent's mention holds the position as a person's does: read past it, it could not show it was dealt with.
    expect(await position(workspace.channelId)).toBe(1);
    expect(await toWake()).toEqual({ [workspace.channelId]: [named.conv_seq] });
  });

  it("reads past a mention too many hops from a person's message, which nothing will wake the agent for (T-1136:55, 7b)", async () => {
    const deep = await database.db.transaction((tx) =>
      startRun(tx, workspace, { agentId: colleague.id, targetConversationId: workspace.channelId, wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT - 1 }),
    );
    // Sent from that Run, so one hop further: at the limit.
    await say({ id: colleague.id, kind: "agent", handle: colleague.handle, role: "member", run: { id: deep.id, runnerId: workspace.runnerId } }, channel, `${mention} too far`);
    await say(owner, channel, "Lunch anyone?");
    expect(await toWake()).toEqual({});

    expect((await look(channel)).messages.map((message) => message.conv_seq)).toEqual([1, 2]);
    expect(await position(workspace.channelId)).toBe(2);
    expect((await look(channel)).messages).toEqual([]);
  });

  it("holds the position from the first such message on, past what was read or given before", async () => {
    const thread = await followedThread();
    const given = await say(owner, thread.target, "Given to a turn there.");
    await givenTurn(thread.id, given.conv_seq);
    await byColleague(thread.target, "A colleague's reply.");
    await say(owner, thread.target, "And now?");
    await byColleague(thread.target, "Another.");

    expect((await look(thread.target)).last_read_seq).toBe(3);
    expect(await toWake()).toEqual({ [thread.id]: [4] });
    // Looked at again, with what came before it on the page: nothing moves either way.
    expect((await look(thread.target, { after: 0 })).last_read_seq).toBe(3);
  });

  it("wakes the agent once: given to a turn there that ended well, it is done with", async () => {
    const thread = await followedThread();
    const said = await say(owner, thread.target, "Any news?");
    await look(thread.target);
    await givenTurn(thread.id, said.conv_seq);

    expect(await toWake()).toEqual({});
    expect((await look(thread.target)).last_read_seq).toBe(said.conv_seq);
  });

  it("counts as read in an archived channel, where nothing wakes the agent", async () => {
    await say(owner, channel, `${mention} a question`);
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, workspace.channelId));
    expect((await look(workspace.channelId)).last_read_seq).toBe(1);
  });

  it("is read as before in the Run started for that conversation, and done with once that turn ends well (T-1136)", async () => {
    const thread = await followedThread();
    const said = await say(owner, thread.target, "Any news?");
    await database.db.update(runs).set({ targetConversationId: thread.id }).where(eq(runs.id, busy.run?.id ?? ""));
    expect((await look(thread.target)).last_read_seq).toBe(2);
    // The turn in flight has it: it is not handed to it again, and settles as the turn ends well.
    expect(await toWake()).toEqual({});
    await database.db.transaction((tx) => acknowledgeDeliveries(tx, workspace.agentId, {}, { markRead: true, runId: busy.run?.id ?? "" }));
    expect(await toWake()).toEqual({});
    const [row] = await database.db
      .select({ how: obligations.settledHow })
      .from(obligations)
      .where(and(eq(obligations.causeId, said.id), eq(obligations.debtorId, workspace.agentId)));
    expect(row?.how).toBe("read");
  });
});

describe("what that Run answers where it was said (T-1075)", () => {
  it("is done with, however many of the person's messages it had seen, and reads as read", async () => {
    const thread = await followedThread();
    const said = [await say(owner, thread.target, "Any news?"), await say(owner, thread.target, "Hello?")];
    await look(thread.target);

    const changes: ReceiptChanges = new Set();
    await answer(thread.target, { seen: { upToSeq: 3, messageIds: [] }, changes });
    expect(await position(thread.id)).toBe(3);
    expect(await toWake()).toEqual({});
    expect([...changes]).toEqual([thread.id]);
    for (const message of said) expect(await receipt(message.id)).toBe("read");
  });

  it("is done with when the Freshness Gate showed it the message", async () => {
    const thread = await followedThread();
    const said = await say(owner, thread.target, "Any news?");
    await answer(thread.target, { seen: { upToSeq: 1, messageIds: [said.id] } });
    expect(await toWake()).toEqual({});
  });

  it("leaves what it had not seen, sent with --force, though not what it was shown after it (T-1136)", async () => {
    const thread = await followedThread();
    await say(owner, thread.target, "Any news?");
    const unseen = await say(owner, thread.target, "Stop the release first.");
    const later = await say(owner, thread.target, "Did you see that?");

    await answer(thread.target, { seen: { upToSeq: 2, messageIds: [later.id] }, force: true });
    expect(await position(thread.id)).toBe(2);
    expect(await toWake()).toEqual({ [thread.id]: [unseen.conv_seq] });
  });

  it("leaves a wake of the agent's own that no turn was given", async () => {
    const thread = await followedThread();
    const wake = await database.db.transaction((tx) =>
      appendMessage(tx, { conversationId: thread.id, senderId: workspace.agentId, kind: "event", content: "Look at the deploy.", metadata: SELF_WAKE, countsUnread: false, breaksFreshness: false }),
    );
    await say(owner, thread.target, "Any news?");
    await look(thread.target);
    await answer(thread.target, { seen: { upToSeq: 3, messageIds: [] } });
    // What it saw of the person's it answered (T-1136); its own wake still comes.
    expect(await toWake()).toEqual({ [thread.id]: [wake.convSeq] });
  });

  it("settles nothing said by a Run for a Task, which only looks elsewhere", async () => {
    const thread = await followedThread();
    const said = await say(owner, thread.target, "Any news?");
    const task = await database.db.transaction(async (tx) => {
      const own = await insertTask(tx, workspace.ownerId, { assigneeId: workspace.agentId, status: "in_progress", homeId: workspace.channelId });
      return startRun(tx, workspace, { taskId: own.id, targetConversationId: own.workroomId });
    });
    busy = { ...busy, run: { id: task.id, runnerId: workspace.runnerId } };
    await answer(thread.target, { seen: { upToSeq: 2, messageIds: [] } });
    expect((await toWake())[thread.id]).toEqual([said.conv_seq]);
  });
});

/** A channel read up to its first message, with what comes after it. */
async function topics(...said: readonly ("person" | "agent")[]): Promise<void> {
  await byColleague(channel, "Read before.");
  await look(channel);
  for (const by of said) await (by === "person" ? say(owner, channel, `${mention} a question`) : byColleague(channel, "Chatter."));
}

describe("a topic in a channel, answered in its thread from a Run at work elsewhere (T-1075)", () => {
  it("is done with once the Run read up to it without a gap, and the next one is not", async () => {
    await topics("person", "person");
    expect((await look(channel)).last_read_seq).toBe(1);

    await answer(`${channel}:2`, { parentSeenFrom: 1 });
    expect(await position(workspace.channelId)).toBe(2);
    expect(await toWake()).toEqual({ [workspace.channelId]: [3] });
  });

  it("is done with past the chatter of agents the Run read before it", async () => {
    await topics("agent", "person");
    await answer(`${channel}:3`, { parentSeenFrom: 2 });
    expect(await toWake()).toEqual({});
  });

  it("still wakes the agent when nothing shows that the Run saw it, sent with --force or not", async () => {
    await topics("person");
    await answer(`${channel}:2`);
    await answer(`${channel}:2`, { seen: { upToSeq: 1, messageIds: [] }, force: true });
    expect(await position(workspace.channelId)).toBe(1);
    expect(await toWake()).toEqual({ [workspace.channelId]: [2] });
  });

  it("moves the read position no further when the Run skipped messages before it, though the topic answered is done with", async () => {
    await topics("agent", "agent", "person");
    await answer(`${channel}:4`, { parentSeenFrom: 3 });
    expect(await position(workspace.channelId)).toBe(1);
    expect(await toWake()).toEqual({});
  });

  it("does not take an earlier topic with it that was not answered", async () => {
    await topics("person", "person");
    await answer(`${channel}:3`, { parentSeenFrom: 1 });
    expect(await position(workspace.channelId)).toBe(1);
    // The topic answered is done with, though the read position stops short of the earlier one (T-1136).
    expect(await toWake()).toEqual({ [workspace.channelId]: [2] });
  });

  it("is not answered by a new topic in the channel", async () => {
    await topics("person");
    await answer(channel, { seen: { upToSeq: 2, messageIds: [] } });
    expect(await toWake()).toEqual({ [workspace.channelId]: [2] });
  });
});

/** The Doc the agent wrote, and what is said of it: each comment's number, and the message it was published with. */
async function docOfIts() {
  const { doc } = await database.db.transaction((tx) => createDoc(tx, busy, { title: "Release plan", content: "One.\n\nTwo.\n\nThree.", home: null }));
  const comment = (as: Actor, body: string, more: { reply_to?: number; draft?: boolean; quote?: string } = {}, evidence: Parameters<typeof createComment>[4] = {}) =>
    database.db.transaction((tx) => createComment(tx, as, doc.ref, { body, ...more }, evidence));
  return {
    ref: doc.ref,
    id: doc.conversation_id,
    asked: async (body: string, as = owner, reply_to?: number) => {
      const { comments, message } = await comment(as, body, reply_to === undefined ? {} : { reply_to });
      if (comments[0] === undefined || message === undefined) throw new Error("Nothing was published");
      return { number: comments[0].number, seq: message.conv_seq, id: message.id };
    },
    draft: async (as: Actor, body: string, reply_to?: number) => (await comment(as, body, { draft: true, ...(reply_to === undefined ? {} : { reply_to }) })).comments[0]?.number ?? 0,
    /** The agent answers a comment by a comment, with what its daemon says the Run has seen of the Doc's conversation. */
    reply: (to: number, evidence?: Parameters<typeof createComment>[4]) => comment(busy, "It is so.", { reply_to: to }, evidence),
    comment,
    publish: (as = busy) => database.db.transaction((tx) => publishReview(tx, as, doc.ref)),
  };
}

describe("a comment on a Doc, answered by a comment from a Run at work elsewhere (T-2183)", () => {
  it("is done with, and read, by a reply to it, whatever else is known of what the Run has seen", async () => {
    const doc = await docOfIts();
    const first = await doc.asked("Why one?");
    expect(await toWake()).toEqual({ [doc.id]: [first.seq] });

    const changes: ReceiptChanges = new Set();
    await doc.reply(first.number, { changes });
    expect(await toWake()).toEqual({});
    expect(await receipt(first.id)).toBe("read");
    expect([...changes]).toEqual([doc.id]);
  });

  it("leaves what it is not known to have seen, before the one it answers and after", async () => {
    const doc = await docOfIts();
    const [first, second, third] = [await doc.asked("Why one?"), await doc.asked("Why two?"), await doc.asked("Why three?")];
    await doc.reply(second.number);
    expect(await toWake()).toEqual({ [doc.id]: [first.seq, third.seq] });
    expect(await receipt(first.id)).toBe("pending");
  });

  it("settles with it what the Run had seen there, and not what came after", async () => {
    const doc = await docOfIts();
    const [first, second, third] = [await doc.asked("Why one?"), await doc.asked("Why two?"), await doc.asked("Why three?")];
    await doc.reply(first.number, { seen: { upToSeq: second.seq, messageIds: [] } });
    expect(await toWake()).toEqual({ [doc.id]: [third.seq] });
    expect([await receipt(second.id), await receipt(third.id)]).toEqual(["read", "pending"]);
  });

  it("is done with by any comment once the Run had seen it, as by a message there, and by none before", async () => {
    const doc = await docOfIts();
    const asked = await doc.asked("Please review this.");
    await doc.comment(busy, "This is thin.", { quote: "Two." });
    expect(await toWake()).toEqual({ [doc.id]: [asked.seq] });
    await doc.comment(busy, "So is this.", { quote: "Three." }, { seen: { upToSeq: asked.seq, messageIds: [] } });
    expect(await toWake()).toEqual({});
  });

  it("is left by a draft, and each is done with once the drafts that answer them are published, alone or with the text", async () => {
    const doc = await docOfIts();
    const [first, second, third] = [await doc.asked("Why one?"), await doc.asked("Why two?"), await doc.asked("Why three?")];
    await doc.draft(busy, "Because.", first.number);
    await doc.draft(busy, "Because.", third.number);
    expect(await toWake()).toEqual({ [doc.id]: [first.seq, second.seq, third.seq] });
    await doc.publish();
    expect(await toWake()).toEqual({ [doc.id]: [second.seq] });

    const fourth = await doc.asked("And four?");
    await doc.draft(busy, "Rewritten.", second.number);
    const text = { base_version: 1, content: "One.\n\nTwo.\n\nThree.", publish_drafts: true };
    await database.db.transaction((tx) => submitDoc(tx, busy, doc.ref, text, { seen: { upToSeq: fourth.seq, messageIds: [] } }));
    expect(await toWake()).toEqual({});
  });

  it("still wakes the agent until all the comments published with it are answered, together or one by one", async () => {
    const doc = await docOfIts();
    const critic: Actor = { id: colleague.id, kind: "agent", handle: colleague.handle, role: "member" };
    const review = async (...replyTo: readonly (number | undefined)[]) => {
      const numbers: number[] = [];
      for (const to of replyTo) numbers.push(await doc.draft(critic, "Why?", to));
      return { numbers, seq: (await doc.publish(critic)).message?.conv_seq };
    };
    const first = await review(undefined, undefined);
    await doc.reply(first.numbers[0] ?? 0);
    expect(await toWake()).toEqual({ [doc.id]: [first.seq] });
    await doc.reply(first.numbers[1] ?? 0);
    expect(await toWake()).toEqual({});

    // Also in threads that are there already.
    const second = await review(...first.numbers);
    await doc.reply(second.numbers[0] ?? 0);
    expect(await toWake()).toEqual({ [doc.id]: [second.seq] });
    for (const number of second.numbers) await doc.draft(busy, "Because.", number);
    await doc.publish();
    expect(await toWake()).toEqual({});
    const third = await review(...first.numbers);
    for (const number of third.numbers) await doc.reply(number);
    expect(await toWake()).toEqual({});
  });

  it("counts an answer only for the comment it names, not for the one its thread began with", async () => {
    const doc = await docOfIts();
    const numbers = [await doc.draft(owner, "Why one?"), await doc.draft(owner, "Why two?")];
    const review = (await doc.publish(owner)).message?.conv_seq;
    const inThread = await doc.asked("I wonder too.", { id: colleague.id, kind: "agent", handle: colleague.handle, role: "member" }, numbers[0]);
    await doc.reply(inThread.number);
    await doc.reply(numbers[1] ?? 0);
    expect(await toWake()).toEqual({ [doc.id]: [review] });
  });

  it("still wakes the agent when it only resolves it", async () => {
    const doc = await docOfIts();
    const asked = await doc.asked("Why one?");
    await database.db.transaction((tx) => updateComment(tx, busy, doc.ref, asked.number, { resolved: true }));
    expect(await toWake()).toEqual({ [doc.id]: [asked.seq] });
  });

  it("still wakes the agent when a Run of its for a Task answers it, or a part of it", async () => {
    const doc = await docOfIts();
    const numbers = [await doc.draft(owner, "Why one?"), await doc.draft(owner, "Why two?")];
    const review = (await doc.publish(owner)).message?.conv_seq ?? 0;
    const outsideTasks = busy;
    const task = await database.db.transaction(async (tx) => {
      const own = await insertTask(tx, workspace.ownerId, { assigneeId: workspace.agentId, status: "in_progress", homeId: workspace.channelId });
      return startRun(tx, workspace, { taskId: own.id, targetConversationId: own.workroomId });
    });
    busy = { ...busy, run: { id: task.id, runnerId: workspace.runnerId } };
    for (const number of numbers) await doc.reply(number, { seen: { upToSeq: review, messageIds: [] } });
    expect((await toWake())[doc.id]).toEqual([review]);

    busy = outsideTasks;
    await doc.reply(numbers[1] ?? 0);
    expect((await toWake())[doc.id]).toEqual([review]);
    await doc.reply(numbers[0] ?? 0);
    expect((await toWake())[doc.id]).toBeUndefined();
  });

  it("is done with by a reply with the agent's own token, outside a Run", async () => {
    const doc = await docOfIts();
    const asked = await doc.asked("Why one?");
    const { run: _, ...itself } = busy;
    await doc.comment(itself, "Because.", { reply_to: asked.number });
    expect(await toWake()).toEqual({});
  });
});
