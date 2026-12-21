/**
 * A Task made from a Doc (T-897, D-169 A1): the Doc's Home and `outcome=D-n` by default, never a wider Home than a
 * private Doc's, and ` (T-n)` appended to the quoted line in the same transaction, or no Task at all.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { briefFromPassage, docPassageSource, type DocDto, type MessageDto, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createConversation, createPgliteDatabase, messagesOf, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
const said: MessageDto[] = [];
const changedDocs: string[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => void said.push(message),
      onDocChanged: (_actor, doc) => void (doc === undefined ? undefined : changedDocs.push(doc.ref)),
    }),
  );
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  said.length = 0;
  changedDocs.length = 0;
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type Caller = Parameters<ApiClient["createTask"]>[0];

const PLAN = ["# Plan", "", "## A1 Split from a Doc", "", "从 Doc 段落原地建 Task，自动带上标签。", "", "## Notes", "", "从 Doc 段落原地建 Task"].join("\n");

async function docIn(home: string | null, content = PLAN): Promise<DocDto> {
  const made = await api.createDoc(workspace.owner, { title: "Plan", content, home });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.doc;
}

const textOf = async (doc: DocDto): Promise<string> => (await api.doc(workspace.owner, doc.ref)).body.content;
const createdEvent = async (task: TaskDto) => (await messagesOf(database.db, task.workroom_conversation_id))[0]?.content;

/** Whom the brief of the Task calls. */
const mentions = (task: TaskDto) => said.find((message) => message.conversation_id === task.workroom_conversation_id)?.mentions;

async function make(caller: Caller, body: Record<string, unknown>) {
  return api.createTask(caller, { title: "Split it", ...body });
}

describe("a Task made from a Doc", () => {
  it("returns the first Task on a retry without appending its number or announcing a change again", async () => {
    const doc = await docIn(null, "Ship the build");
    const body = { from_doc: { doc: doc.ref, quote: "Ship the build" }, idempotency_key: "from-passage" };
    const first = await make(workspace.owner, body);
    expect(first.status).toBe(201);
    changedDocs.length = 0;
    said.length = 0;
    const second = await make(workspace.owner, body);
    expect(second.body).toMatchObject({ replayed: true, task: { ref: first.body.task.ref } });
    expect(await textOf(doc)).toBe(`Ship the build (${first.body.task.ref})`);
    expect([changedDocs, said]).toEqual([[], []]);
  });

  it("has the Doc's Home and outcome, and says it was made from it", async () => {
    const doc = await docIn(`#${workspace.channelName}`);

    const made = await make(workspace.owner, { from_doc: { doc: doc.ref } });

    expect(made.status).toBe(201);
    expect(made.body.task.home).toMatchObject({ id: workspace.channelId });
    expect(made.body.task.labels).toEqual({ outcome: doc.ref });
    expect(made.body.appended_to).toBeUndefined();
    expect(await createdEvent(made.body.task)).toBe(`Created this Task: Split it\nMade from ${doc.ref}, so outcome=${doc.ref}.`);
    expect(await textOf(doc)).toBe(PLAN);
  });

  it("takes the outcome its maker names, or none, and a 21st label not at all", async () => {
    const doc = await docIn(null);

    expect((await make(workspace.owner, { from_doc: { doc: doc.ref }, labels: { outcome: "D-1" } })).body.task.labels).toEqual({ outcome: "D-1" });
    const without = await make(workspace.owner, { from_doc: { doc: doc.ref }, labels: { outcome: null, phase: "two" } });
    expect(without.body.task.labels).toEqual({ phase: "two" });
    expect(await createdEvent(without.body.task)).toBe(`Created this Task: Split it\nMade from ${doc.ref}.`);
    const labels = Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`l${at}`, "x"]));
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref }, labels })).body.task.labels).toEqual(labels);
  });

  it("names the Doc over the outcome of the Task whose session makes it", async () => {
    const doc = await docIn(`#${workspace.channelName}`);
    const source = await make(workspace.owner, { title: "Earlier", labels: { outcome: "D-1" }, home: `#${workspace.channelName}`, assignee: workspace.agent.handle });
    const run = await inTx((tx) => startRun(tx, workspace, { taskId: source.body.task.id, targetConversationId: source.body.task.workroom_conversation_id }));

    const made = await make(run.asRun, { from_doc: { doc: doc.ref } });

    expect(made.body.task.labels).toEqual({ outcome: doc.ref });
    expect(await createdEvent(made.body.task)).not.toContain(source.body.task.ref);
  });

  it("is refused with a message as well, or with a Doc its maker cannot see", async () => {
    const doc = await docIn(null);
    const message = await api.send(workspace.owner, `#${workspace.channelName}`, { content: "split this", force: true });
    const both = await make(workspace.owner, { from_doc: { doc: doc.ref }, from_message: { target: `#${workspace.channelName}`, seq: message.body.message.conv_seq } });
    expect(both.status).toBe(400);

    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const hidden = await docIn(`#${room.name}`);
    expect((await make(workspace.agent, { from_doc: { doc: hidden.ref } })).error?.code).toBe("DOC_NOT_FOUND");
  });
});

describe("the Home of a Task from a Doc", () => {
  it("of a private channel or a direct conversation: that one only", async () => {
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    const doc = await docIn(`#${room.name}`);

    expect((await make(workspace.owner, { from_doc: { doc: doc.ref } })).body.task.home).toMatchObject({ id: room.id });
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref }, home: `#${room.name}` })).status).toBe(201);
    for (const home of [`#${workspace.channelName}`, null, `@${workspace.agent.handle}`]) {
      const wider = await make(workspace.owner, { from_doc: { doc: doc.ref }, home, title: `To ${String(home)}` });
      expect([wider.status, wider.error?.message]).toEqual([400, expect.stringContaining(`${doc.ref} is not seen by everyone`)]);
    }

    const direct = await docIn(`@${workspace.agent.handle}`);
    expect((await make(workspace.owner, { from_doc: { doc: direct.ref } })).body.task.home?.target).toBe(`@${workspace.agent.handle}`);
    expect((await make(workspace.owner, { from_doc: { doc: direct.ref }, home: null })).status).toBe(400);
    expect((await make(workspace.owner, { from_doc: { doc: direct.ref }, home: `#${workspace.channelName}` })).status).toBe(400);
  });

  it("of a Doc everyone sees: any Home asked for, everyone included", async () => {
    const doc = await docIn(`#${workspace.channelName}`);
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));

    expect((await make(workspace.owner, { from_doc: { doc: doc.ref }, home: null })).body.task.home).toBeNull();
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref }, home: `#${room.name}` })).body.task.home).toMatchObject({ id: room.id });
  });
});

describe("appending the Task's number to the quoted line", () => {
  const quote = "从 Doc 段落原地建 Task，自动带";

  it("writes the Doc's next version with it, told as a Doc edit is", async () => {
    const doc = await docIn(`#${workspace.channelName}`);
    const brief = briefFromPassage(docPassageSource(doc.ref, PLAN, quote), "Ship it.");
    changedDocs.length = 0;

    const made = await make(workspace.owner, { from_doc: { doc: doc.ref, quote }, brief });

    const ref = made.body.task.ref;
    expect(made.body.appended_to).toEqual({ doc: doc.ref, version: 2 });
    expect(await textOf(doc)).toBe(PLAN.replace("自动带上标签。", `自动带上标签。 (${ref})`));
    expect(await createdEvent(made.body.task)).toBe(
      `Created this Task: Split it\nMade from ${doc.ref}, so outcome=${doc.ref}; its number was appended to the quoted line in version 2.`,
    );
    expect(said.map((message) => message.content)).toContain(`Changed ${doc.ref} to version 2: Linked ${ref}`);
    expect(changedDocs).toEqual([doc.ref]);
  });

  it("makes no Task, and changes nothing, for a quote it cannot place or a Doc that is not working", async () => {
    const doc = await docIn(null);
    const tasksBefore = (await api.call<{ tasks: unknown[] }>(workspace.owner.token, "GET", "/api/tasks")).body.tasks.length;

    const twice = await make(workspace.owner, { from_doc: { doc: doc.ref, quote: "从 Doc 段落原地建 Task" } });
    expect([twice.status, twice.error?.message]).toEqual([400, expect.stringContaining("occurs more than once")]);
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref, quote: "Not in it" } })).status).toBe(400);

    expect((await api.updateDoc(workspace.owner, doc.ref, { status: "settled" })).status).toBe(200);
    const settled = await make(workspace.owner, { from_doc: { doc: doc.ref, quote } });
    expect([settled.status, settled.error?.message]).toEqual([400, expect.stringContaining(`${doc.ref} is settled`)]);
    expect((await api.updateDoc(workspace.owner, doc.ref, { archived: true })).status).toBe(200);
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref, quote } })).error?.message).toContain(`${doc.ref} is archived`);
    // Without the quote a Task is made, and the Doc stays as it is.
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref } })).status).toBe(201);

    expect((await api.call<{ tasks: unknown[] }>(workspace.owner.token, "GET", "/api/tasks")).body.tasks.length).toBe(tasksBefore + 1);
    expect((await api.doc(workspace.owner, doc.ref)).body.doc).toMatchObject({ version: 1, status: "archived" });
  });

  it("makes no Task for a line in a code block: indented, or fenced inside a list or a quote", async () => {
    const content = ["Build it:", "", "    npm run build", "", "- Then:", "", "  ```sh", "  npm run ship", "  ```", "", "> ```", "> npm run tell", "> ```", ""].join("\n");
    const doc = await docIn(null, content);

    for (const line of ["npm run build", "npm run ship", "npm run tell"]) {
      const refused = await make(workspace.owner, { from_doc: { doc: doc.ref, quote: line }, title: line });
      expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining("is in a code block")]);
    }
    expect(await textOf(doc)).toBe(content);
    expect((await make(workspace.owner, { from_doc: { doc: doc.ref, quote: "Build it:" } })).body.appended_to?.version).toBe(2);
  });

  it("makes no Task when unread comments on that line hold the edit back", async () => {
    const doc = await docIn(`#${workspace.channelName}`);
    expect((await api.comment(workspace.owner, doc.ref, { quote: "自动带上标签", body: "Which labels?" })).status).toBe(201);
    const room = (await api.call<{ tasks: unknown[] }>(workspace.agent.token, "GET", "/api/tasks")).body.tasks.length;

    const held = await make(workspace.agent, { from_doc: { doc: doc.ref, quote } });

    expect(held.error?.code).toBe("UNREAD_COMMENTS");
    expect((await api.call<{ tasks: unknown[] }>(workspace.agent.token, "GET", "/api/tasks")).body.tasks.length).toBe(room);
    expect(await textOf(doc)).toBe(PLAN);
  });

  it("calls nobody named in the quoted heading, and whoever the brief names", async () => {
    const content = PLAN.replace("## A1 Split from a Doc", `## Call @${workspace.agent.handle}`);
    const doc = await docIn(`#${workspace.channelName}`, content);
    const source = docPassageSource(doc.ref, content, quote);
    expect(source).toContain(`@${workspace.agent.handle}`);

    const quiet = await make(workspace.owner, { from_doc: { doc: doc.ref }, brief: briefFromPassage(source, "Ship it.") });
    const loud = await make(workspace.owner, { from_doc: { doc: doc.ref }, brief: briefFromPassage(source, `Ship it, @${workspace.agent.handle}.`) });

    expect(mentions(quiet.body.task)).toEqual([]);
    expect(mentions(loud.body.task)).toEqual([workspace.agentId]);
  });
});
