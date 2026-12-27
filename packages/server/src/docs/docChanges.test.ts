import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { DocBeingEditedDto, DocChangeDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { docVersions, runs } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, insertTask, messagesOf, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { changedLines, spansByDoc } from "./docChanges.ts";

let database: Database;
let api: ApiClient;
/** How often browsers were told to read the live Runs again. */
let runsChanged = 0;
const tellRuns = () => (runsChanged += 1);
let workspace: Workspace;
let channel: string;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onRunsChanged: tellRuns,
      onTaskChanged: (change) => {
        if (change.editingChanged === true) tellRuns();
      },
    }),
  );
});
afterAll(() => database.close());
beforeEach(async () => {
  workspace = await inTx((tx) => seedWorkspace(tx));
  channel = `#${workspace.channelName}`;
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type Caller = Parameters<ApiClient["createDoc"]>[0];

const ok = <T>(result: { readonly status: number; readonly body: T }): T => {
  expect(result.status, JSON.stringify(result.body)).toBeLessThan(300);
  return result.body;
};
const make = async (caller: Caller, body: Record<string, unknown> = {}) =>
  ok(await api.createDoc(caller, { title: "Release plan", content: "one\n\ntwo\n\nthree", home: null, ...body })).doc;
const change = async (caller: Caller, ref: string, from: string, to: string) =>
  ok(await api.editDoc(caller, ref, { edits: [{ old_text: from, new_text: to }] }));
const say = async (caller: Caller, target: string, content: string, more: Record<string, unknown> = {}) =>
  ok(await api.send(caller, target, { content, force: true, ...more })).message;
/** The page as the web page asks for it. */
const page = async (caller: Caller, target: string) => ok(await api.read(caller, target, "?include_previews=true&peek=true")).messages;
/** What each message of the conversation shows of Docs, by its text. */
const lines = async (caller: Caller, target: string): Promise<Record<string, readonly DocChangeDto[]>> =>
  Object.fromEntries((await page(caller, target)).flatMap((message) => (message.doc_changes === undefined ? [] : [[message.content, message.doc_changes]])));
const editing = async (caller: Caller, runId: string): Promise<readonly DocBeingEditedDto[] | undefined> =>
  ok(await api.runs(caller)).runs.find((run) => run.id === runId)?.editing;
/** Its turn ends, dated as its daemon would, and it waits; `workAgain` begins the next. */
const endTurn = (runId: string) => database.db.update(runs).set({ status: "idle", lastTurnEndedAt: sql`clock_timestamp()` }).where(eq(runs.id, runId));
const workAgain = (runId: string, turnFrom = 0) => database.db.update(runs).set({ status: "running", turnFrom }).where(eq(runs.id, runId));

/** A person's topic in the channel that calls on the agent, or not, and its thread's target. */
async function topic(text: string, calls = true): Promise<{ readonly at: string; readonly seq: number }> {
  const said = await say(workspace.owner, channel, calls ? `@${workspace.agent.handle} ${text}` : text);
  return { at: `${channel}:${said.conv_seq}`, seq: said.conv_seq };
}

/** The thread under a new topic, with a Run of the agent's at work in it. */
async function threadWithRun() {
  const { at } = await topic("Bring the plan up to date.");
  const first = await say(workspace.owner, at, "Take your time.");
  const run = await inTx((tx) => startRun(tx, workspace, { targetConversationId: first.conversation_id }));
  return { at, run, asRun: run.asRun, threadId: first.conversation_id };
}

/** A Task the agent has, with its Run at work on it. */
async function taskWithRun(values: Parameters<typeof insertTask>[2] = {}) {
  const task = await inTx((tx) => insertTask(tx, workspace.ownerId, { status: "in_progress", assigneeId: workspace.agentId, ...values }));
  const run = await inTx((tx) => startRun(tx, workspace, { targetConversationId: task.workroomId, taskId: task.id }));
  return { ref: `T-${task.number}`, run, asRun: run.asRun };
}

describe("counting", () => {
  it("counts lines that differ in order, and no blank ones", () => {
    expect(changedLines("a\nb\nc", "a\n\n\nb\nx\nc\n")).toEqual({ added: 1, removed: 0 });
    expect(changedLines("a\nb\nc", "a\nB\nc")).toEqual({ added: 1, removed: 1 });
    expect(changedLines("a\nb", "b\na")).toEqual({ added: 1, removed: 1 });
    expect(changedLines("", "a\n\nb")).toEqual({ added: 2, removed: 0 });
    expect(changedLines("a\n", "a\n\n")).toEqual({ added: 0, removed: 0 });
  });

  it("joins versions that follow each other, of one Doc only", () => {
    const rows = [["d", 1], ["d", 2], ["d", 4], ["e", 5]].map(([doc, version]) => ({ doc: String(doc), version: Number(version) }));
    expect(spansByDoc(rows, (row) => row.doc)).toEqual([
      { key: "d", from: null, to: 2 },
      { key: "d", from: 3, to: 4 },
      { key: "e", from: 4, to: 5 },
    ]);
  });
});

describe("under a reply", () => {
  it("shows each Doc once, from before its first change to its last, and the next reply only what came after", async () => {
    const { at, asRun, threadId } = await threadWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "two", "2");
    await change(asRun, doc.ref, "2", "second\n\nmore");
    await say(asRun, at, "Done.");
    await change(asRun, doc.ref, "three", "3");
    const fresh = await make(asRun, { title: "Notes", content: "a\n\nb" });
    await say(asRun, at, "And the rest.");

    expect(await lines(workspace.owner, at)).toEqual({
      // Written twice before the reply, the line counts once.
      "Done.": [{ doc_ref: doc.ref, title: "Release plan", spans: [{ from: 1, to: 3 }], added: 2, removed: 1 }],
      "And the rest.": [
        { doc_ref: doc.ref, title: "Release plan", spans: [{ from: 3, to: 4 }], added: 1, removed: 1 },
        { doc_ref: fresh.ref, title: "Notes", spans: [{ from: null, to: 1 }], added: 2, removed: 0 },
      ],
    });
    // Only the page asks for it, and nothing was said but the replies.
    expect(JSON.stringify(ok(await api.read(workspace.owner, at, "?peek=true")))).not.toContain("doc_changes");
    expect((await messagesOf(database.db, threadId)).map((message) => message.content)).toEqual(["Take your time.", "Done.", "And the rest."]);
  });

  it("comes with every page of messages for a browser, which reads new ones without previews, and for others when asked", async () => {
    const { at, asRun } = await threadWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "two", "2");
    const said = await say(asRun, at, "Done.");
    const browser = await api.webLogin(workspace.owner);
    const read = async (caller: Parameters<ApiClient["read"]>[0]) => ok(await api.read(caller, at, `?peek=true&after=${said.conv_seq - 1}`)).messages;
    expect(await read(browser)).toMatchObject([{ content: "Done.", doc_changes: [{ doc_ref: doc.ref }] }]);
    for (const caller of [workspace.owner, workspace.agent]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await read(caller))[0]).not.toHaveProperty("doc_changes");
    }
  });

  it("leaves out what others, or another Run of the agent's, wrote in between", async () => {
    const { at, asRun } = await threadWithRun();
    const task = await taskWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await change(workspace.owner, doc.ref, "two", "2\n\n2b\n\n2c");
    await change(asRun, doc.ref, "three", "3");
    await change(task.asRun, doc.ref, "2b", "two and a half");
    await change(asRun, doc.ref, "1", "first");
    await say(asRun, at, "Done.");
    await say(task.asRun, task.ref, "One word.");

    expect((await lines(workspace.owner, at))["Done."]).toEqual([
      { doc_ref: doc.ref, title: "Release plan", spans: [{ from: 1, to: 2 }, { from: 3, to: 4 }, { from: 5, to: 6 }], added: 3, removed: 3 },
    ]);
    expect((await lines(workspace.owner, task.ref))["One word."]).toMatchObject([{ spans: [{ from: 4, to: 5 }], added: 1, removed: 1 }]);
  });

  it("gives a person's changes to nobody, and a message sent again nothing new", async () => {
    const { at, asRun } = await threadWithRun();
    const doc = await make(workspace.owner);
    await change(workspace.owner, doc.ref, "one", "1");
    await say(workspace.owner, at, "I changed it.");
    await change(asRun, doc.ref, "two", "2");
    await say(asRun, at, "Done.", { idempotency_key: "done-1" });
    await change(asRun, doc.ref, "three", "3");
    await say(asRun, at, "Done.", { idempotency_key: "done-1" });

    expect(await lines(workspace.owner, at)).toMatchObject({ "Done.": [{ spans: [{ from: 2, to: 3 }] }] });
    await say(asRun, at, "One more.");
    expect((await lines(workspace.owner, at))["One more."]).toMatchObject([{ spans: [{ from: 3, to: 4 }] }]);
  });

  it("keeps in a thread what an earlier turn left unsaid, and leaves nothing to a later Run", async () => {
    const { at, run, asRun, threadId } = await threadWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await endTurn(run.id);
    await workAgain(run.id);
    await say(asRun, at, "What I did before.");
    await change(asRun, doc.ref, "two", "2");
    await database.db.update(runs).set({ status: "stopped", endedAt: sql`now()` }).where(eq(runs.id, run.id));
    const next = await inTx((tx) => startRun(tx, workspace, { targetConversationId: threadId }));
    await say(next.asRun, at, "Hello again.");

    const shown = await lines(workspace.owner, at);
    expect(Object.keys(shown)).toEqual(["What I did before."]);
    expect(shown["What I did before."]).toMatchObject([{ spans: [{ from: 1, to: 2 }] }]);
  });
});

const inChannel = (turnFrom: number) => inTx((tx) => startRun(tx, workspace, { turnFrom }));

describe("a Run woken in a channel", () => {
  it("puts it under its answer in the topic's thread, not under a word in another", async () => {
    const old = await topic("An older topic.");
    const chatter = await topic("Lunch?", false);
    const asked = await topic("Change the plan.");
    const { asRun } = await inChannel(old.seq);
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await say(asRun, old.at, "By the way.");
    await say(asRun, chatter.at, "Soup.");
    await say(asRun, asked.at, "Changed.");

    expect(await lines(workspace.owner, old.at)).toEqual({});
    expect(await lines(workspace.owner, chatter.at)).toEqual({});
    expect(await lines(workspace.owner, asked.at)).toMatchObject({ "Changed.": [{ doc_ref: doc.ref }] });
  });

  it("puts it under a topic of its own, or in that topic's thread", async () => {
    const { asRun } = await inChannel(0);
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    const own = await say(asRun, channel, "The plan is new.");
    await change(asRun, doc.ref, "two", "2");
    await say(asRun, `${channel}:${own.conv_seq}`, "Details.");

    expect(await lines(workspace.owner, channel)).toMatchObject({ "The plan is new.": [{ spans: [{ from: 1, to: 2 }] }] });
    expect(await lines(workspace.owner, `${channel}:${own.conv_seq}`)).toMatchObject({ "Details.": [{ spans: [{ from: 2, to: 3 }] }] });
  });

  it("does not carry what one topic's turn left unsaid to the next topic", async () => {
    const first = await topic("Change the plan.");
    const { id, asRun } = await inChannel(first.seq - 1);
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await endTurn(id);
    const second = await topic("Something else.");
    await workAgain(id, second.seq - 1);
    await change(asRun, doc.ref, "two", "2");
    await say(asRun, second.at, "Here.");

    expect(await lines(workspace.owner, second.at)).toMatchObject({ "Here.": [{ spans: [{ from: 2, to: 3 }], added: 1, removed: 1 }] });
  });

  it("does not show again, or under another reply, what was said in a thread since deleted", async () => {
    const [first, second] = [await topic("Change the plan."), await topic("And the notes.")];
    const { id, asRun } = await inChannel(0);
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    const said = await say(asRun, first.at, "Changed.");
    const own = await say(asRun, channel, "Look at this.");
    await change(asRun, doc.ref, "two", "2");
    const aside = await say(asRun, `${channel}:${own.conv_seq}`, "More.");
    await change(asRun, doc.ref, "three", "3");
    const root = await say(asRun, channel, "The last part.");
    const under = await say(workspace.owner, `${channel}:${root.conv_seq}`, "Thanks.");

    const owner = await api.webLogin(workspace.owner);
    for (const threadId of [said.conversation_id, aside.conversation_id, under.conversation_id]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      ok(await api.deleteThread(owner, threadId));
    }
    expect(await editing(workspace.owner, id)).toBeUndefined();
    await say(asRun, second.at, "The notes too.");
    expect(await lines(workspace.owner, second.at)).toEqual({});
    expect(await lines(workspace.owner, channel)).toEqual({});
    // The Doc has all its versions.
    expect(ok(await api.doc(workspace.owner, doc.ref)).content).toBe("1\n\n2\n\n3");
    expect(await database.db.select({ version: docVersions.version, runId: docVersions.runId, replyId: docVersions.replyId, added: docVersions.linesAdded })
      .from(docVersions).where(eq(docVersions.docId, doc.id)).orderBy(docVersions.version))
      .toEqual([1, 2, 3, 4].map((version) => ({ version, runId: null, replyId: null, added: null })));
  });
});

/** A Doc a person has commented on, with a Run of the agent's at work in its conversation, which has read the comment. */
async function docWithRun() {
  const doc = await make(workspace.owner);
  const asked = ok(await api.comment(workspace.owner, doc.ref, { body: "Please rewrite this." })).comment.number;
  const run = await inTx((tx) => startRun(tx, workspace, { targetConversationId: doc.conversation_id }));
  ok(await api.comments(run.asRun, doc.ref));
  return { doc, asked, run, asRun: run.asRun };
}
/** What each message that published comments shows of Docs, in order: here nothing else is said in the Doc's conversation. */
const underReviews = async (caller: Caller, ref: string) =>
  (await page(caller, ref)).filter((message) => message.kind === "chat").map((message) => message.doc_changes);
const draft = async (caller: Caller, ref: string, body: string) => ok(await api.comment(caller, ref, { body, draft: true }));

/** Each way comments are published, by whoever has drafts on the Doc or, for the first, none. */
const WAYS = {
  "a comment": async (caller: Caller, ref: string) => ok(await api.comment(caller, ref, { body: "Rewritten." })),
  "drafts published together": async (caller: Caller, ref: string) => ok(await api.publishReview(caller, ref)),
  "drafts sent with the Doc's text": async (caller: Caller, ref: string) => {
    const { doc, content } = ok(await api.doc(caller, ref));
    return ok(await api.submitDoc(caller, ref, { base_version: doc.version, content: `${content}\n\nlast`, publish_drafts: true }));
  },
} as const;
const EACH_WAY = Object.keys(WAYS) as (keyof typeof WAYS)[];

describe("under comments on the Doc whose conversation the Run works in", () => {
  it("shows what it changed under its first answer, not again under the next, and tells the page once", async () => {
    const { doc, asked, run, asRun } = await docWithRun();
    runsChanged = 0;
    await change(asRun, doc.ref, "one", "1");
    expect(await editing(workspace.owner, run.id)).toEqual([{ doc_ref: doc.ref, title: "Release plan" }]);
    expect(runsChanged).toBe(1);

    ok(await api.comment(asRun, doc.ref, { reply_to: asked, body: "Rewritten." }));
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    expect(runsChanged).toBe(2);
    ok(await api.comment(asRun, doc.ref, { reply_to: asked, body: "Shorter, too." }));
    expect(runsChanged).toBe(2);

    const line = { doc_ref: doc.ref, title: "Release plan", spans: [{ from: 1, to: 2 }], added: 1, removed: 1 };
    expect(await underReviews(workspace.owner, doc.ref)).toEqual([undefined, [line], undefined]);
  });

  it.each(EACH_WAY)("goes by one rule for %s, and a draft says nothing", async (way) => {
    const { doc, run, asRun } = await docWithRun();
    const other = await make(workspace.owner, { title: "Notes" });
    await change(asRun, doc.ref, "one", "1");
    await change(asRun, other.ref, "two", "2");
    runsChanged = 0;
    if (way !== "a comment") {
      await draft(asRun, doc.ref, "Rewritten.");
      await draft(asRun, doc.ref, "See the notes.");
      expect(await editing(workspace.owner, run.id)).toHaveLength(2);
      expect(await underReviews(workspace.owner, doc.ref)).toEqual([undefined]);
      expect(runsChanged).toBe(0);
    }

    await WAYS[way](asRun, doc.ref);
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    expect(runsChanged).toBe(1);
    const to = way === "drafts sent with the Doc's text" ? 3 : 2;
    expect(await underReviews(workspace.owner, doc.ref)).toMatchObject([
      undefined,
      [{ doc_ref: doc.ref, spans: [{ from: 1, to }] }, { doc_ref: other.ref, spans: [{ from: 1, to: 2 }] }],
    ]);
  });

  it("tells the page nothing of text that came with the comments that speak of it, only of what showed before", async () => {
    const { doc, run, asRun } = await docWithRun();
    runsChanged = 0;
    await draft(asRun, doc.ref, "One line more.");
    await WAYS["drafts sent with the Doc's text"](asRun, doc.ref);
    expect(await underReviews(workspace.owner, doc.ref)).toMatchObject([undefined, [{ spans: [{ from: 1, to: 2 }], added: 1, removed: 0 }]]);
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    expect(runsChanged).toBe(0);

    // Without a draft to publish, the text alone is what it is at.
    await WAYS["drafts sent with the Doc's text"](asRun, doc.ref);
    expect(await editing(workspace.owner, run.id)).toHaveLength(1);
    expect(runsChanged).toBe(1);
  });

  it.each(EACH_WAY)("takes nothing for %s by a Run that works elsewhere, on a Task or in a thread", async (way) => {
    const doc = await make(workspace.owner);
    const [task, thread] = [await taskWithRun(), await threadWithRun()];
    for (const [at, { run, asRun }] of [[task.ref, task], [thread.at, thread]] as const) {
      const plan = await make(workspace.owner, { title: "Plan" });
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await change(asRun, plan.ref, "one", "1");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (way !== "a comment") await draft(asRun, doc.ref, "Rewritten.");
      runsChanged = 0;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await WAYS[way](asRun, doc.ref);
      const withText = way === "drafts sent with the Doc's text";
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await editing(workspace.owner, run.id))?.map((each) => each.doc_ref)).toEqual([...(withText ? [doc.ref] : []), plan.ref]);
      expect(runsChanged).toBe(withText ? 1 : 0);

      // What it says where it works takes them.
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await say(asRun, at, "Done.");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await lines(workspace.owner, at))["Done."]).toHaveLength(withText ? 2 : 1);
    }
    expect(await underReviews(workspace.owner, doc.ref)).toEqual([undefined, undefined]);
  });

  it("leaves out a Doc for whoever cannot see it", async () => {
    const other = await inTx((tx) => createActor(tx, "human"));
    const home = await privately(workspace.ownerId, workspace.agentId);
    const { doc, asRun } = await docWithRun();
    const secret = await make(workspace.owner, { title: "Raises", home: `#${home.name}` });
    await change(asRun, secret.ref, "one", "1");
    ok(await api.comment(asRun, doc.ref, { body: "Moved out of here." }));
    expect(await underReviews(other, doc.ref)).toEqual([undefined, undefined]);
    expect(await underReviews(workspace.owner, doc.ref)).toMatchObject([undefined, [{ doc_ref: secret.ref }]]);
  });
});

describe("on a Task", () => {
  it("goes under its messages, its question and its result, and not under its other records or what it says elsewhere", async () => {
    const source = await say(workspace.owner, channel, "Please change the plan.");
    const { ref, asRun } = await taskWithRun({ originMessageId: source.id });
    const next = await inTx((tx) => insertTask(tx, workspace.ownerId, { status: "todo", assigneeId: workspace.agentId }));
    ok(await api.updateTask(workspace.owner, `T-${next.number}`, { add_dependencies: [ref] }));
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await say(asRun, `${channel}:${source.conv_seq}`, "On it.");
    ok(await api.updateTask(asRun, ref, { labels: { kind: "docs" } }));
    ok(await api.updateTask(asRun, ref, { status: "waiting", waiting_on: "external", waiting_note: "CI" }));
    ok(await api.updateTask(asRun, ref, { status: "waiting", waiting_on: "answer", waiting_note: "Is this right?" }));
    ok(await api.updateTask(workspace.owner, ref, { status: "in_progress" }));
    await change(asRun, doc.ref, "two", "2");
    await say(asRun, ref, "Nearly there.");
    await change(asRun, doc.ref, "three", "3");
    ok(await api.updateTask(asRun, ref, { status: "done", result: "All changed." }));

    const shown = await lines(workspace.owner, ref);
    expect(Object.entries(shown).map(([said, changes]) => [said.replace(/^.*(waits for an? \w+|Nearly|done).*$/s, "$1"), changes[0]?.spans])).toEqual([
      ["waits for a person", [{ from: 1, to: 2 }]],
      ["Nearly", [{ from: 2, to: 3 }]],
      ["done", [{ from: 3, to: 4 }]],
    ]);
    expect(await lines(workspace.owner, channel)).toEqual({});
    expect(await lines(workspace.owner, `${channel}:${source.conv_seq}`)).toEqual({});
    expect(await lines(workspace.owner, `T-${next.number}`)).toEqual({});
  });

  it("lists every Doc its Runs changed, said of or not, without counting lines", async () => {
    const { ref, run, asRun } = await taskWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await say(asRun, ref, "Begun.");
    await change(asRun, doc.ref, "two", "2");
    await change(workspace.owner, doc.ref, "three", "3");
    await database.db.update(runs).set({ status: "stopped", endedAt: sql`now()` }).where(eq(runs.id, run.id));
    const [stored] = await database.db.select().from(runs).where(eq(runs.id, run.id));
    const again = await inTx((tx) => startRun(tx, workspace, { targetConversationId: stored?.targetConversationId ?? "", taskId: stored?.taskId ?? "" }));
    await change(again.asRun, doc.ref, "3", "third");

    expect(ok(await api.task(workspace.owner, ref)).task.doc_changes).toEqual([
      { doc_ref: doc.ref, title: "Release plan", spans: [{ from: 1, to: 3 }, { from: 4, to: 5 }] },
    ]);
    expect(ok(await api.tasks(workspace.owner)).tasks.find((task) => task.ref === ref)).not.toHaveProperty("doc_changes");
    const untouched = await taskWithRun();
    expect(ok(await api.task(workspace.owner, untouched.ref)).task).not.toHaveProperty("doc_changes");
  });
});

describe("while a Run is changing a Doc", () => {
  it("says so until it speaks, and tells the page only when that changes", async () => {
    const { at, run, asRun } = await threadWithRun();
    const doc = await make(workspace.owner);
    runsChanged = 0;
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    await change(asRun, doc.ref, "one", "1");
    expect(await editing(workspace.owner, run.id)).toEqual([{ doc_ref: doc.ref, title: "Release plan" }]);
    expect(runsChanged).toBe(1);
    await change(asRun, doc.ref, "two", "2");
    expect(runsChanged).toBe(1);
    await say(asRun, at, "Done.");
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    expect(runsChanged).toBe(2);
    await say(asRun, at, "Bye.");
    expect(runsChanged).toBe(2);
  });

  it("does not while the Run is idle, nor of an earlier turn's changes once it works again", async () => {
    const { at, run, asRun } = await threadWithRun();
    const [old, doc] = [await make(workspace.owner, { title: "Old" }), await make(workspace.owner)];
    await change(asRun, old.ref, "one", "1");
    await endTurn(run.id);
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    await workAgain(run.id);
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
    runsChanged = 0;
    await change(asRun, doc.ref, "one", "1");
    await change(asRun, old.ref, "two", "2");
    expect((await editing(workspace.owner, run.id))?.map((each) => each.title)).toEqual(["Old", "Release plan"]);
    expect(runsChanged).toBe(2);
    await say(asRun, at, "Done.");
    await change(asRun, doc.ref, "two", "2");
    await endTurn(run.id);
    await workAgain(run.id);
    runsChanged = 0;
    // Nothing showed, so nothing changed.
    await say(asRun, at, "Said late.");
    expect(runsChanged).toBe(0);
  });

  it("is told of a Task's question and result too", async () => {
    const { ref, run, asRun } = await taskWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    runsChanged = 0;
    ok(await api.updateTask(asRun, ref, { status: "waiting", waiting_on: "answer", waiting_note: "Is this right?" }));
    expect(runsChanged).toBe(1);
    expect(await editing(workspace.owner, run.id)).toBeUndefined();
  });
});

/** A private channel of these, and nobody else. */
const privately = (...members: readonly string[]) => inTx((tx) => createConversation(tx, { kind: "private" }, members));

describe("who sees it", () => {
  let other: TestActor;
  beforeEach(async () => {
    other = await inTx((tx) => createActor(tx, "human"));
  });

  it("gives nothing of a Doc to who cannot see it: not under a reply, on the Task, or while it is changed", async () => {
    const home = await privately(workspace.ownerId, workspace.agentId);
    const { at, run, asRun } = await threadWithRun();
    const task = await taskWithRun();
    const secret = await make(workspace.owner, { title: "Raises", home: `#${home.name}` });
    const open = await make(workspace.owner);
    for (const [caller, target] of [[asRun, at], [task.asRun, task.ref]] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await change(caller, secret.ref, caller === asRun ? "one" : "two", "changed");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await say(caller, target, "Done.");
    }
    await change(asRun, secret.ref, "three", "3");

    const seen = [await page(other, at), ok(await api.task(other, task.ref)), ok(await api.runs(other)).runs.filter((each) => [run.id, task.run.id].includes(each.id))];
    expect(seen[2]).toHaveLength(2);
    for (const text of [secret.ref, "Raises", "doc_changes", "editing"]) expect(JSON.stringify(seen)).not.toContain(text);
    expect((await lines(workspace.owner, at))["Done."]).toMatchObject([{ doc_ref: secret.ref }]);
    expect(ok(await api.task(workspace.owner, task.ref)).task.doc_changes).toMatchObject([{ doc_ref: secret.ref }]);
    expect(await editing(workspace.owner, run.id)).toMatchObject([{ doc_ref: secret.ref }]);

    // Beside one they do see, there is that one alone.
    await change(asRun, open.ref, "one", "1");
    expect(await editing(other, run.id)).toEqual([{ doc_ref: open.ref, title: "Release plan" }]);
    await say(asRun, at, "Both.");
    expect((await lines(other, at))["Both."]).toMatchObject([{ doc_ref: open.ref }]);
    expect((await lines(workspace.owner, at))["Both."]).toHaveLength(2);
  });

  it("does not say on the Doc's side for which conversation it was changed", async () => {
    const home = await privately(workspace.ownerId, workspace.agentId);
    const task = await inTx((tx) => insertTask(tx, workspace.ownerId, { title: "Hush", status: "in_progress", assigneeId: workspace.agentId, homeId: home.id }));
    const run = await inTx((tx) => startRun(tx, workspace, { targetConversationId: task.workroomId, taskId: task.id }));
    const doc = await make(workspace.owner);
    await change(run.asRun, doc.ref, "one", "1");
    const before = ok(await api.runs(other)).runs.find((each) => each.id === run.id);
    expect(before).toMatchObject({ conversation: null });
    expect(before).not.toHaveProperty("editing");
    const said = await say(run.asRun, `T-${task.number}`, "Done.");

    const seen = JSON.stringify([
      ok(await api.doc(other, doc.ref)),
      ok(await api.docs(other)).docs.find((each) => each.ref === doc.ref),
      ok(await api.comments(other, doc.ref)),
      await page(other, doc.ref),
      ok(await api.links(other, doc.ref)),
    ]);
    for (const text of [`T-${task.number}"`, "Hush", task.id, task.workroomId, home.id, run.id, said.id, "doc_changes"]) expect(seen).not.toContain(text);
    expect((await lines(workspace.owner, `T-${task.number}`))["Done."]).toMatchObject([{ doc_ref: doc.ref }]);
  });

  it("keeps the versions when the Run is gone", async () => {
    const { asRun, run } = await threadWithRun();
    const doc = await make(workspace.owner);
    await change(asRun, doc.ref, "one", "1");
    await database.db.delete(runs).where(eq(runs.id, run.id));
    expect(ok(await api.doc(workspace.owner, doc.ref)).doc.version).toBe(2);
  });
});
