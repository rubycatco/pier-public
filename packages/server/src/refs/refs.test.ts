import { and, eq, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ArchiveChannelResponse, RefsResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { conversationMembers, conversations, messageReceipts, readStates, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, legacyDirectReply, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

/** What refers to a Task, a Doc or a message (T-212): found when asked, among what the reader may see. */

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

let workspace: Workspace;
let owner: TestActor;
let agent: TestActor;
let other: TestActor;
let general: string;
beforeEach(async () => {
  workspace = await inTx(seedWorkspace);
  owner = workspace.owner;
  agent = workspace.agent;
  other = await inTx((tx) => createActor(tx, "agent"));
  general = `#${workspace.channelName}`;
});

async function say(actor: TestActor, target: string, content: string) {
  const sent = await api.send(actor, target, { content, force: true });
  expect([sent.status, sent.error?.message], `sending "${content}" to ${target}`).toEqual([201, undefined]);
  return sent.body.message;
}

const refs = (actor: TestActor, ref: string, query = "") =>
  api.call<RefsResponse>(actor.token, "GET", `/api/refs?${new URLSearchParams({ ref })}${query}`);

async function refsOf(actor: TestActor, ref: string, query = ""): Promise<RefsResponse> {
  const found = await refs(actor, ref, query);
  expect([found.status, found.error?.message], `refs of ${ref}`).toEqual([200, undefined]);
  return found.body;
}

const sourcesOf = async (actor: TestActor, ref: string): Promise<string[]> => (await refsOf(actor, ref, "&limit=100")).sources.map((source) => source.ref);

async function newTask(title: string, home?: string): Promise<string> {
  const made = await api.createTask(owner, { title, ...(home === undefined ? {} : { home }) });
  expect(made.status, made.error?.message).toBe(201);
  return made.body.task.ref;
}

describe("a message and its thread", () => {
  it("names a reply in a thread from a Task, and the reply lists the Task's message, from a page the thread is past", async () => {
    const root = await say(owner, general, "Two things: the token, and the deploy.");
    for (let reply = 1; reply <= 3; reply += 1) await say(agent, `${general}:${root.conv_seq}`, `Reply ${reply}`);
    const task = await newTask("Follow up");
    const citing = await say(other, task, `见 ${general}:${root.conv_seq}:3，还有 \`${general}:${root.conv_seq}:2\``);

    const reply = await refsOf(owner, `${general}:${root.conv_seq}:3`);
    expect(reply.ref).toBe(`${general}:${root.conv_seq}:3`);
    expect(reply.conversation.target).toBe(`${general}:${root.conv_seq}`);
    expect([reply.message?.conv_seq, reply.message?.content]).toEqual([3, "Reply 3"]);
    expect(reply.total).toBe(1);
    expect(reply.sources[0]).toMatchObject({
      ref: `${task}:${citing.conv_seq}`,
      kind: "message",
      conversation_target: task,
      seq: citing.conv_seq,
      sender_handle: other.handle,
      excerpt: `见 ${general}:${root.conv_seq}:3，还有 \`${general}:${root.conv_seq}:2\``,
    });
    // In code it is no reference.
    expect((await refsOf(owner, `${general}:${root.conv_seq}:2`)).total).toBe(0);
    // The source's own reference reads back to it.
    const back = await refsOf(owner, `${task}:${citing.conv_seq}`);
    expect([back.conversation.target, back.message?.id]).toEqual([task, citing.id]);
  });

  it("opens a message with no replies without making its thread, and a number past the end is not found", async () => {
    const root = await say(owner, general, "No replies here.");
    await say(agent, general, `see ${general}:${root.conv_seq}`);
    const found = await refsOf(owner, `${general}:${root.conv_seq}`);
    expect([found.message?.content, found.message?.thread_replies, found.total]).toEqual(["No replies here.", undefined, 1]);
    const threads = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.parentMessageId, root.id));
    expect(threads).toEqual([]);

    const missing = await refs(owner, `${general}:${root.conv_seq + 10}`);
    expect([missing.status, missing.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    expect((await refs(owner, `${general}:${root.conv_seq}:1`)).status).toBe(404);
    expect((await refs(owner, "T-999")).status).toBe(404);
    expect((await refs(owner, general)).status).toBe(400);
  });

  it("reads one direct message the same for both of its two, and for no one else", async () => {
    const root = await say(owner, `@${agent.handle}`, "Which scope?");
    // A thread kept from when direct messages had them (T-669).
    await inTx((tx) => legacyDirectReply(tx, root.conversation_id, root.conv_seq, { senderId: agent.id, content: "Read only." }));
    const pair = [owner.handle, agent.handle].toSorted().join("+");
    const ref = `dm:${pair}:${root.conv_seq}:1`;
    await say(owner, `@${agent.handle}`, `As ${ref} says.`);

    const mine = await refsOf(owner, ref);
    const theirs = await refsOf(agent, ref);
    expect([mine.ref, mine.conversation.target, mine.message?.content]).toEqual([ref, `@${agent.handle}:${root.conv_seq}`, "Read only."]);
    expect([theirs.ref, theirs.conversation.target, theirs.message?.content]).toEqual([ref, `@${owner.handle}:${root.conv_seq}`, "Read only."]);
    // Each of the two sees the citing message, named the same.
    expect(mine.sources.map((source) => source.ref)).toEqual([`dm:${pair}:${root.conv_seq + 1}`]);
    expect(theirs.sources.map((source) => source.ref)).toEqual([`dm:${pair}:${root.conv_seq + 1}`]);
    // Anyone else: as if there were no such message.
    const outside = await refs(other, ref);
    expect([outside.status, outside.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
  });
});

describe("what refers to a Task or a Doc", () => {
  it("keeps a message of the Task that names the Task, lists a message that names it twice once, and leaves out T-420", async () => {
    const task = await newTask("Ship it");
    const inside = await say(agent, task, `${task} 的第一步，${task} 再说一次`);
    await say(agent, general, `${task}0 is another Task`);
    // Pier's own events and projections are no source.
    expect(await sourcesOf(owner, task)).toEqual([`${task}:${inside.conv_seq}`]);
  });

  it("counts a reference written with a Markdown escape or a character reference, as the page links it", async () => {
    const task = await newTask("Escaped");
    const number = task.slice(2);
    await say(agent, general, `escaped T\\-${number}`);
    await say(agent, general, `entity T&#45;${number}`);
    await say(agent, general, `in code \`T\\-${number}\``);
    expect((await refsOf(owner, task)).sources.map((source) => source.excerpt).toSorted()).toEqual(
      [`entity T&#45;${number}`, `escaped T\\-${number}`].toSorted(),
    );
  });

  it("finds T-n past 2,000 newer messages and Docs that name T-n0 to T-n9 or T-n:5 (T-412)", async () => {
    const task = await newTask("First");
    const n = task.slice("T-".length);
    const cited = await say(owner, general, `please look at ${task} today`);
    const doc = (await api.createDoc(owner, { title: "Plan", content: `# Plan\n\nStart with ${task}.\n`, home: general })).body.doc;
    expect(await sourcesOf(owner, task)).toEqual([doc.ref, `${general}:${cited.conv_seq}`]);

    // Newer texts that name other Tasks, or one of this Task's messages, with the same start.
    const lookAlike = (number: SQL) => sql`'done with T-' || ${n}::text || (${number} % 10)::text || ' and T-' || ${n}::text || ':' || ${number}::text`;
    await database.db.execute(sql`
      INSERT INTO messages (conversation_id, conv_seq, sender_id, kind, content, created_at)
      SELECT ${workspace.channelId}::uuid, 100000 + g, ${owner.id}::uuid, 'chat', ${lookAlike(sql`g`)}, now() + interval '1 minute'
      FROM generate_series(1, 2000) AS g`);
    await database.db.execute(sql`
      WITH made AS (
        INSERT INTO conversations (kind, parent_conversation_id)
        SELECT 'doc', ${workspace.channelId}::uuid FROM generate_series(1, 2000) RETURNING id
      ), numbered AS (
        INSERT INTO docs (conversation_id, title, created_by) SELECT id, 'Look-alike', ${owner.id}::uuid FROM made RETURNING id, doc_number
      )
      INSERT INTO doc_versions (doc_id, version, author_id, content, block_blame, event_seq)
      SELECT id, 1, ${owner.id}::uuid, ${lookAlike(sql`doc_number`)}, '[]'::jsonb, 1 FROM numbered`);

    expect(await sourcesOf(owner, task)).toEqual([doc.ref, `${general}:${cited.conv_seq}`]);
  });

  it("counts a Doc by its text now, and only chat messages", async () => {
    const task = await newTask("Write the spec");
    const doc = (await api.createDoc(owner, { title: "Spec", content: `# Spec\n\nFor ${task}.\n` })).body.doc;
    expect((await refsOf(owner, task)).sources).toEqual([
      expect.objectContaining({ ref: doc.ref, kind: "doc", title: "Spec", excerpt: `For ${task}.` }),
    ]);
    const edited = await api.editDoc(owner, doc.ref, { edits: [{ old_text: `For ${task}.`, new_text: "For nothing yet." }] });
    expect(edited.status, edited.error?.message).toBe(200);
    expect((await refsOf(owner, task)).total).toBe(0);
  });

  it("lists every one of 11 places a page at a time, the oldest last", async () => {
    const task = await newTask("Popular");
    const said = [];
    for (let n = 1; n <= 11; n += 1) said.push(await say(agent, general, `${n}: about ${task}`));
    const first = await refsOf(owner, task);
    expect([first.total, first.sources.length, first.offset]).toEqual([11, 10, 0]);
    const rest = await refsOf(owner, task, "&offset=10");
    expect(rest.sources.map((source) => source.excerpt)).toEqual([`1: about ${task}`]);
    expect(rest.sources[0]?.seq).toBe(said[0]?.conv_seq);
  });

  it("shows only the places the reader may see, in the count, the excerpts and the pages, also once access is gone", async () => {
    // A public Task; a direct message between owner and agent and a Doc in a private channel both refer to it.
    const task = await newTask("Public work");
    const privateChannel = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const doc = (await api.createDoc(owner, { title: "Secret plan", content: `SECRET for ${task}\n`, home: `#${privateChannel.name}` })).body.doc;
    await say(owner, `@${agent.handle}`, `SECRET dm about ${task}`);
    await say(owner, general, `public note on ${task}`);

    const ownerView = await refsOf(owner, task);
    expect(ownerView.total).toBe(3);
    expect(ownerView.sources.map((source) => source.ref)).toContain(doc.ref);

    const outsider = await refsOf(other, task);
    expect([outsider.total, outsider.sources.map((source) => source.excerpt)]).toEqual([1, [`public note on ${task}`]]);
    expect((await refsOf(other, task, "&offset=1")).sources).toEqual([]);
    expect(JSON.stringify(await refsOf(other, task, "&limit=100"))).not.toContain("SECRET");

    expect((await refsOf(agent, task)).total).toBe(3);
    // The agent leaves the private channel: the Doc is gone from its list, the direct message stays.
    await database.db
      .delete(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, privateChannel.id), eq(conversationMembers.actorId, agent.id)));
    const agentView = await refsOf(agent, task);
    expect([agentView.total, agentView.sources.some((source) => source.ref === doc.ref)]).toEqual([2, false]);
  });

  it("names a source in an archived channel by its id, so it leads back there after the name is taken again", async () => {
    const task = await newTask("Old work");
    const old = await say(owner, general, `old note on ${task}`);
    const archived = await api.call<ArchiveChannelResponse>(owner.token, "POST", `/api/channels/${workspace.channelId}/archive`);
    expect(archived.status, archived.error?.message).toBe(200);
    const made = await api.call(owner.token, "POST", "/api/channels", { body: { name: workspace.channelName, private: false } });
    expect(made.status, made.error?.message).toBe(201);
    await say(owner, general, `new note on ${task}`);

    const sources = await sourcesOf(owner, task);
    // The new channel's message by its name, the archived one's by its id.
    expect(sources).toEqual([expect.stringMatching(new RegExp(`^${general}:\\d+$`)), `${workspace.channelId}:${old.conv_seq}`]);
    const back = await refsOf(owner, `${workspace.channelId}:${old.conv_seq}`);
    expect([back.conversation.id, back.message?.content]).toEqual([workspace.channelId, `old note on ${task}`]);
  });

  it("moves no read position, receipt or Freshness Gate of the places it lists", async () => {
    const task = await newTask("Quiet");
    await say(owner, `@${agent.handle}`, `@${agent.handle} please look at ${task}`);
    const before = {
      states: await database.db.select().from(readStates).where(eq(readStates.actorId, agent.id)),
      receipts: await database.db.select().from(messageReceipts).where(eq(messageReceipts.actorId, agent.id)),
    };
    expect((await refsOf(agent, task)).total).toBe(1);
    expect(await database.db.select().from(readStates).where(eq(readStates.actorId, agent.id))).toEqual(before.states);
    expect(await database.db.select().from(messageReceipts).where(eq(messageReceipts.actorId, agent.id))).toEqual(before.receipts);
    // The message is still unseen: sending there without reading it first is held back.
    const held = await api.send(agent, `@${owner.handle}`, { content: "ok" });
    expect(held.status).toBe(409);
  });
});

const rows = (found: RefsResponse) => found.sources.map((source) => [source.ref, source.count]);

describe("one row per place, and each reference on its own (T-219)", () => {
  it("lists a Doc's six lines, a thread's three replies and a Task's message as three places, each reference still on its own", async () => {
    const task = await newTask("Busy");
    const root = await say(owner, general, "Where do we stand?");
    const thread = `${general}:${root.conv_seq}`;
    for (let reply = 1; reply <= 3; reply += 1) await say(agent, thread, `Reply ${reply} on ${task}`);
    const other50 = await newTask("Other work");
    const cite = await say(agent, other50, `Waits for ${task}`);
    const lines = ["Mon: opened", "Tue: reviewed", `Wed: ${task} and ${task} again`, "Thu: merged", "Fri: deployed", "Sat: closed"];
    const text = `# Log\n\n${lines.map((line, n) => (n === 2 ? `- ${line}` : `- ${line} ${task}`)).join("\n")}\n\n\`${task}\` in code\n`;
    const doc = (await api.createDoc(owner, { title: "Log", content: text })).body.doc;

    const grouped = await refsOf(owner, task, "&group=place");
    expect(grouped.total).toBe(3);
    expect(rows(grouped)).toEqual([
      [doc.ref, 6],
      [`${other50}:${cite.conv_seq}`, 1],
      [`${thread}:3`, 3],
    ]);
    // The Doc's row is its first line, the thread's its newest reply.
    expect(grouped.sources.map((source) => source.excerpt)).toEqual([`- Mon: opened ${task}`, `Waits for ${task}`, `Reply 3 on ${task}`]);

    // Each reference: the Doc's six lines in the order of its text, a line naming it twice once, the code not at all.
    const each = await refsOf(owner, task, "&limit=100");
    expect(each.total).toBe(10);
    expect(each.sources.filter((source) => source.kind === "doc").map((source) => [source.line, source.excerpt])).toEqual([
      [3, `- Mon: opened ${task}`],
      [4, `- Tue: reviewed ${task}`],
      [5, `- Wed: ${task} and ${task} again`],
      [6, `- Thu: merged ${task}`],
      [7, `- Fri: deployed ${task}`],
      [8, `- Sat: closed ${task}`],
    ]);
    expect(each.sources.every((source) => source.count === undefined)).toBe(true);
    // With the paragraph or item around it, for a Doc's rows alone (T-1724); nothing else of the Doc goes out.
    expect(grouped.sources.map((source) => source.passage)).toEqual([`- Mon: opened ${task}`, undefined, undefined]);
    expect(Object.keys(each.sources[0] ?? {}).toSorted()).toEqual(["at", "conversation_target", "excerpt", "kind", "line", "passage", "ref", "title"]);
    // One place's references, as the page opens a row.
    const inThread = await refsOf(owner, task, `&place=${encodeURIComponent(thread)}`);
    expect([inThread.total, inThread.sources.map((source) => source.ref)]).toEqual([3, [`${thread}:3`, `${thread}:2`, `${thread}:1`]]);
    expect(rows(await refsOf(owner, task, `&group=place&place=${encodeURIComponent(doc.ref)}`))).toEqual([[doc.ref, 6]]);
  });

  it("pages through 11 places, where the oldest reference is in the place with the newest", async () => {
    const task = await newTask("Everywhere");
    const oldest = await say(owner, general, `first word on ${task}`);
    const workrooms = [];
    for (let n = 1; n <= 10; n += 1) {
      const room = await newTask(`Room ${n}`);
      workrooms.push(room);
      await say(agent, room, `room ${n} on ${task}`);
    }
    const newest = await say(owner, general, `last word on ${task}`);

    const first = await refsOf(owner, task, "&group=place");
    expect([first.total, first.sources.length]).toEqual([11, 10]);
    expect(first.sources[0]).toMatchObject({ ref: `${general}:${newest.conv_seq}`, count: 2 });
    const rest = await refsOf(owner, task, "&group=place&offset=10");
    expect(rest.sources.map((source) => source.conversation_target)).toEqual([workrooms[0]]);

    const each = await refsOf(owner, task, "&limit=100");
    expect(each.total).toBe(12);
    expect(each.sources.at(-1)?.ref).toBe(`${general}:${oldest.conv_seq}`);
  });

  it("counts a Task made from a message as a reference there, with what its workroom says of the message, done or not", async () => {
    const root = await say(owner, general, "Can we cache the token?");
    const message = `${general}:${root.conv_seq}`;
    const made = await api.createTask(owner, { title: "Cache the token", from_message: { target: general, seq: root.conv_seq } });
    expect(made.status, made.error?.message).toBe(201);
    const task = made.body.task.ref;
    const cite = await say(agent, task, `As ${message} asked.`);

    const grouped = await refsOf(owner, message, "&group=place");
    expect(grouped.total).toBe(1);
    expect(grouped.sources[0]).toMatchObject({
      ref: `${task}:${cite.conv_seq}`,
      kind: "message",
      conversation_target: task,
      excerpt: `As ${message} asked.`,
      count: 2,
      made_from: true,
    });
    const each = await refsOf(owner, message);
    expect(each.sources.map((source) => [source.kind, source.ref])).toEqual([
      ["message", `${task}:${cite.conv_seq}`],
      ["task", task],
    ]);
    expect(each.sources[1]).toMatchObject({ conversation_target: task, title: "Cache the token", excerpt: "Cache the token" });

    // Done, it still came from there.
    await database.db.update(tasks).set({ status: "done" }).where(eq(tasks.taskNumber, Number(task.slice(2))));
    expect(rows(await refsOf(owner, message, "&group=place"))).toEqual([[`${task}:${cite.conv_seq}`, 2]]);
  });

  it("leaves out a Task made from the message that the reader may not see, from the rows, the counts and the pages", async () => {
    const root = await say(owner, general, "Two follow-ups.");
    const message = `${general}:${root.conv_seq}`;
    const privateChannel = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const hidden = await api.createTask(owner, { title: "SECRET follow-up", from_message: { target: general, seq: root.conv_seq } });
    expect(hidden.status, hidden.error?.message).toBe(201);
    // Moved since into a private channel the outsider is not in.
    const [row] = await database.db.select({ workroom: tasks.workroomConversationId }).from(tasks).where(eq(tasks.id, hidden.body.task.id));
    await database.db.update(conversations).set({ parentConversationId: privateChannel.id }).where(eq(conversations.id, row?.workroom ?? ""));
    const open = await api.createTask(owner, { title: "Open follow-up", from_message: { target: general, seq: root.conv_seq } });
    expect(open.status, open.error?.message).toBe(201);

    expect(rows(await refsOf(owner, message, "&group=place"))).toEqual([
      [open.body.task.ref, 1],
      [hidden.body.task.ref, 1],
    ]);
    for (const query of ["", "&group=place"]) {
      const outsider = await refsOf(other, message, query);
      expect([outsider.total, outsider.sources.map((source) => source.ref)]).toEqual([1, [open.body.task.ref]]);
      expect((await refsOf(other, message, `${query}&offset=1`)).sources).toEqual([]);
      expect(JSON.stringify(outsider)).not.toContain("SECRET");
    }
  });

  it("finds a Task made from a message of an archived channel, which no text can name", async () => {
    const root = await say(owner, general, "Old question.");
    const made = await api.createTask(owner, { title: "Old answer", from_message: { target: general, seq: root.conv_seq } });
    expect(made.status, made.error?.message).toBe(201);
    const archived = await api.call<ArchiveChannelResponse>(owner.token, "POST", `/api/channels/${workspace.channelId}/archive`);
    expect(archived.status, archived.error?.message).toBe(200);
    expect(rows(await refsOf(owner, `${workspace.channelId}:${root.conv_seq}`, "&group=place"))).toEqual([[made.body.task.ref, 1]]);
  });

  it("takes only group=place", async () => {
    const task = await newTask("Asked oddly");
    const refused = await refs(owner, task, "&group=conversation");
    expect([refused.status, refused.error?.code]).toEqual([400, "INVALID_REQUEST"]);
  });
});
