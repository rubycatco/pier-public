import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DocDto, MessageDto, SearchResponse } from "@pier/shared/protocol";
import { normalizeDocFolder } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { messages, readStates } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, messagesOf, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { listDocs } from "./docView.ts";

let database: Database;
let api: ApiClient;
const announced: MessageDto[] = [];
let docChanges = 0;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => announced.push(message),
      onDocChanged: () => (docChanges += 1),
    }),
  );
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = (): Promise<Workspace> => inTx(seedWorkspace);
type Caller = Parameters<ApiClient["createDoc"]>[0];
/** A folder of this test's own: every Doc everyone sees is listed to every test's actors. */
const fresh = (): string => `t${randomUUID().slice(0, 8)}`;

async function make(caller: Caller, body: Record<string, unknown> = {}): Promise<DocDto> {
  const created = await api.createDoc(caller, { title: "Release plan", content: "Ship it.\n", ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.doc;
}

const listed = async (caller: Caller, query: string): Promise<string[]> => {
  const got = await api.docs(caller, query);
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  return got.body.docs.map((doc) => doc.ref);
};

describe("a folder as written", () => {
  it.each([
    ["/Pier//Release/ ", "pier/release"],
    [" pier / release notes ", "pier/release notes"],
    ["发布/计划", "发布/计划"],
    ["", null],
    ["/", null],
    [" / // ", null],
  ])("%j is stored as %j", (text, folder) => {
    expect(normalizeDocFolder(text)).toEqual({ folder });
  });

  it.each(["a/../b", "..", "a/./b", "a/\u0007b", "x".repeat(201)])("%j is refused", (text) => {
    expect(normalizeDocFolder(text)).toHaveProperty("refused");
  });
});

describe("a Doc's folder", () => {
  it("is given when the Doc is made, stored as normalized, and refused with .. in it", async () => {
    const { owner } = await seed();
    expect((await make(owner, { folder: "/Pier//Release/" })).folder).toBe("pier/release");
    expect((await make(owner, { folder: "" })).folder).toBeNull();
    expect((await make(owner)).folder).toBeNull();
    const refused = await api.createDoc(owner, { title: "Up", content: "", folder: "pier/../etc" });
    expect([refused.status, refused.error?.code]).toEqual([400, "INVALID_REQUEST"]);
  });

  it("moves as tidying: no version, no event, no new updated_at, no follow, and a settled Doc stays settled", async () => {
    const { owner, agent } = await seed();
    const doc = await make(owner, { home: null });
    const settled = await api.updateDoc(owner, doc.ref, { status: "settled" });
    const before = await messagesOf(database.db, doc.conversation_id);
    [announced.length, docChanges] = [0, 0];

    const moved = await api.updateDoc(agent, doc.ref, { folder: "Pier/Release" });

    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.doc).toMatchObject({ folder: "pier/release", status: "settled", version: 1, updated_at: settled.body.doc.updated_at });
    expect(await messagesOf(database.db, doc.conversation_id)).toHaveLength(before.length);
    expect(announced).toEqual([]);
    expect(docChanges).toBe(1);
    // The agent that moved it does not follow it for that.
    const follows = await database.db
      .select({ following: readStates.following })
      .from(readStates)
      .where(and(eq(readStates.actorId, agent.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, doc.conversation_id)));
    expect(follows.filter((row) => row.following)).toEqual([]);
    // An edit afterwards is still refused once, as for any settled Doc.
    expect((await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Ship", new_text: "Hold" }] })).error?.code).toBe("DOC_SETTLED");

    expect((await api.updateDoc(owner, doc.ref, { folder: null })).body.doc.folder).toBeNull();
    expect((await api.updateDoc(owner, doc.ref, { folder: "/" })).body.doc.folder).toBeNull();
    expect((await api.updateDoc(owner, doc.ref, {})).error?.code).toBe("INVALID_REQUEST");
  });

  it("lists a folder with the folders under it, by whole parts", async () => {
    const { owner } = await seed();
    const top = fresh();
    const pier = await make(owner, { folder: `${top}/pier` });
    const release = await make(owner, { folder: `${top}/pier/release` });
    await make(owner, { folder: `${top}/pierx` });
    await make(owner, { folder: top });

    expect(await listed(owner, `?folder=${top}/pier`)).toEqual([release.ref, pier.ref]);
    expect(await listed(owner, `?folder=${encodeURIComponent(`/${top.toUpperCase()}/Pier/`)}`)).toEqual([release.ref, pier.ref]);
    expect(await listed(owner, `?folder=${top}/pier/release`)).toEqual([release.ref]);
    expect(await listed(owner, `?folder=${top}/pi`)).toEqual([]);
    expect((await api.docs(owner, "?folder=a/../b")).error?.code).toBe("INVALID_REQUEST");
  });

  it("does not exist for whoever sees no Doc in it", async () => {
    const { owner, agent } = await seed();
    const top = fresh();
    const dm = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const tax = await make(owner, { home: `#${dm.name}`, folder: `${top}/tax`, content: "Quarterly tax notes.\n" });

    expect(await listed(owner, `?folder=${top}`)).toEqual([tax.ref]);
    expect(await listed(agent, `?folder=${top}`)).toEqual([]);
    expect(await listed(agent, `?folder=${fresh()}`)).toEqual([]);
    const searched = await api.call<SearchResponse>(agent.token, "GET", `/api/search?q=tax&folder=${top}`);
    expect([searched.status, searched.body.docs, searched.body.results]).toEqual([200, [], []]);
  });
});

describe("renaming a Doc", () => {
  it("changes the title alone, in lists and search too, and records it once as read by all", async () => {
    const { owner, agent } = await seed();
    const [folder, before, after] = [fresh(), fresh(), fresh()];
    const doc = await make(owner, { title: `Plan ${before}`, folder, content: "# The plan\n\nShip it.\n" });
    // A comment the agent has not read holds back an edit, and not a new title.
    expect((await api.comment(owner, doc.ref, { body: "When?" })).status).toBe(201);
    const earlier = await messagesOf(database.db, doc.conversation_id);
    [announced.length, docChanges] = [0, 0];

    const renamed = await api.updateDoc(agent, doc.ref, { title: `  Plan ${after} ` });

    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.doc).toMatchObject({ ref: doc.ref, title: `Plan ${after}`, folder, status: "working", version: 1, updated_at: doc.updated_at });
    const recorded = await database.db.select().from(messages).where(eq(messages.conversationId, doc.conversation_id)).orderBy(messages.convSeq);
    expect(recorded.slice(earlier.length)).toMatchObject([
      { kind: "event", content: `Renamed ${doc.ref} from "Plan ${before}" to "Plan ${after}"`, countsUnread: false, breaksFreshness: false, mentions: [] },
    ]);
    expect([announced.length, docChanges]).toEqual([1, 1]);
    expect((await api.docs(owner, `?folder=${folder}`)).body.docs.map((listedDoc) => listedDoc.title)).toEqual([`Plan ${after}`]);
    const found = async (word: string) =>
      (await api.call<SearchResponse>(owner.token, "GET", `/api/search?q=${word}&folder=${folder}`)).body.docs.map((result) => result.doc.ref);
    expect([await found(after), await found(before)]).toEqual([[doc.ref], []]);

    // The title it has already is no change.
    expect((await api.updateDoc(owner, doc.ref, { title: `Plan ${after}` })).status).toBe(200);
    expect(await messagesOf(database.db, doc.conversation_id)).toHaveLength(earlier.length + 1);
  });

  it.each(["settled", "archived"] as const)("leaves a %s Doc as it is, with no reopen asked for", async (status) => {
    const { owner, agent } = await seed();
    const doc = await make(owner);
    const { settled_version } = (await api.updateDoc(owner, doc.ref, status === "settled" ? { status } : { archived: true })).body.doc;
    expect((await api.updateDoc(agent, doc.ref, { title: "Launch plan" })).body.doc).toMatchObject({ title: "Launch plan", status, version: 1, settled_version });
  });

  it("leaves the title alone when the heading in the text changes", async () => {
    const { owner } = await seed();
    const doc = await make(owner, { content: "# Release plan\n" });
    const edited = await api.editDoc(owner, doc.ref, { edits: [{ old_text: "# Release plan", new_text: "# Launch plan" }] });
    expect(edited.body.doc).toMatchObject({ title: "Release plan", version: 2 });
  });

  it("refuses an empty or overlong title, one given with another change, and a Doc the caller cannot see", async () => {
    const { owner, agent } = await seed();
    const dm = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const doc = await make(owner, { home: `#${dm.name}` });
    for (const body of [{ title: "  " }, { title: "x".repeat(301) }, { title: "New", status: "settled" }, { title: "New", folder: "ops" }]) {
      expect((await api.updateDoc(owner, doc.ref, body)).error?.code, JSON.stringify(body)).toBe("INVALID_REQUEST");
    }
    expect((await api.updateDoc(agent, doc.ref, { title: "New" })).status).toBe(404);
    expect((await api.docs(owner)).body.docs.find(({ ref }) => ref === doc.ref)?.title).toBe("Release plan");
  });
});

describe("archiving a Doc", () => {
  it("archives a working or settled Doc and unarchives it to working, recording only real changes", async () => {
    const { owner } = await seed();
    const doc = await make(owner);
    const events = async () =>
      (await messagesOf(database.db, doc.conversation_id)).filter((message) => message.kind === "event").map((message) => message.content);
    const created = (await events()).length;

    expect((await api.updateDoc(owner, doc.ref, { archived: true })).body.doc.status).toBe("archived");
    expect((await api.updateDoc(owner, doc.ref, { archived: true })).body.doc.status).toBe("archived");
    // Settling or reopening an archived Doc is refused: unarchive it first.
    expect((await api.updateDoc(owner, doc.ref, { status: "settled" })).error?.code).toBe("INVALID_REQUEST");
    expect((await api.updateDoc(owner, doc.ref, { archived: false })).body.doc.status).toBe("working");
    expect((await api.updateDoc(owner, doc.ref, { status: "settled" })).body.doc.status).toBe("settled");
    // Unarchiving a Doc that is not archived leaves it as it is.
    expect((await api.updateDoc(owner, doc.ref, { archived: false })).body.doc.status).toBe("settled");
    expect((await api.updateDoc(owner, doc.ref, { archived: true })).body.doc.status).toBe("archived");
    expect((await api.updateDoc(owner, doc.ref, { archived: true, status: "working" })).error?.code).toBe("INVALID_REQUEST");

    expect((await events()).slice(created)).toEqual([
      `Archived ${doc.ref}`,
      `${doc.ref} is working again`,
      `Settled ${doc.ref} at version 1`,
      `Archived ${doc.ref}`,
    ]);
  });

  it("narrows the list by status before either limit, both ways", async () => {
    const { owner } = await seed();
    const folder = fresh();
    const olderArchived = await make(owner, { folder });
    const working = await make(owner, { folder });
    const newer = [await make(owner, { folder }), await make(owner, { folder })];
    for (const doc of [olderArchived, ...newer]) await api.updateDoc(owner, doc.ref, { archived: true });
    const newestWorking = [await make(owner, { folder }), await make(owner, { folder })];

    // Pages of two. The two newest in the folder are working, then two archived; the working one under them is still found.
    const active = await listDocs(database.db, owner.id, 2, { folder, status: "active" });
    expect(active.map((doc) => doc.ref)).toEqual(newestWorking.map((doc) => doc.ref).toReversed());
    expect((await listDocs(database.db, owner.id, 3, { folder, status: "active" })).map((doc) => doc.ref)).toContain(working.ref);
    for (const doc of newestWorking) await api.updateDoc(owner, doc.ref, { archived: true });
    expect((await listDocs(database.db, owner.id, 2, { folder, status: "active" })).map((doc) => doc.ref)).toEqual([working.ref]);
    // And the other way: archived ones only, the older one past the newer working Docs.
    await Promise.all(newestWorking.map((doc) => api.updateDoc(owner, doc.ref, { archived: false })));
    expect((await listDocs(database.db, owner.id, 3, { folder, status: "archived" })).map((doc) => doc.ref)).toEqual(
      [newer[1]!, newer[0]!, olderArchived].map((doc) => doc.ref),
    );
    // Without a status, all of them, as the page lists them.
    expect(await listed(owner, `?folder=${folder}`)).toHaveLength(6);
    expect(await listed(owner, `?folder=${folder}&status=archived`)).toEqual([newer[1]!, newer[0]!, olderArchived].map((doc) => doc.ref));
    expect((await api.docs(owner, "?status=working")).error?.code).toBe("INVALID_REQUEST");
  });
});

describe("searching a folder", () => {
  it("finds the Docs in it and what was said in their conversations, nothing outside it", async () => {
    const { owner } = await seed();
    const top = fresh();
    const inside = await make(owner, { folder: `${top}/release`, content: "Rollback steps.\n" });
    const outside = await make(owner, { folder: `${top}x`, content: "Rollback elsewhere.\n" });
    expect((await api.send(owner, inside.ref, "rollback rehearsal on Friday")).status).toBe(201);
    expect((await api.send(owner, outside.ref, "rollback next door")).status).toBe(201);

    const searched = await api.call<SearchResponse>(owner.token, "GET", `/api/search?q=rollback&folder=${top}`);
    expect(searched.status, JSON.stringify(searched.body)).toBe(200);
    expect(searched.body.docs.map((found) => found.doc.ref)).toEqual([inside.ref]);
    expect(searched.body.results.map((found) => found.message.content)).toEqual(["rollback rehearsal on Friday"]);
  });
});
