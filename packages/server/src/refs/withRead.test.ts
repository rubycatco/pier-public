import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ReadMessagesResponse, RefsResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { conversations, readStates, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { readMessages } from "../messages/readMessages.ts";

/** What refers to a Task, a Doc or a thread's message, given with a read of it; with `refs=new` only what is new (T-218). */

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

async function read(actor: TestActor, target: string, query: string): Promise<ReadMessagesResponse> {
  const page = await api.read(actor, target, query);
  expect([page.status, page.error?.message], `reading ${target}${query}`).toEqual([200, undefined]);
  return page.body;
}

/** The excerpts of what a read with `refs=` lists, and how many there are in all. */
async function listed(actor: TestActor, target: string, query: string): Promise<[number, string[]]> {
  const refs: RefsResponse | undefined = (await read(actor, target, query)).refs;
  expect(refs, `refs with ${target}${query}`).toBeDefined();
  return [refs?.total ?? -1, refs?.sources.map((source) => source.excerpt) ?? []];
}

async function newTask(title: string): Promise<string> {
  const made = await api.createTask(owner, { title });
  expect(made.status, made.error?.message).toBe(201);
  return made.body.task.ref;
}

async function workroomOf(task: string): Promise<string> {
  const [row] = await database.db
    .select({ id: tasks.workroomConversationId })
    .from(tasks)
    .where(eq(tasks.taskNumber, Number(task.slice(2))));
  return row?.id ?? "";
}

/** The time `refs=` keeps for the actor on a conversation, as Postgres writes it; undefined without a row. */
async function keptFor(actor: TestActor, conversationId: string): Promise<string | undefined> {
  const [row] = await database.db
    .select({ at: sql<string>`${readStates.updatedAt}::text` })
    .from(readStates)
    .where(and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId)));
  return row?.at;
}

describe("refs=new with a read of a Task", () => {
  it("lists a reference made since the last read once, though the Task has no new message, and nothing more", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan: deploy on Friday.");
    await say(other, general, `Older note on ${task}.`);
    expect(await listed(agent, task, "?refs=all")).toEqual([1, [`Older note on ${task}.`]]);

    const root = await say(owner, general, "Two things to settle.");
    await say(other, `${general}:${root.conv_seq}`, `This conflicts with ${task}.`);
    const next = await read(agent, task, "?unread=true&refs=new");
    expect(next.messages).toEqual([]);
    expect(next.refs?.total).toBe(1);
    expect(next.refs?.sources[0]).toMatchObject({
      ref: `${general}:${root.conv_seq}:1`,
      sender_handle: other.handle,
      excerpt: `This conflicts with ${task}.`,
    });
    // Asked again: nothing new, so nothing listed, and the page is as it would be without refs=.
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([0, []]);
  });

  it("is moved by no other read: not by a plain or peeking read, paging back, nor GET /api/refs", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    expect(await listed(agent, task, "?refs=all")).toEqual([0, []]);
    const kept = await keptFor(agent, await workroomOf(task));
    expect(kept).toBeDefined();

    await say(other, general, `Note on ${task}.`);
    await say(owner, task, "More plan.");
    await read(agent, task, "");
    await read(agent, task, "?unread=true");
    await read(agent, task, "?peek=true");
    await read(agent, task, "?before=2");
    expect((await api.call<RefsResponse>(agent.token, "GET", `/api/refs?ref=${task}`)).body.total).toBe(1);
    expect(await keptFor(agent, await workroomOf(task))).toBe(kept);

    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([1, [`Note on ${task}.`]]);
  });

  it("lists every reference the first time, even where a plain read made the reader's row before", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    await say(other, general, `Note on ${task}.`);
    await read(agent, task, "");
    expect(await keptFor(agent, await workroomOf(task))).toBe("-infinity");
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([1, [`Note on ${task}.`]]);
  });

  it("keeps the time where it was when the read fails after it, so a retry lists the place again", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    await listed(agent, task, "?refs=all");
    await say(other, general, `Note on ${task}.`);
    const failed = inTx(async (tx) => {
      const reader = { id: agent.id, handle: agent.handle, kind: "agent" as const, role: "member" as const };
      const page = await readMessages(tx, reader, task, { unread: "true", refs: "new", limit: 50 });
      expect(page.refs?.total).toBe(1);
      throw new Error("the read fails after listing");
    });
    await expect(failed).rejects.toThrow("the read fails after listing");
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([1, [`Note on ${task}.`]]);
  });

  it("counts only places the reader may see", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    await listed(other, task, "?refs=all");
    const hidden = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    await say(owner, `#${hidden.name}`, `SECRET about ${task}`);
    await say(owner, `@${agent.handle}`, `SECRET dm about ${task}`);
    await say(owner, general, `Public note on ${task}.`);
    const seen = await read(other, task, "?unread=true&refs=new");
    expect([seen.refs?.total, seen.refs?.sources.map((source) => source.excerpt)]).toEqual([1, [`Public note on ${task}.`]]);
    expect(JSON.stringify(seen)).not.toContain("SECRET");
  });

  it("lists one row per place with how many new references it holds, the newest ten of eleven places", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    await say(other, general, `Seen before: ${task}`);
    await listed(agent, task, "?refs=all");
    for (let note = 1; note <= 3; note += 1) await say(other, general, `${note}: on ${task}`);
    const inChannel = (await read(agent, task, "?unread=true&refs=new")).refs;
    expect([inChannel?.total, inChannel?.sources.map((source) => [source.excerpt, source.count])]).toEqual([1, [[`3: on ${task}`, 3]]]);

    for (let place = 1; place <= 11; place += 1) await say(owner, await newTask(`Place ${place}`), `${place}: about ${task}`);
    const [total, excerpts] = await listed(agent, task, "?unread=true&refs=new");
    expect([total, excerpts.length, excerpts[0], excerpts.at(-1)]).toEqual([11, 10, `11: about ${task}`, `2: about ${task}`]);
  });
});

describe("refs=new with a read of a Doc or a thread", () => {
  it("counts a line of a Doc when it came to refer to it, once, whatever else changed in the Doc", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    const doc = (await api.createDoc(owner, { title: "Spec", content: "# Spec\n\nNothing yet.\n\nOther line.\n" })).body.doc;
    await listed(agent, task, "?refs=all");

    // v2 refers to the Task and v3 changes another line: both since the last read, listed once.
    const edit = async (from: string, to: string) => {
      const edited = await api.editDoc(owner, doc.ref, { edits: [{ old_text: from, new_text: to }] });
      expect(edited.status, edited.error?.message).toBe(200);
    };
    await edit("Nothing yet.", `For ${task}.`);
    await edit("Other line.", "Another line.");
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([1, [`For ${task}.`]]);
    // An edit elsewhere after that read: the version before already referred to it.
    await edit("Another line.", "Third line.");
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([0, []]);
    // Gone and back again before the next read, as it was: the version the reader last saw had that line.
    await edit(`For ${task}.`, "For nothing.");
    await edit("For nothing.", `For ${task}.`);
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([0, []]);
    // A line that now refers to it in other words is a new reference, the line the reader saw is not listed again.
    await edit("Third line.", `Also ${task}.`);
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([1, [`Also ${task}.`]]);
    // Two long lines alike in their first part, shortened alike: the second is still new.
    const long = (end: string) => `${task} ${"x".repeat(300)} ${end}`;
    await edit(`Also ${task}.`, long("first"));
    await listed(agent, task, "?unread=true&refs=new");
    await edit(`For ${task}.`, long("second"));
    const [total, excerpts] = await listed(agent, task, "?unread=true&refs=new");
    expect([total, excerpts.length, excerpts[0]?.endsWith("…")]).toEqual([1, 1, true]);
  });

  it("lists what is new about a Doc with a read of the Doc", async () => {
    const doc = (await api.createDoc(owner, { title: "Spec", content: "# Spec\n" })).body.doc;
    await say(owner, doc.ref, "Comments welcome.");
    expect(await listed(agent, doc.ref, "?refs=all")).toEqual([0, []]);
    await say(other, general, `Read ${doc.ref} first.`);
    expect(await listed(agent, doc.ref, "?unread=true&refs=new")).toEqual([1, [`Read ${doc.ref} first.`]]);
    expect(await listed(agent, doc.ref, "?unread=true&refs=new")).toEqual([0, []]);
  });

  it("lists what is new about a thread's message with a read of its thread, the Task's time apart", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    const root = await say(owner, general, "The token question.");
    await say(agent, `${general}:${root.conv_seq}`, "Looking.");
    const thread = `${general}:${root.conv_seq}`;
    const first = await read(agent, thread, "?refs=all");
    expect([first.refs?.ref, first.refs?.message?.conv_seq, first.refs?.total]).toEqual([thread, root.conv_seq, 0]);
    await listed(agent, task, "?refs=all");

    await say(other, task, `See ${thread} and ${task}:1.`);
    await say(other, general, `About ${task}.`);
    expect(await listed(agent, thread, "?unread=true&refs=new")).toEqual([1, [`See ${thread} and ${task}:1.`]]);
    // Reading the thread moved its own time only: the Task still has its new place.
    expect(await listed(agent, task, "?unread=true&refs=new")).toEqual([1, [`About ${task}.`]]);
  });

  it("is refused with a channel, a direct conversation, and with peek", async () => {
    const task = await newTask("Deploy");
    await say(owner, task, "Plan.");
    for (const [target, query] of [
      [general, "?refs=all"],
      [`@${owner.handle}`, "?refs=new"],
      [task, "?peek=true&refs=new"],
    ] as const) {
      await say(owner, `@${agent.handle}`, "hello");
      const refused = await api.read(agent, target, query);
      expect([refused.status, refused.error?.code], `${target}${query}`).toEqual([400, "INVALID_REQUEST"]);
    }
    // Nothing was kept for the refused reads.
    const [kept] = await database.db
      .select({ id: conversations.id })
      .from(readStates)
      .innerJoin(conversations, eq(conversations.id, readStates.targetId))
      .where(and(eq(readStates.actorId, agent.id), sql`${readStates.updatedAt} <> '-infinity'`));
    expect(kept).toBeUndefined();
  });
});
