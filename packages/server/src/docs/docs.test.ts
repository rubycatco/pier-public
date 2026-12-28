import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";

import type { DocContentResponse, DocDto, MessageDto } from "@pier/shared/protocol";
import { MAX_DOC_LINES } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, messagesOf, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findNeeds } from "../runs/wake.ts";
import { blameBlocks, splitBlocks } from "./blocks.ts";
import { listDocs } from "./docView.ts";
import { relativeCost } from "./relativeCost.ts";

let database: Database;
let api: ApiClient;
/** Messages the server announced as sent. */
const announced: MessageDto[] = [];
/** How often the server announced that some Doc changed. */
let docChanges = 0;
/** The Docs it named in doing so, as browsers are told of them (T-700). */
const namedDocs: { readonly ref: string; readonly conversationId: string }[] = [];
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => announced.push(message),
      onDocChanged: (_actorId, doc) => {
        docChanges += 1;
        if (doc !== undefined) namedDocs.push(doc);
      },
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = (): Promise<Workspace> => inTx(seedWorkspace);
type Caller = Parameters<ApiClient["createDoc"]>[0];

async function make(caller: Caller, body: Record<string, unknown> = {}): Promise<DocDto> {
  const created = await api.createDoc(caller, { title: "Release plan", content: "", ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.doc;
}

async function read(caller: Caller, ref: string): Promise<DocContentResponse> {
  const got = await api.doc(caller, ref);
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  return got.body;
}

/** Each block's own text, without the blank lines after it, with who last changed it. */
const blame = ({ content, blocks }: DocContentResponse) =>
  blocks.map((block) => [content.slice(block.start, block.end).trimEnd(), block.author, block.version]);

const texts = (content: string) => splitBlocks(content).map((block) => content.slice(block.start, block.end));

describe("a Doc's blocks", () => {
  it("cover the content without gaps, and keep a fenced block whole across its blank lines", () => {
    const content = "\n# Title\n\nFirst 😀 paragraph.\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nLast line";

    expect(texts(content)).toEqual([
      "\n# Title\n\n",
      "First 😀 paragraph.\n\n",
      "```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\n",
      "Last line",
    ]);
    expect(splitBlocks("")).toEqual([]);
  });

  it("are an item each in a list, nested lists inside their item, and a row each in a table", () => {
    const content = "- one\n- two\n  - two.a\n  - two.b\n- three\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n";

    expect(texts(content)).toEqual([
      "- one\n",
      "- two\n  - two.a\n  - two.b\n",
      "- three\n\n",
      "| a | b |\n|---|---|\n",
      "| 1 | 2 |\n",
      "| 3 | 4 |\n",
    ]);
  });
});

describe("who last changed each block", () => {
  it("pairs identical blocks in order, and takes no longer for a Doc that is one item repeated", async () => {
    const blocks = splitBlocks("- x\n".repeat(50_000));
    const previous = blameBlocks(blocks.slice(1), [], { authorId: "a", version: 1 });

    const blamed = blameBlocks(blocks, previous, { authorId: "b", version: 2 });
    expect([blamed[0]?.author_id, blamed.at(-2)?.author_id, blamed.at(-1)?.author_id]).toEqual(["a", "a", "b"]);

    // Against a Doc of as many blocks that all differ: about 0.3 times as long when linear, and several hundred
    // times as long when every repeated block copies or shifts the queue of the ones before it.
    const distinct = splitBlocks(Array.from({ length: 50_000 }, (_, index) => `- x${index}\n`).join(""));
    const previousDistinct = blameBlocks(distinct.slice(1), [], { authorId: "a", version: 1 });
    const cost = await relativeCost(
      () => blameBlocks(blocks, previous, { authorId: "b", version: 2 }),
      () => blameBlocks(distinct, previousDistinct, { authorId: "b", version: 2 }),
    );
    expect(cost).toBeLessThan(20);
  }, 120_000);

  it("puts a change to a table's delimiter row on whoever made it", () => {
    const before = splitBlocks("| a | b |\n|---|---|\n| 1 | 2 |\n");
    const after = splitBlocks("| a | b |\n|:--|--:|\n| 1 | 2 |\n");
    const blamed = blameBlocks(after, blameBlocks(before, [], { authorId: "a", version: 1 }), { authorId: "b", version: 2 });
    expect(blamed.map((entry) => entry.author_id)).toEqual(["b", "a"]);
  });
});

describe("a new Doc", () => {
  it("gets the next number and version 1, all of it by its creator, and a conversation addressed as D-n", async () => {
    const { owner, agent } = await seed();
    announced.length = 0;

    const first = await make(owner, { content: "Intro.\n\n- a\n- b\n" });
    const second = await make(agent, { title: "  Notes  " });

    expect(first).toMatchObject({ ref: expect.stringMatching(/^D-\d+$/), status: "working", version: 1, settled_version: null, home: null });
    expect(Number(second.ref.slice(2))).toBe(Number(first.ref.slice(2)) + 1);
    expect([second.title, second.created_by]).toEqual(["Notes", agent.handle]);
    expect(blame(await read(agent, first.ref))).toEqual([
      ["Intro.", owner.handle, 1],
      ["- a", owner.handle, 1],
      ["- b", owner.handle, 1],
    ]);
    expect((await read(owner, second.ref)).blocks).toEqual([]);
    expect((await read(owner, first.ref.toLowerCase())).doc.ref).toBe(first.ref);

    // Its conversation is read and written like any other, by the Doc's number.
    const conversation = await api.read(owner, first.ref);
    expect(conversation.body.conversation.target).toBe(first.ref);
    expect(conversation.body.messages.map((message) => [message.kind, message.content])).toEqual([
      ["event", `Created ${first.ref}: Release plan`],
    ]);
    expect(announced.map((message) => message.conversation_id)).toEqual([first.conversation_id, second.conversation_id]);
    expect((await api.send(agent, first.ref, `@${owner.handle} should b go first?`)).status).toBe(201);
  });

  it("shares the audience of its Home: whoever cannot see that cannot see the Doc or its conversation", async () => {
    const { owner } = await seed();
    const outsider = await inTx((tx) => createActor(tx, "human"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));

    const doc = await make(owner, { home: `#${secret.name}`, content: "secret" });
    const open = await make(owner);

    expect(doc.home).toMatchObject({ id: secret.id, target: `#${secret.name}` });
    for (const name of [doc.ref, doc.id]) expect((await api.doc(outsider, name)).error?.code).toBe("DOC_NOT_FOUND");
    expect((await api.editDoc(outsider, doc.ref, { edits: [{ old_text: "secret", new_text: "mine" }] })).error?.code).toBe(
      "DOC_NOT_FOUND",
    );
    expect((await api.read(outsider, doc.ref)).error?.code).toBe("CONVERSATION_NOT_FOUND");
    const listed = (await api.docs(outsider)).body.docs.map((listedDoc) => listedDoc.ref);
    expect([listed.includes(doc.ref), listed.includes(open.ref)]).toEqual([false, true]);
  });

  it("has a channel or a direct conversation for a Home, not a Task or another Doc", async () => {
    const { owner } = await seed();
    const other = await make(owner);
    const task = (await api.createTask(owner, { title: "x" })).body.task;

    for (const home of [other.ref, other.conversation_id, task.ref]) {
      expect((await api.createDoc(owner, { title: "x", content: "", home })).error?.code).toBe("INVALID_REQUEST");
    }
    // Nor can a Task live in a Doc's conversation.
    expect((await api.createTask(owner, { title: "x", home: other.ref })).error?.code).toBe("INVALID_REQUEST");
  });
});

describe("Quote-Replace", () => {
  const content = "# Plan\n\nShip on Monday.\n\n- tests\n- docs\n- docs\n";

  it("applies edits in order and refuses only the ones that do not quote the text exactly once", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { content });

    const edited = await api.editDoc(agent, doc.ref, {
      edits: [
        { old_text: "Monday", new_text: "Tuesday" },
        { old_text: "Tuesday.", new_text: "Tuesday, after review." },
        { old_text: "- docs", new_text: "- notes" },
        { old_text: "Friday", new_text: "Saturday" },
        { old_text: "# Plan", new_text: "# Plan" },
      ],
      summary: "Move the date",
    });

    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect([edited.body.applied, edited.body.refused, edited.body.doc.version]).toEqual([
      2,
      [
        { index: 2, reason: "ambiguous", occurrences: 2 },
        { index: 3, reason: "not_found", occurrences: 0 },
        { index: 4, reason: "unchanged", occurrences: 1 },
      ],
      2,
    ]);
    // Only the block that changed is the editor's.
    expect(blame(await read(owner, doc.ref))).toEqual([
      ["# Plan", owner.handle, 1],
      ["Ship on Tuesday, after review.", agent.handle, 2],
      ["- tests", owner.handle, 1],
      ["- docs", owner.handle, 1],
      ["- docs", owner.handle, 1],
    ]);
    const events = (await messagesOf(database.db, doc.conversation_id)).map((message) => message.content);
    expect(events.at(-1)).toBe(`Changed ${doc.ref} to version 2: Move the date`);
  });

  it("writes nothing when no edit applies, and answers with the Doc as it is to quote from", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { content });

    const refused = await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Ship on monday", new_text: "x" }] });

    expect([refused.status, refused.error?.code, refused.body.version, refused.body.content]).toEqual([409, "DOC_EDIT_REFUSED", 1, content]);
    expect((await read(owner, doc.ref)).doc.version).toBe(1);
    expect(await messagesOf(database.db, doc.conversation_id)).toHaveLength(1);
    for (const body of [{ edits: [] }, { edits: [{ old_text: "", new_text: "x" }] }, { edits: [{ old_text: "a" }] }]) {
      expect((await api.editDoc(owner, doc.ref, body)).error?.code).toBe("INVALID_REQUEST");
    }
  });

  it("refuses a Doc of more lines than the merge can take quickly, however the text gets there", async () => {
    const { owner } = await seed();
    // The last line of each is the empty one after its final line break.
    const full = "- x\n".repeat(MAX_DOC_LINES - 1);
    const doc = await make(owner, { content: full });

    expect((await api.createDoc(owner, { title: "Long", content: `${full}- y\n` })).error?.code).toBe("INVALID_REQUEST");
    const whole = await api.submitDoc(owner, doc.ref, { base_version: 1, content: `${full}- y\n` });
    expect(whole.error?.code).toBe("INVALID_REQUEST");
    const longer = await api.editDoc(owner, doc.ref, { edits: [{ old_text: full, new_text: `${full}- y\n` }] });
    expect([longer.status, longer.error?.message]).toEqual([400, `${doc.ref} would have more than ${MAX_DOC_LINES} lines.`]);
    expect((await read(owner, doc.ref)).doc.version).toBe(1);
  });

  it("puts a change in the inbox of whoever follows the Doc, and wakes no agent", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { content });
    await api.editDoc(agent, doc.ref, { edits: [{ old_text: "tests", new_text: "unit tests" }] });

    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "Monday", new_text: "Friday" }] });

    // The agent follows the Doc since it changed it; its creator follows it from the start.
    const unread = async (caller: Caller) =>
      (await api.inbox(caller, "?all=true")).body.entries.find((entry) => entry.conversation.target === doc.ref)?.unread;
    expect([await unread(owner), await unread(agent)]).toEqual([1, 1]);
    const needs = await findNeeds(database.db, 10);
    expect(needs.filter((need) => need.conversationId === doc.conversation_id)).toEqual([]);
  });
});

describe("submitting a whole Doc", () => {
  const content = "# Plan\n\nShip on Monday.\n\nTests first.\n";

  it("merges in what others changed since its base, and only the blocks it changed become the writer's", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content });
    await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Monday", new_text: "Friday" }] });

    const submitted = await api.submitDoc(owner, doc.ref, { base_version: 1, content: content.replace("Tests first.", "Tests last."), summary: "Reorder" });

    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect([submitted.body.changed, submitted.body.merged, submitted.body.doc.version]).toEqual([true, true, 3]);
    expect(blame(await read(owner, doc.ref))).toEqual([
      ["# Plan", agent.handle, 1],
      ["Ship on Friday.", agent.handle, 2],
      ["Tests last.", owner.handle, 3],
    ]);
    const events = (await messagesOf(database.db, doc.conversation_id)).map((message) => message.content);
    expect(events.at(-1)).toBe(`Changed ${doc.ref} to version 3 (written over version 1, merged with the changes since): Reorder`);
    // The same text again changes nothing and writes no version.
    const again = await api.submitDoc(owner, doc.ref, { base_version: 3, content: content.replace("Monday", "Friday").replace("first", "last") });
    expect([again.body.changed, again.body.doc.version]).toEqual([false, 3]);
    expect((await api.submitDoc(owner, doc.ref, { base_version: 4, content })).error?.code).toBe("INVALID_REQUEST");
  });

  it("writes nothing where both changed the same block differently, and says what each side has", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { content });
    await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Monday", new_text: "Friday" }] });

    const refused = await api.submitDoc(owner, doc.ref, { base_version: 1, content: content.replace("Monday", "Tuesday") });

    expect([refused.status, refused.error?.code, refused.body.version, refused.body.conflicts]).toEqual([
      409,
      "DOC_CONFLICT",
      2,
      [{ base: "Ship on Monday.", theirs: "Ship on Friday.", their_authors: [agent.handle], yours: "Ship on Tuesday.", base_block: 1 }],
    ]);
    expect((await read(owner, doc.ref)).doc.version).toBe(2);

    // Sent again with a choice for the conflict, the same text goes through.
    const resolved = await api.submitDoc(owner, doc.ref, {
      base_version: 1,
      content: content.replace("Monday", "Tuesday"),
      resolutions: [{ theirs: "Ship on Friday.", yours: "Ship on Tuesday.", base_block: 1, take: "yours" }],
    });
    expect([resolved.status, (await read(owner, doc.ref)).content]).toEqual([200, content.replace("Monday", "Tuesday")]);
  });

  it("from an agent, is refused where it changes what others wrote, however often it is sent, unless it keeps theirs", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { content });
    const rewrite = { base_version: 1, content: "# Plan\n\nShip on Tuesday.\n\nTests first.\n\nA note of mine.\n" };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await api.submitDoc(agent, doc.ref, rewrite);
      expect([refused.error?.code, refused.body.overwrites]).toEqual([
        "OVERWRITES_OTHERS",
        [{ text: "Ship on Monday.", authors: [owner.handle], yours: "Ship on Tuesday." }],
      ]);
    }
    const kept = await api.submitDoc(agent, doc.ref, { ...rewrite, keep_others: true });
    expect([kept.status, kept.body.kept.length]).toEqual([200, 1]);
    expect((await read(owner, doc.ref)).content).toBe(`${content}\nA note of mine.\n`);
    // A person writes over anyone: they see the Doc as they change it.
    expect((await api.submitDoc(owner, doc.ref, { base_version: 2, content: "# Plan\n" })).body.doc.version).toBe(3);
  });
});

describe("a settled Doc", () => {
  it("refuses the next change once, and takes it when it is sent again with reopen, working again", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { content: "Ship on Monday.\n" });

    const settled = await api.updateDoc(owner, doc.ref, { status: "settled" });
    expect(settled.body.doc).toMatchObject({ status: "settled", settled_version: 1 });
    expect((await api.updateDoc(owner, doc.ref, { status: "settled" })).body.doc.updated_at).toBe(settled.body.doc.updated_at);

    const edit = { edits: [{ old_text: "Monday", new_text: "Friday" }] };
    const refused = await api.editDoc(agent, doc.ref, edit);
    expect([refused.error?.code, refused.body.settled_version]).toEqual(["DOC_SETTLED", 1]);
    expect((await api.submitDoc(owner, doc.ref, { base_version: 1, content: "Ship on Friday.\n" })).error?.code).toBe("DOC_SETTLED");
    // A refused quote is refused for that before the settling is mentioned.
    expect((await api.editDoc(agent, doc.ref, { edits: [{ old_text: "nowhere", new_text: "x" }] })).error?.code).toBe("DOC_EDIT_REFUSED");

    const reopened = await api.editDoc(agent, doc.ref, { ...edit, reopen: true });
    expect(reopened.body.doc).toMatchObject({ status: "working", version: 2, settled_version: 1 });
    const events = (await messagesOf(database.db, doc.conversation_id)).map((message) => message.content);
    expect(events.slice(-2)).toEqual([`Settled ${doc.ref} at version 1`, `Changed ${doc.ref} to version 2; it is working again`]);
  });
});

describe("comments", () => {
  const content = "# Plan\n\nShip on Monday.\n\n## Risks\n\nTests are slow.\n";

  it("ends both browser inbox previews at the comment while keeping the original for API readers", async () => {
    const { owner, agent } = await inTx((tx) => seedWorkspace(tx, { owner: "ada" }));
    const web = await api.webLogin(owner);
    const doc = await make(owner, { content });
    const body = "@ada check";
    await api.comment(agent, doc.ref, { body });
    const browser = (await api.inbox(web, "?kind=doc")).body.entries[0]!;
    expect(browser.last_message?.text.endsWith(body)).toBe(true);
    expect(browser.needs_me_message?.text).toBe(browser.last_message?.text);
    const original = (await api.inbox(owner, "?kind=doc")).body.entries[0]!;
    expect(original.last_message?.text).toContain("pier doc show");
    expect(original.needs_me_message?.text).toBe(original.last_message?.text);
  });

  it("says which unread comments are for the reader, the first with its words, beside a mention in the Discussion (T-2172)", async () => {
    const { owner, agent } = await seed();
    const web = await api.webLogin(owner);
    const doc = await make(owner, { content });
    const inbox = async (as: Parameters<ApiClient["inbox"]>[0] = web) => (await api.inbox(as, "?kind=doc")).body.entries.find((entry) => entry.conversation.id === doc.conversation_id);
    const comments = async (as = owner) => (await api.comments(as, doc.ref, "?peek=true")).body;
    const forMe = async (as = owner) => (await comments(as)).for_me;
    const ask = async (body: string) => (await api.comment(owner, doc.ref, { body })).body.comment.number;
    const [one, two] = [await ask("Is one copy enough?"), await ask("And on phones?")];
    // On the owner's words, but for nobody by name: news to them, and no comment for them.
    await api.comment(agent, doc.ref, { body: "This could be shorter." });
    expect((await inbox())?.doc).toMatchObject({ needs_me: false });
    expect((await inbox())?.doc?.for_me).toBeUndefined();
    expect(await forMe()).toEqual([]);

    // Published together: the first of them that is for the owner stands for both.
    await api.comment(agent, doc.ref, { body: "Not for anyone.", draft: true });
    const first = (await api.comment(agent, doc.ref, { reply_to: one, body: "One copy\n\nis **enough**.", draft: true })).body.comment.number;
    await api.publishReview(agent, doc.ref);
    const upToFirst = (await comments()).comment_seq;
    await api.read(agent, doc.ref);
    await api.send(agent, doc.ref, `@${owner.handle} may I write that in?`);
    const second = (await api.comment(agent, doc.ref, { reply_to: two, body: "The same there." })).body.comment.number;

    expect((await inbox())?.doc?.for_me).toEqual({ number: first, author: agent.handle, text: "One copy is enough.", count: 2 });
    expect(await forMe()).toEqual([first, second]);
    // For the page of a person: the CLI's inbox stays as it was, and an agent is told of no number.
    expect((await inbox(owner))?.doc?.for_me).toBeUndefined();
    expect(await forMe(agent)).toBeUndefined();

    // Seen up to the first: the second is left. Seen all: the mention in the Discussion is.
    await api.markDocRead(owner, doc.ref, { version: 1, status: "working", comment_seq: upToFirst });
    expect((await inbox())?.doc?.for_me).toEqual({ number: second, author: agent.handle, text: "The same there.", count: 1 });
    expect(await forMe()).toEqual([second]);
    await api.comments(owner, doc.ref);
    const left = await inbox();
    expect([left?.needs_me, left?.needs_me_message?.text, left?.doc?.needs_me, left?.doc?.for_me]).toEqual([true, `@${owner.handle} may I write that in?`, false, undefined]);
  });

  it("separates a published review from chat even when someone pastes the entire review", async () => {
    const { owner, agent } = await seed();
    const web = await api.webLogin(owner);
    const doc = await make(owner, { content });
    const inbox = async () => (await api.inbox(web, "?kind=doc")).body.entries.find((entry) => entry.conversation.id === doc.conversation_id);
    const page = async () => (await api.read(web, doc.ref, "?peek=true")).body.messages;
    const footer = `pier doc show ${doc.ref} shows them with the text. Answer with pier doc comment ${doc.ref} --reply <number> "...".`;
    const words = [`@${owner.handle} check [99999]`, `> ${footer}`, "```", footer, "```", "", footer].join("\n");
    await api.comment(agent, doc.ref, { body: "First draft", draft: true });
    await api.comment(agent, doc.ref, { body: words, draft: true });
    const published = (await api.publishReview(agent, doc.ref)).body.comments;
    await api.comment(agent, doc.ref, { body: "Never published", draft: true });

    expect((await read(owner, doc.ref)).has_discussion).toBe(false);
    const original = (await api.read(agent, doc.ref, "?peek=true")).body.messages.at(-1)!;
    expect(original.doc_review).toBeUndefined();
    expect(original.content.endsWith(words + "\n\n" + footer)).toBe(true);
    const review = (await page()).at(-1)!;
    expect(review.content).toBe(original.content);
    expect(review.mentions).toEqual([owner.id]);
    expect(review.doc_review).toEqual({
      ref: doc.ref, end: original.content.length - footer.length - 2, comments: published.map((comment) => comment.number),
    });
    expect(review.content.slice(0, review.doc_review?.end).endsWith(words)).toBe(true);
    expect((await inbox())?.doc?.discussion).toBeUndefined();
    expect((await inbox())?.doc?.needs_me).toBe(true);

    const colleague = await inTx((tx) => createActor(tx, "human"));
    expect((await api.send(colleague, doc.ref, original.content)).status).toBe(201);
    await api.comment(agent, doc.ref, { body: "Later." });
    expect((await read(owner, doc.ref)).has_discussion).toBe(true);
    const copied = (await page()).at(-2)!;
    expect(copied.content).toBe(original.content);
    expect(copied.doc_review).toBeUndefined();
    expect((await inbox())?.doc?.discussion).toEqual({ unread: 1, unread_capped: false, mentioned: true });
    expect((await inbox())?.last_message?.text).not.toContain("pier doc show");
    await api.comments(owner, doc.ref);
    expect(await inbox()).toMatchObject({ unread: 1, doc: { needs_me: false, discussion: { unread: 1 } } });
    await api.read(owner, doc.ref);
    expect(await inbox()).toBeUndefined();
    expect((await read(owner, doc.ref)).has_discussion).toBe(true);
  });

  it("quote the text once, answer in threads, follow the quote as the Doc changes, and say when it went away", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content });

    const first = (await api.comment(owner, doc.ref, { quote: "slow", body: "How slow?" })).body.comment;
    const whole = (await api.comment(owner, doc.ref, { body: "Looks fine overall." })).body.comment;
    const answer = (await api.comment(agent, doc.ref, { reply_to: first.number, body: "Ten minutes." })).body.comment;
    expect([first.anchor, whole.anchor, answer.reply_to]).toEqual([
      { quote: "slow", heading: "Risks", start: content.indexOf("slow"), end: content.indexOf("slow") + 4, changed_in_version: null },
      null,
      first.number,
    ]);

    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "# Plan\n\n", new_text: "# Plan\n\nIntro.\n\n" }] });
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "Tests are slow.", new_text: "Tests are fast now." }] });
    const listed = (await api.comments(agent, doc.ref)).body.comments;
    expect(listed.map((comment) => [comment.number, comment.reply_to])).toEqual([
      [first.number, null],
      [answer.number, first.number],
      [whole.number, null],
    ]);
    expect(listed[0]?.anchor).toMatchObject({ start: null, changed_in_version: 3 });
    expect((await read(owner, doc.ref)).doc.open_comments).toBe(2);

    // Resolving is a thread's; answering it opens it again.
    expect((await api.resolveComment(agent, doc.ref, answer.number)).body.comment).toMatchObject({ number: first.number, resolved: { by: agent.handle } });
    expect((await read(owner, doc.ref)).doc.open_comments).toBe(1);
    await api.comment(owner, doc.ref, { reply_to: first.number, body: "Good." });
    expect((await api.comments(owner, doc.ref)).body.comments[0]?.resolved).toBeNull();

    for (const [body, code] of [
      [{ quote: "o", body: "x" }, "INVALID_REQUEST"],
      [{ quote: "nowhere", body: "x" }, "INVALID_REQUEST"],
      [{ quote: "fast", reply_to: first.number, body: "x" }, "INVALID_REQUEST"],
      [{ reply_to: 999_999, body: "x" }, "DOC_COMMENT_NOT_FOUND"],
    ] as const) {
      expect((await api.comment(owner, doc.ref, body)).error?.code).toBe(code);
    }
  });

  it("kept as drafts are their author's alone, and a review publishes them in one message that wakes the writer once", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content });
    // Someone else wrote the heading, which nobody comments on: the review is not theirs to hear of.
    const bystander = await inTx((tx) => createActor(tx, "human"));
    await api.editDoc(bystander, doc.ref, { edits: [{ old_text: "# Plan", new_text: "# The plan" }] });
    await api.comment(owner, doc.ref, { quote: "Monday", body: "Too soon.", draft: true });
    await api.comment(owner, doc.ref, { quote: "slow", body: "Fix first?", draft: true });
    expect((await api.comments(agent, doc.ref)).body.comments).toEqual([]);
    expect((await api.comments(owner, doc.ref)).body.comments.map((comment) => comment.state)).toEqual(["draft", "draft"]);
    announced.length = 0;

    const review = await api.publishReview(owner, doc.ref);

    expect(review.body.comments.map((comment) => comment.state)).toEqual(["published", "published"]);
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({ kind: "chat", mentions: [agent.id] });
    expect(announced[0]?.content).toContain(`2 comments on ${doc.ref} (version 2) for @${agent.handle}:`);
    expect((await findNeeds(database.db, 10)).filter((need) => need.conversationId === doc.conversation_id)).toEqual([
      expect.objectContaining({ agentId: agent.id }),
    ]);
    expect((await api.publishReview(owner, doc.ref)).error?.code).toBe("INVALID_REQUEST");
  });

  it("name one agent to answer a person's question about a passage in the text, comment by comment (T-1726)", async () => {
    const { owner, agent } = await seed();
    const [other, person] = await inTx(async (tx) => [await createActor(tx, "agent"), await createActor(tx, "human")] as const);
    const doc = await make(agent, { content: "Ship on Monday.\n\nTell support first.\n\nThen rest." });
    await api.editDoc(other, doc.ref, { edits: [{ old_text: "Tell support first.", new_text: "Tell support on Friday." }] });
    const ask = async (body: string, quote?: string) =>
      (await api.comment(owner, doc.ref, { body, draft: true, ...(quote === undefined ? {} : { quote }) })).body.comment.number;
    const asked = [
      [await ask("Why Monday?", "Ship on Monday."), agent.handle],
      // Named, the one who wrote it hears of it too, and leaves it to the other.
      [await ask(`@${agent.handle} is that enough?`, "Tell support on Friday."), agent.handle],
      [await ask(`Like \`@${agent.handle}\` said?`, "Tell support on Friday."), other.handle],
      // Several, a person, a name that is nobody's, or no passage: no one is named.
      [await ask("@wronghandle can you check?", "Ship on Monday."), undefined],
      [await ask(`@${agent.handle} @${other.handle} agreed?`, "Ship on Monday."), undefined],
      [await ask("And the order?", "Ship on Monday.\n\nTell support on Friday."), undefined],
      [await ask(`@${person.handle} what do you say?`, "Then rest."), undefined],
      [await ask("All good?"), undefined],
    ] as const;
    announced.length = 0;
    await api.publishReview(owner, doc.ref);

    const review = announced[0]!;
    expect(review.mentions.toSorted()).toEqual([agent.id, other.id, person.id].toSorted());
    const said = new Map(Array.from(review.content.matchAll(/^\[(\d+)\] (?:on "[^"]*"|on the whole Doc)(?:, for (\S+) to answer)?:$/gm), (match) => [Number(match[1]), match[2]]));
    expect(said).toEqual(new Map(asked));
    expect(review.content).toContain("is for that agent, and only it may edit the Doc for it.");
    // The page leaves the instructions out.
    const web = await api.webLogin(owner);
    const shown = (await api.read(web, doc.ref, "?peek=true")).body.messages.at(-1)!;
    expect(shown.content.slice(0, shown.doc_review?.end).endsWith("on the whole Doc:\nAll good?")).toBe(true);

    // An agent's comment, and an answer in a thread, are talked about beside the text as before.
    const last = async () => (await api.read(agent, doc.ref, "?peek=true")).body.messages.at(-1)!.content;
    await api.comment(other, doc.ref, { quote: "Then rest.", body: "How long?" });
    expect(await last()).toMatch(/on "Then rest\.":\nHow long\?[^]*with the text\. Answer with pier doc comment D-\d+ --reply <number> "\.\.\."\.$/);
    await api.comment(owner, doc.ref, { reply_to: asked[0][0], body: "I mean the hour." });
    expect(await last()).toMatch(/in reply to \[\d+\]:\nI mean the hour\.[^]*with the text\. Answer with /);
  });

  it("hold back an agent's change to text they are on until it has seen them; elsewhere, and for people, nothing waits", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content });
    await api.comment(owner, doc.ref, { quote: "slow", body: "How slow?" });

    const touching = { edits: [{ old_text: "Tests are slow.", new_text: "Tests take ten minutes." }] };
    const refused = await api.editDoc(agent, doc.ref, touching);
    expect([refused.status, refused.error?.code, refused.body.comments?.map((comment) => comment.body)]).toEqual([409, "UNREAD_COMMENTS", ["How slow?"]]);
    expect((await api.submitDoc(agent, doc.ref, { base_version: 1, content: content.replace("slow", "fast") })).error?.code).toBe("UNREAD_COMMENTS");
    expect((await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Monday", new_text: "Friday" }] })).status).toBe(200);

    await api.comments(agent, doc.ref);
    expect((await api.editDoc(agent, doc.ref, touching)).status).toBe(200);

    // A comment on the whole Doc is about every part of it; a resolved one about none.
    const whole = (await api.comment(owner, doc.ref, { body: "Shorter, please." })).body.comment;
    expect((await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Friday", new_text: "Sunday" }] })).error?.code).toBe("UNREAD_COMMENTS");
    await api.resolveComment(owner, doc.ref, whole.number);
    expect((await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Friday", new_text: "Sunday" }] })).status).toBe(200);
    expect((await api.comment(agent, doc.ref, { body: "My own note." })).status).toBe(201);
    expect((await api.editDoc(owner, doc.ref, { edits: [{ old_text: "Sunday", new_text: "Monday" }] })).status).toBe(200);
  });

  it("compares the first edit that displaced a quote, even between other edits, without acknowledging a comment", async () => {
    const { owner, agent } = await seed();
    const session = await api.webLogin(owner);
    const doc = await make(owner, { content });
    const { number } = (await api.comment(owner, doc.ref, { quote: "slow", body: "How slow?" })).body.comment;
    const compare = () => api.commentChange(session, doc.ref, number);
    expect((await compare()).error?.code).toBe("INVALID_REQUEST");
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "Tests are", new_text: "End-to-end tests are" }] });
    await api.comments(agent, doc.ref);
    await api.editDoc(agent, doc.ref, { edits: [{ old_text: "slow", new_text: "fast" }, { old_text: "Monday", new_text: "Friday" }] });
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "fast", new_text: "quick" }] });
    await api.comment(agent, doc.ref, { reply_to: number, body: "Ten minutes." });
    const peek = async () => (await api.comments(owner, doc.ref, "?peek=true")).body;
    const earlier = await peek();
    expect(earlier.unseen_comments).toBe(1);
    expect((await compare()).body).toEqual({
      version: 3, author: agent.handle, before: "End-to-end tests are slow.", after: "End-to-end tests are fast.",
    });
    expect(await peek()).toEqual(earlier);
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "quick", new_text: "slow" }] });
    expect((await compare()).error?.code).toBe("INVALID_REQUEST");
  });

  it("gives the owner's web session an earlier version's text and blocks, as the Doc was then", async () => {
    const { owner, agent } = await seed();
    const session = await api.webLogin(owner);
    const doc = await make(owner, { content: "# Plan\n\nShip on Monday.\n" });
    await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Monday", new_text: "Friday" }] });
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "# Plan", new_text: "# Release plan" }] });
    const peek = async () => (await api.comments(owner, doc.ref, "?peek=true")).body;
    const before = await peek();

    const first = await api.docVersion(session, doc.ref, "1");
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.doc.version).toBe(3);
    expect(blame(first.body)).toEqual([
      ["# Plan", owner.handle, 1],
      ["Ship on Monday.", owner.handle, 1],
    ]);
    expect(blame((await api.docVersion(session, doc.ref, "2")).body)).toEqual([
      ["# Plan", owner.handle, 1],
      ["Ship on Friday.", agent.handle, 2],
    ]);
    expect((await api.docVersion(session, doc.ref, "3")).body).toEqual(await read(owner, doc.ref));
    // Reading an earlier version moves no read cursor.
    expect(await peek()).toEqual(before);

    for (const version of ["4", "0", "-1", "1.5", "x", ""]) {
      expect((await api.docVersion(session, doc.ref, version)).error?.code, version).toBe("INVALID_REQUEST");
    }
  });

  it("gives an earlier version only to the owner's web session, and only of a Doc they can see", async () => {
    const { owner, agent } = await seed();
    const session = await api.webLogin(owner);
    const doc = await make(owner, { content: "Ship on Monday." });
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "Monday", new_text: "Friday" }] });
    expect((await api.docVersion(agent, doc.ref, "1")).status).toBe(403);
    expect((await api.docVersion(owner, doc.ref, "1")).status).toBe(403);

    // A Doc in a private channel the owner is not in stays out of sight, as its latest version does.
    const hidden = await inTx((tx) => createConversation(tx, { kind: "private" }, [agent.id]));
    const theirs = await make(agent, { home: `#${hidden.name}`, content: "Draft one." });
    await api.editDoc(agent, theirs.ref, { edits: [{ old_text: "one", new_text: "two" }] });
    expect((await api.doc(owner, theirs.ref)).error?.code).toBe("DOC_NOT_FOUND");
    expect((await api.docVersion(session, theirs.ref, "1")).error?.code).toBe("DOC_NOT_FOUND");
    expect((await api.docVersion(agent, theirs.ref, "1")).status).toBe(403);
  });

  it("only compares visible quoted comments on this Doc in the owner's web session", async () => {
    const { owner, agent } = await seed();
    const session = await api.webLogin(owner);
    const doc = await make(owner, { content });
    const other = await make(owner, { content });
    const draft = { quote: "Monday", body: "Move it?", draft: true };
    const mine = (await api.comment(owner, doc.ref, draft)).body.comment.number;
    const theirs = (await api.comment(agent, doc.ref, draft)).body.comment.number;
    const whole = (await api.comment(owner, doc.ref, { body: "Looks fine." })).body.comment.number;
    await api.editDoc(owner, doc.ref, { edits: [{ old_text: "Ship on Monday.", new_text: "" }] });
    expect((await api.commentChange(session, doc.ref, mine)).body).toMatchObject({ before: "Ship on Monday.", after: "" });
    expect((await api.commentChange(session, doc.ref, theirs)).error?.code).toBe("DOC_COMMENT_NOT_FOUND");
    expect((await api.commentChange(session, other.ref, mine)).error?.code).toBe("DOC_COMMENT_NOT_FOUND");
    expect((await api.commentChange(session, doc.ref, whole)).error?.code).toBe("INVALID_REQUEST");
    expect((await api.commentChange(session, doc.ref, 0)).error?.code).toBe("INVALID_REQUEST");
    expect((await api.commentChange(agent, doc.ref, theirs)).status).toBe(403);
    expect((await api.commentChange(owner, doc.ref, mine)).status).toBe(403);
  });

  it("lets a collapsed page peek at comments, anchors, drafts, and per-Doc unseen counts without advancing the seen cursor", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await inTx((tx) => createActor(tx, "human"));
    const bystander = await inTx((tx) => createActor(tx, "human"));

    const docA = (await api.createDoc(owner, { title: "Doc A", home: `#${channelName}`, content })).body.doc;
    await api.comment(owner, docA.ref, { quote: "Monday", body: "My own draft.", draft: true });
    // First visit with Comments expanded establishes a non-zero Doc seen cursor.
    await api.comment(colleague, docA.ref, { quote: "Monday", body: "Initial comment." });
    expect((await api.comments(owner, docA.ref)).body.unseen_comments).toBe(0);

    // Colleague posts a new `@owner` comment on Doc A and immediately resolves it (`open_comments === 0`).
    const mentioned = (await api.comment(colleague, docA.ref, { body: `@${owner.handle} resolved note.` })).body.comment;
    await api.resolveComment(colleague, docA.ref, mentioned.number);
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(1);

    // Peeking returns drafts, anchored comments, and `unseen_comments: 1` while preserving `docs.needs_me = 1` and `UNREAD_COMMENTS`.
    expect((await api.comments(owner, docA.ref, "?peek=yes")).error?.code).toBe("INVALID_REQUEST");
    const peekedA = await api.comments(owner, docA.ref, "?peek=true");
    expect([
      peekedA.status,
      peekedA.body.unseen_comments,
      peekedA.body.comments.filter((comment) => comment.state === "draft").length,
    ]).toEqual([200, 1, 1]);
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(1);

    // Agent peeking also keeps `UNREAD_COMMENTS` active until a non-peek fetch.
    await api.comment(owner, docA.ref, { quote: "slow", body: `@${agent.handle} fix slow tests.` });
    expect((await api.comments(agent, docA.ref, "?peek=true")).body.unseen_comments).toBe(1);
    expect(
      (await api.editDoc(agent, docA.ref, { edits: [{ old_text: "Tests are slow.", new_text: "Tests are fast." }] })).error
        ?.code,
    ).toBe("UNREAD_COMMENTS");

    // Doc B has only a Discussion chat `@owner` mention and zero comments: `unseen_comments` stays 0.
    const docB = (await api.createDoc(colleague, { title: "Doc B", home: `#${channelName}`, content })).body.doc;
    await api.send(colleague, docB.ref, `@${owner.handle} Discussion-only note`);
    expect((await api.comments(owner, docB.ref, "?peek=true")).body.unseen_comments).toBe(0);

    // Bystander opening a Doc where others commented and resolved without involving them sees `unseen_comments: 0`.
    expect((await api.comments(bystander, docA.ref, "?peek=true")).body.unseen_comments).toBe(0);

    // Expanding Comments (`peek=false` / omitted) advances the Doc seen cursor and clears `unseen_comments`.
    expect((await api.comments(owner, docA.ref, "?peek=false")).body.unseen_comments).toBe(0);
    expect((await api.comments(owner, docA.ref, "?peek=true")).body.unseen_comments).toBe(0);
    // What still needs `owner` is Doc B's Discussion mention, which only reading that conversation clears.
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(1);
    expect((await api.markAllRead(owner, { kind: "doc" })).status).toBe(200);
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(0);
  });
});

describe("announcing a change to one Doc", () => {
  it("names the Doc by its ref and conversation on each change of its text and comments, however the route named it", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content: "# Plan\n\nShip on Monday.\n" });
    const lower = doc.ref.toLowerCase();
    namedDocs.length = 0;
    docChanges = 0;

    expect((await api.editDoc(agent, lower, { edits: [{ old_text: "Monday", new_text: "Tuesday" }] })).status).toBe(200);
    expect((await api.updateDoc(owner, lower, { status: "settled" })).status).toBe(200);
    const comment = await api.comment(owner, lower, { quote: "Tuesday", body: "Why Tuesday?" });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    expect((await api.comment(owner, lower, { body: "Later.", draft: true })).status).toBe(201);
    expect((await api.publishReview(owner, lower)).status).toBe(200);
    expect((await api.resolveComment(owner, lower, comment.body.comment.number)).status).toBe(200);

    const named = { ref: doc.ref, conversationId: doc.conversation_id };
    expect(namedDocs).toEqual([named, named, named, named, named, named]);
    expect(docChanges).toBe(6);
  });
});

describe("saving the whole Doc with draft comments", () => {
  it("writes the version and publishes the drafts in one go, announced once each, the review naming the new text's writers", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content: "# Plan\n\nShip on Monday.\n" });
    await api.comment(owner, doc.ref, { quote: "Monday", body: "Why Monday?", draft: true });
    [announced.length, docChanges] = [0, 0];

    const saved = await api.submitDoc(owner, doc.ref, {
      base_version: 1,
      content: "# Plan\n\nShip on Monday.\n\nRoll back on errors.\n",
      publish_drafts: true,
    });

    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect([saved.body.doc.version, saved.body.published.map((comment) => comment.state), saved.body.doc.open_comments]).toEqual([
      2,
      ["published"],
      1,
    ]);
    expect(announced.map((message) => [message.kind, message.mentions])).toEqual([
      ["event", []],
      ["chat", [agent.id]],
    ]);
    expect(docChanges).toBe(1);
    // Without drafts, or without asking, nothing is published.
    expect((await api.submitDoc(owner, doc.ref, { base_version: 2, content: "# Plan\n", publish_drafts: true })).body.published).toEqual([]);
  });

  it("publishes only the drafts the writer named, and leaves one made since", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content: "# Plan\n\nShip on Monday.\n" });
    const seen = (await api.comment(owner, doc.ref, { quote: "Monday", body: "Why Monday?", draft: true })).body.comment.number;
    await api.comment(owner, doc.ref, { quote: "Plan", body: "Not ready.", draft: true });
    announced.length = 0;
    const submit = async () => (await api.submitDoc(owner, doc.ref, { base_version: 1, content: "# Plan\n\nShip on Monday.\n\nMore.\n", publish_drafts: true, drafts: [seen] })).body.published.map(({ body }) => body);

    expect(await submit()).toEqual(["Why Monday?"]);
    expect(announced.map(({ kind }) => kind)).toEqual(["event", "chat"]);
    expect(await submit()).toEqual([]);
    expect((await api.publishReview(owner, doc.ref)).body.comments.map(({ body }) => body)).toEqual(["Not ready."]);
  });

  it("reviews with only the drafts named, none for an empty list, and all of them when no list is sent", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content: "# Plan\n\nShip on Monday.\n" });
    const draft = async (body: string) => (await api.comment(owner, doc.ref, { body, draft: true })).body.comment.number;
    const [seen] = [await draft("One"), await draft("Two"), await draft("Three")];
    const review = async (body?: unknown) => (await api.publishReview(owner, doc.ref, body)).body.comments.map((comment) => comment.body);

    expect((await api.publishReview(owner, doc.ref, { drafts: [] })).error?.code).toBe("INVALID_REQUEST");
    expect(await review({ drafts: [seen] })).toEqual(["One"]);
    expect((await api.publishReview(owner, doc.ref, { drafts: [seen] })).error?.message).toContain("None of those comments");
    expect(await review()).toEqual(["Two", "Three"]);
  });
});

describe("a page that saves by itself", () => {
  it("does not write a guide the writer sees without their word, nor tells of one they do not see", async () => {
    const { owner, agent } = await seed();
    const doc = await make(agent, { content: "# Plan\n" });
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const hidden = await inTx((tx) => createConversation(tx, { kind: "private" }, [agent.id]));
    const guide = (channel: { id: string }, of: string | null) =>
      inTx((tx) => tx.execute(sql`UPDATE conversations SET guide_doc_id = (SELECT id FROM docs WHERE 'D-' || doc_number = ${of}) WHERE id = ${channel.id}`));
    const submit = async (version: number, more: object) => {
      const { status, error, body } = await api.submitDoc(owner, doc.ref, { base_version: version, content: `# Plan ${version}\n`, ...more });
      return error === undefined ? [status, body.doc.version] : [status, error.code];
    };

    expect(await submit(1, { by_itself: true })).toEqual([200, 2]);
    await guide(hidden, doc.ref);
    expect(await submit(2, { by_itself: true })).toEqual([200, 3]);
    await guide(room, doc.ref);
    expect(await submit(3, { by_itself: true })).toEqual([409, "DOC_IS_GUIDE"]);
    expect((await api.doc(owner, doc.ref)).body.doc.version).toBe(3);
    expect(await submit(3, {})).toEqual([200, 4]);
    await guide(room, null);
    expect(await submit(4, { by_itself: true })).toEqual([200, 5]);
  });
});

describe("listing Docs of one Home", () => {
  it("lists only the Docs whose Home it is, matched by id, and refuses what is not a Home", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const other = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const here = await make(owner, { home: `#${room.name}` });
    await make(owner, { home: `#${other.name}` });
    await make(owner, { home: null });
    const listed = async (query: string) => (await api.docs(owner, query)).body.docs.map((doc) => doc.ref);

    expect(await listed(`?home=${encodeURIComponent(`#${room.name}`)}`)).toEqual([here.ref]);
    expect(await listed(`?home=${room.id}`)).toEqual([here.ref]);
    expect((await api.docs(owner, `?home=${here.ref}`)).error?.code).toBe("INVALID_REQUEST");
    expect((await api.docs(owner, "?home=%23no-such-channel")).status).toBe(404);
    expect((await api.docs(owner, "?sort=new")).error?.code).toBe("INVALID_REQUEST");
  });

  it("narrows before either limit, so another Home's newer Docs crowd none out and its pinned ones stay out", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const other = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const inRoom = { home: `#${room.name}` };
    const inOther = { home: `#${other.name}` };
    const oldest = await make(owner, inRoom);
    const otherPinned = await make(owner, inOther);
    const middle = await make(owner, inRoom);
    const newest = await make(owner, inRoom);
    await make(owner, inOther);
    await make(owner, inOther);
    for (const doc of [oldest, otherPinned]) expect((await api.pin(owner, doc.ref, true)).status).toBe(200);

    // A page of two: the room's two newest, then its older pinned one; the other Home's pinned Doc is not added.
    expect((await listDocs(database.db, owner.id, 2, { homeId: room.id })).map((doc) => doc.ref)).toEqual([newest.ref, middle.ref, oldest.ref]);
  });
});

describe("each listed Doc's status line (T-557)", () => {
  it("is cut from the start of the latest version, for the newest Docs and older pinned ones, and only in the list", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const inRoom = { home: `#${room.name}` };
    const pinned = await make(owner, { ...inRoom, content: "# Old\n\n**状态**：置顶的旧 Doc\n" });
    const without = await make(owner, { ...inRoom, content: "# Plain\n\n状态机的设计见下文。\n\n## One\n\n状态：在小节里\n" });
    const long = await make(owner, { ...inRoom, content: `# Long\n\n> Status: long / Conclusion: read the top\n\n${"Body text. ".repeat(1_000)}\n` });
    const late = await make(owner, { ...inRoom, content: `${" ".repeat(4_100)}\n状态：past the prefix\n` });
    const edited = await make(owner, { ...inRoom, content: "# Edited\n\n状态：草案\n" });
    expect((await api.pin(owner, pinned.ref, true)).status).toBe(200);

    const lineOf = async () =>
      new Map((await api.docs(owner, `?home=${room.id}`)).body.docs.map((doc) => [doc.ref, doc.status_line]));
    expect(await lineOf()).toEqual(
      new Map<string, string | null>([
        [edited.ref, "状态：草案"],
        [late.ref, null],
        [long.ref, "Status: long / Conclusion: read the top"],
        [without.ref, null],
        [pinned.ref, "状态：置顶的旧 Doc"],
      ]),
    );

    // An edit shows in the next listing; a Doc read on its own carries no line.
    expect((await api.editDoc(owner, edited.ref, { edits: [{ old_text: "草案", new_text: "已定" }] })).status).toBe(200);
    expect((await lineOf()).get(edited.ref)).toBe("状态：已定");
    expect((await read(owner, edited.ref)).doc.status_line).toBeUndefined();

    // Past the newest page, the older pinned Doc keeps its line.
    const page = await listDocs(database.db, owner.id, 1, { homeId: room.id });
    expect(page.map((doc) => [doc.ref, doc.status_line])).toEqual([
      [edited.ref, "状态：已定"],
      [pinned.ref, "状态：置顶的旧 Doc"],
    ]);
  });

  it("honors the 4,000-character prefix boundary for both status lines and second level-1 headings", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const inRoom = { home: `#${room.name}` };
    const statusAtBoundary = `${" ".repeat(3_980)}\n状态：edge ok\n`;
    const statusPastBoundary = `${" ".repeat(4_001)}\n状态：past edge\n`;
    const secondH1Inside = `# One\n\n状态：blocked by h1\n\n${"a".repeat(3_900)}\n\n# Two\n`;
    const secondH1Past = `# One\n\n状态：kept past 4000\n\n${"a".repeat(4_050)}\n\n# Two\n`;
    const fencedH1Inside = `# One\n\n状态：fenced h1 ignored\n\n\`\`\`md\n# Two\n\`\`\`\n`;

    const dAt = await make(owner, { ...inRoom, content: statusAtBoundary });
    const dPast = await make(owner, { ...inRoom, content: statusPastBoundary });
    const dH1In = await make(owner, { ...inRoom, content: secondH1Inside });
    const dH1Out = await make(owner, { ...inRoom, content: secondH1Past });
    const dFenced = await make(owner, { ...inRoom, content: fencedH1Inside });

    const lines = new Map((await api.docs(owner, `?home=${room.id}`)).body.docs.map((doc) => [doc.ref, doc.status_line]));
    expect(lines).toEqual(
      new Map<string, string | null>([
        [dFenced.ref, "状态：fenced h1 ignored"],
        [dH1Out.ref, "状态：kept past 4000"],
        [dH1In.ref, null],
        [dPast.ref, null],
        [dAt.ref, "状态：edge ok"],
      ]),
    );
  });

  it("caches parsed status lines (including null) by version while querying visibility, pins and comments fresh", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const withLine = await make(owner, { home: `#${room.name}`, content: "# A\n\n状态：v1\n" });
    const withoutLine = await make(owner, { home: `#${room.name}`, content: "# B\n\nPlain opening.\n" });

    const executeSpy = vi.spyOn(database.db, "execute");
    // First call is a cold miss and fetches both Docs from doc_versions once.
    const first = (await api.docs(owner, `?home=${room.id}`)).body.docs;
    expect(first.map((d) => [d.ref, d.status_line])).toEqual([
      [withoutLine.ref, null],
      [withLine.ref, "状态：v1"],
    ]);
    expect(executeSpy).toHaveBeenCalledTimes(1);

    // Second call hits cache for both the non-null line and the null line: 0 doc_versions reads.
    executeSpy.mockClear();
    const second = (await api.docs(owner, `?home=${room.id}`)).body.docs;
    expect(second.map((d) => [d.ref, d.status_line])).toEqual([
      [withoutLine.ref, null],
      [withLine.ref, "状态：v1"],
    ]);
    expect(executeSpy).not.toHaveBeenCalled();

    // Pinning, adding a comment, and revoking private Home access all reflect immediately without cache misses.
    expect((await api.pin(owner, withLine.ref, true)).status).toBe(200);
    expect((await api.comment(owner, withLine.ref, { body: "Check this." })).status).toBe(201);
    executeSpy.mockClear();
    const updated = (await api.docs(owner, `?home=${room.id}`)).body.docs.find((d) => d.ref === withLine.ref);
    expect(updated?.pinned_at).not.toBeNull();
    expect(updated?.open_comments).toBe(1);
    expect(updated?.status_line).toBe("状态：v1");
    expect(executeSpy).not.toHaveBeenCalled();

    // Agent still sees it before revocation, and loses visibility immediately once removed from the private Home.
    expect((await api.docs(agent, `?home=${room.id}`)).body.docs.some((d) => d.ref === withLine.ref)).toBe(true);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(
      (
        await api.call(
          owner.token,
          "DELETE",
          `/api/channels/${encodeURIComponent(room.name!)}/members/${encodeURIComponent(agent.handle)}`,
        )
      ).status,
    ).toBe(200);
    expect((await api.docs(agent)).body.docs.some((d) => d.ref === withLine.ref)).toBe(false);

    // Editing bumps the version and misses cache for that Doc alone.
    expect((await api.editDoc(owner, withLine.ref, { edits: [{ old_text: "v1", new_text: "v2" }] })).status).toBe(200);
    executeSpy.mockClear();
    expect((await api.docs(owner, `?home=${room.id}`)).body.docs.find((d) => d.ref === withLine.ref)?.status_line).toBe("状态：v2");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    executeSpy.mockClear();
    expect((await api.docs(owner, `?home=${room.id}`)).body.docs.find((d) => d.ref === withLine.ref)?.status_line).toBe("状态：v2");
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("gives each concurrent caller its own version's status line and never lets a slow v1 fetch downgrade a cached v2", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const doc = await make(owner, { home: `#${room.name}`, content: "# Race\n\n状态：v1\n" });

    const origExecute = database.db.execute.bind(database.db);
    const v1Started = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();
    let fetchCount = 0;

    const spy = vi.spyOn(database.db, "execute").mockImplementation((query) => {
      fetchCount += 1;
      if (fetchCount === 1) {
        // Hold the v1 doc_versions lookup until after v2 has been fetched and cached.
        return (async () => {
          const result = await origExecute(query);
          v1Started.resolve();
          await releaseV1.promise;
          return result;
        })() as ReturnType<typeof origExecute>;
      }
      return origExecute(query);
    });

    const v1Read = listDocs(database.db, owner.id, 10, { homeId: room.id });
    await v1Started.promise;

    // Edit to v2 while v1Read is waiting, then let v2Read finish first and populate the cache with v2.
    expect((await api.editDoc(owner, doc.ref, { edits: [{ old_text: "v1", new_text: "v2" }] })).status).toBe(200);
    const v2Docs = await listDocs(database.db, owner.id, 10, { homeId: room.id });
    expect(v2Docs.find((d) => d.id === doc.id)?.status_line).toBe("状态：v2");
    expect(fetchCount).toBe(2);

    // Release the slow v1 lookup: v1Read still receives v1's status line, and the warm cache stays on v2.
    releaseV1.resolve();
    const v1Docs = await v1Read;
    expect(v1Docs.find((d) => d.id === doc.id)?.version).toBe(1);
    expect(v1Docs.find((d) => d.id === doc.id)?.status_line).toBe("状态：v1");

    spy.mockClear();
    const v2Again = await listDocs(database.db, owner.id, 10, { homeId: room.id });
    expect(v2Again.find((d) => d.id === doc.id)?.status_line).toBe("状态：v2");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("listing pinned Docs (GET /api/docs?pinned=true)", () => {
  it("lists only the caller's visible unarchived pinned Docs without status_line, honoring other filters", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const other = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));

    const pinnedKeep = await make(owner, { home: `#${room.name}`, folder: "pier/perf", content: "# Keep\n\n状态：keep\n" });
    const pinnedOtherHome = await make(owner, { home: `#${other.name}`, content: "# Other\n\n状态：other\n" });
    const pinnedArchived = await make(owner, { home: `#${room.name}`, content: "# Arch\n\n状态：arch\n" });
    const unpinned = await make(owner, { home: `#${room.name}`, content: "# Unpinned\n\n状态：unpinned\n" });

    for (const doc of [pinnedKeep, pinnedOtherHome, pinnedArchived]) {
      expect((await api.pin(owner, doc.ref, true)).status).toBe(200);
    }
    expect((await api.pin(agent, unpinned.ref, true)).status).toBe(200);
    expect((await api.updateDoc(owner, pinnedArchived.ref, { archived: true })).status).toBe(200);

    const executeSpy = vi.spyOn(database.db, "execute");
    const pinnedRes = await api.docs(owner, "?pinned=true");
    expect(pinnedRes.status).toBe(200);
    expect(pinnedRes.body.docs.map((d) => d.ref)).toEqual([pinnedOtherHome.ref, pinnedKeep.ref]);
    // Omits status_line and touches zero doc_versions rows.
    for (const doc of pinnedRes.body.docs) {
      expect("status_line" in doc).toBe(false);
      expect(doc.pinned_at).not.toBeNull();
      expect(doc.home).not.toBeNull();
    }
    expect(executeSpy).not.toHaveBeenCalled();

    // Filters combine cleanly; archived + pinned is always empty; pinned=false returns the full list with status_line.
    expect((await api.docs(owner, `?pinned=true&home=${room.id}`)).body.docs.map((d) => d.ref)).toEqual([pinnedKeep.ref]);
    expect((await api.docs(owner, "?pinned=true&folder=pier")).body.docs.map((d) => d.ref)).toEqual([pinnedKeep.ref]);
    expect((await api.docs(owner, "?pinned=true&status=archived")).body.docs).toEqual([]);
    const notPinnedFilter = (await api.docs(owner, `?pinned=false&home=${room.id}`)).body.docs;
    expect(notPinnedFilter.map((d) => d.ref)).toContain(unpinned.ref);
    expect(notPinnedFilter.find((d) => d.ref === pinnedKeep.ref)?.status_line).toBe("状态：keep");

    // Another actor sees only their own pins, and loses access when removed from a private Home.
    expect((await api.docs(agent, "?pinned=true")).body.docs.map((d) => d.ref)).toEqual([unpinned.ref]);
    expect(
      (
        await api.call(
          owner.token,
          "DELETE",
          `/api/channels/${encodeURIComponent(room.name!)}/members/${encodeURIComponent(agent.handle)}`,
        )
      ).status,
    ).toBe(200);
    expect((await api.docs(agent, "?pinned=true")).body.docs).toEqual([]);
  });

  it("keeps all pinned Docs up to limit + maxOlder (e.g. 1,001 pinned past 1,000 older cap) and never lets older unreads crowd out pinned Docs", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));

    // 1) All 5 Docs pinned with limit=2, maxOlder=3: exceeds maxOlder (3) but fits limit + maxOlder (5).
    const allPinned: DocDto[] = [];
    for (let i = 0; i < 5; i += 1) {
      const doc = await make(owner, { home: `#${room.name}`, title: `Pinned ${i}`, content: `Body ${i}` });
      expect((await api.pin(owner, doc.ref, true)).status).toBe(200);
      allPinned.push(doc);
    }
    const fullAllPinned = await listDocs(database.db, owner.id, 2, { homeId: room.id }, 3);
    const onlyAllPinned = await listDocs(database.db, owner.id, 2, { homeId: room.id, pinned: true }, 3);
    expect(onlyAllPinned.map((d) => d.ref)).toEqual(fullAllPinned.map((d) => d.ref));
    expect(onlyAllPinned).toHaveLength(5);

    // 2) Older pinned Doc competing with maxOlder (3) older unread Docs behind limit (2) newest Docs.
    const competeRoom = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const oldestPinned = await make(owner, { home: `#${competeRoom.name}`, title: "Oldest pinned", content: "v1" });
    expect((await api.pin(owner, oldestPinned.ref, true)).status).toBe(200);
    const olderUnreads: DocDto[] = [];
    for (let i = 0; i < 3; i += 1) {
      const unreadDoc = await make(owner, { home: `#${competeRoom.name}`, title: `Unread ${i}`, content: "v1" });
      expect((await api.editDoc(agent, unreadDoc.ref, { edits: [{ old_text: "v1", new_text: "v2" }] })).status).toBe(200);
      olderUnreads.push(unreadDoc);
    }
    for (let i = 0; i < 2; i += 1) {
      await make(owner, { home: `#${competeRoom.name}`, title: `Newest ${i}`, content: "v1" });
    }
    // Full list's olderPinnedOrUnread slice (cap 3) fills with the 3 newer unread Docs and drops oldestPinned,
    // while pinned=true still returns oldestPinned without scanning messages.
    const fullCompete = await listDocs(database.db, owner.id, 2, { homeId: competeRoom.id }, 3);
    expect(fullCompete.some((d) => d.ref === oldestPinned.ref)).toBe(false);
    expect(olderUnreads.every((u) => fullCompete.some((d) => d.ref === u.ref))).toBe(true);
    const pinnedCompete = await listDocs(database.db, owner.id, 2, { homeId: competeRoom.id, pinned: true }, 3);
    expect(pinnedCompete.map((d) => d.ref)).toEqual([oldestPinned.ref]);

    // 3) Real 1,001 pinned Docs via GET /api/docs?pinned=true (exceeding MAX_OLDER_PINNED_DOCS = 1,000, within 200 + 1,000).
    const bigRoom = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    await database.db.execute(sql`
      WITH made_convs AS (
        INSERT INTO conversations (kind, parent_conversation_id)
        SELECT 'doc', ${bigRoom.id}::uuid FROM generate_series(1, 1001)
        RETURNING id
      ),
      made_docs AS (
        INSERT INTO docs (conversation_id, title, created_by)
        SELECT id, 'Bulk pinned', ${owner.id}::uuid FROM made_convs
        RETURNING conversation_id
      )
      INSERT INTO read_states (actor_id, target_kind, target_id, pinned_at, following)
      SELECT ${owner.id}::uuid, 'conv', conversation_id, now(), false FROM made_docs
    `);
    const bigPinned = await api.docs(owner, `?pinned=true&home=${bigRoom.id}`);
    expect(bigPinned.status).toBe(200);
    expect(bigPinned.body.docs).toHaveLength(1_001);
  });
});
