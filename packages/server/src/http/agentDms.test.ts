import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AttachmentResponse } from "@pier/shared/protocol";

import { diskStore } from "../attachments/store.ts";
import type { Database, DbTx } from "../db/client.ts";
import { attachments, conversations, messageReceipts, readStates } from "../db/schema.ts";
import { createActor, createPgliteDatabase, legacyDirectReply, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { findNeeds } from "../runs/wake.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

/**
 * The owner reads, in the web page, the direct conversations of two others (T-235), opened by their ids from the
 * collaboration map: only reads, so nothing of theirs moves, nobody is woken, and nobody else, nor the owner's own
 * token, sees more than before.
 */

let database: Database;
let app: ReturnType<typeof createApp>;
let api: ApiClient;
let attachmentsRoot: string;
beforeAll(async () => {
  database = await createPgliteDatabase();
  attachmentsRoot = await mkdtemp(join(tmpdir(), "pier-agent-dms-"));
  app = createApp({ db: database.db, isDraining: () => false, attachmentStore: diskStore(attachmentsRoot) });
  api = apiClient(app);
});
afterAll(async () => {
  await database.close();
  await rm(attachmentsRoot, { recursive: true, force: true });
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

let workspace: Workspace;
let owner: TestActor;
let scout: TestActor;
let tibo: TestActor;
let keel: TestActor;
/** The owner signed in to the web page, as the helpers take a caller. */
let page: { readonly token: string };
beforeEach(async () => {
  workspace = await inTx(seedWorkspace);
  owner = workspace.owner;
  scout = workspace.agent;
  tibo = await inTx((tx) => createActor(tx, "agent"));
  keel = await inTx((tx) => createActor(tx, "agent"));
  page = (await api.webLogin(owner)) as unknown as { readonly token: string };
});

async function say(actor: TestActor, target: string, content: string) {
  const sent = await api.send(actor, target, { content, force: true });
  expect([sent.status, sent.error?.message], `sending "${content}" to ${target}`).toEqual([201, undefined]);
  return sent.body.message;
}

/** A reply under a direct message, as could be written until T-669 ended threads under direct messages. */
async function legacyReply(actor: TestActor, root: { readonly conversation_id: string; readonly conv_seq: number }, content: string) {
  const stored = await inTx((tx) => legacyDirectReply(tx, root.conversation_id, root.conv_seq, { senderId: actor.id, content }));
  return { conversation_id: stored.conversationId, conv_seq: stored.convSeq };
}

function pageHeaders(caller: object): Record<string, string> | undefined {
  if (!("cookie" in caller)) return undefined;
  const signedIn = caller as { cookie: string; sessionKey: string; host?: string; origin?: string };
  const host = signedIn.host ?? "127.0.0.1:3000";
  return { host, origin: signedIn.origin ?? `http://${host}`, cookie: signedIn.cookie, "x-pier-session-key": signedIn.sessionKey };
}

const download = (path: string, headers: Record<string, string>) => app.request(path, { headers });

/** What would show that the owner's reading moved or marked anything: the owner's read states and receipts, and whom anything wakes. */
async function sideEffects() {
  const ownStates = await database.db.select({ id: readStates.targetId }).from(readStates).where(eq(readStates.actorId, owner.id));
  const ownReceipts = await database.db.select({ id: messageReceipts.messageId }).from(messageReceipts).where(eq(messageReceipts.actorId, owner.id));
  const needs = (await findNeeds(database.db, 4)).map((need) => `${need.agentId}:${need.conversationId}`).toSorted();
  const threads = await database.db.select({ count: sql<number>`count(*)::int` }).from(conversations).where(eq(conversations.kind, "thread"));
  return { ownStates: ownStates.length, ownReceipts: ownReceipts.length, needs, threads: threads[0]?.count };
}

describe("the owner looking on at two agents' direct conversation", () => {
  it("reads it and its threads in the web page, read-only, waking nobody and marking nothing", async () => {
    const first = await say(scout, `@${tibo.handle}`, "Can you review T-1?");
    const dmId = first.conversation_id;
    const reply = await legacyReply(tibo, first, "Looking now.");
    const unanswered = await say(tibo, `@${scout.handle}`, "Also: the docs.");
    const pair = [scout.handle, tibo.handle].toSorted();

    // The two are woken as ever, before anyone looks on. Not by tibo's reply in the thread: an agent's reply wakes
    // only the agents it names (T-952).
    const before = await sideEffects();
    expect(before.needs).toEqual([`${tibo.id}:${dmId}`, `${scout.id}:${dmId}`].toSorted());

    // Not even `peek`: the server keeps it a look.
    const read = await api.read(page, dmId);
    expect(read.status).toBe(200);
    expect(read.body.conversation).toEqual({ id: dmId, kind: "dm", name: null, target: dmId, between: pair });
    expect(read.body.messages.map((message) => message.content)).toEqual(["Can you review T-1?", "Also: the docs."]);
    // Nothing there is unread for the owner, so the page shows no unread line.
    expect([read.body.last_seq, read.body.last_read_seq]).toEqual([unanswered.conv_seq, unanswered.conv_seq]);

    const threads = await api.threads(page, dmId);
    expect(threads.body.threads.map((thread) => thread.target)).toEqual([`${dmId}:${first.conv_seq}`]);
    for (const target of [`${dmId}:${first.conv_seq}`, reply.conversation_id]) {
      const inThread = await api.read(page, target);
      expect(inThread.status, target).toBe(200);
      expect(inThread.body.conversation).toMatchObject({ id: reply.conversation_id, kind: "thread", target: `${dmId}:${first.conv_seq}`, between: pair });
      expect(inThread.body.messages.map((message) => message.content)).toEqual(["Looking now."]);
    }
    // Receipts of a stretch are a read too.
    expect((await api.call(undefined, "GET", `/api/conversations/${dmId}/receipts?from_seq=1&to_seq=2`, { headers: pageHeaders(page) ?? {} })).status).toBe(200);

    // A message with no replies has no thread to read, and looking makes none, nor says how to start one.
    const noThread = await api.read(page, `${dmId}:${unanswered.conv_seq}`);
    expect([noThread.status, noThread.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    expect(noThread.error?.message).not.toContain("Send to");

    // refs= would keep where references were shown, a read state of the owner's: refused like peek=true.
    const refs = await api.read(page, `${dmId}:${first.conv_seq}`, "?refs=all");
    expect([refs.status, refs.error?.code]).toEqual([400, "INVALID_REQUEST"]);

    expect(await sideEffects()).toEqual(before);

    // Nothing reaches the owner's inbox.
    const inbox = await api.inbox(page);
    expect(inbox.body.entries.map((entry) => entry.conversation.id)).not.toContain(dmId);
    expect(inbox.body.entries.map((entry) => entry.conversation.id)).not.toContain(reply.conversation_id);
  });

  it("writes nothing there, and gives nothing to the owner's token or to a third agent", async () => {
    const first = await say(scout, `@${tibo.handle}`, "Private to us two.");
    const dmId = first.conversation_id;
    const reply = await legacyReply(tibo, first, "Agreed.");
    const before = await sideEffects();

    const sent = await api.send(page, dmId, { content: "Owner here." });
    expect([sent.status, sent.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    const inThread = await api.send(page, `${dmId}:${first.conv_seq}`, { content: "Owner here." });
    expect([inThread.status, inThread.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    expect((await api.markRead(page, dmId, { up_to_seq: 1 })).status).toBe(404);

    for (const [who, caller] of [["the owner's token", owner], ["a third agent", keel]] as const) {
      for (const target of [dmId, `${dmId}:${first.conv_seq}`, reply.conversation_id]) {
        const read = await api.read(caller, target);
        expect([read.status, read.error?.code], `${who} reading ${target}`).toEqual([404, "CONVERSATION_NOT_FOUND"]);
      }
      expect((await api.threads(caller, dmId)).status, who).toBe(404);
    }
    expect(await sideEffects()).toEqual(before);

    // The owner's own direct conversations are the owner's as ever, not looked on.
    await say(owner, `@${scout.handle}`, "Hello.");
    const ownRead = await api.read(page, `@${scout.handle}`);
    expect(ownRead.body.conversation.between).toBeUndefined();
  });

  it("downloads what was attached in the conversation or its threads, not in a Task kept there", async () => {
    const first = await say(scout, `@${tibo.handle}`, "Screenshot follows.");
    const upload = async (to: string) => {
      const response = await app.request(`/api/attachments?to=${encodeURIComponent(to)}&name=shot.png`, {
        method: "POST",
        headers: { authorization: `Bearer ${scout.token}`, "content-type": "image/png" },
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      });
      expect(response.status, to).toBe(201);
      return ((await response.json()) as AttachmentResponse).attachment.path;
    };
    const inDm = await upload(`@${tibo.handle}`);
    // One attached in a thread under a direct message before T-669; none can be any more.
    const thread = await legacyReply(tibo, first, "Seen.");
    const refused = await app.request(`/api/attachments?to=${encodeURIComponent(`@${tibo.handle}:${first.conv_seq}`)}&name=shot.png`, {
      method: "POST",
      headers: { authorization: `Bearer ${scout.token}`, "content-type": "image/png" },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(refused.status).toBe(400);
    const inThread = await upload(`@${tibo.handle}`);
    await database.db.update(attachments).set({ conversationId: thread.conversation_id }).where(eq(attachments.id, inThread.split("/")[3] ?? ""));
    const task = await api.createTask(scout, { title: "Fix the screenshot", home: `@${tibo.handle}` });
    expect(task.status).toBe(201);
    const inTask = await upload(task.body.task.ref);

    for (const path of [inDm, inThread]) {
      expect((await download(path, pageHeaders(page) ?? {})).status, path).toBe(200);
      expect((await download(path, { authorization: `Bearer ${owner.token}` })).status, path).toBe(404);
      expect((await download(path, { authorization: `Bearer ${keel.token}` })).status, path).toBe(404);
    }
    expect((await download(inTask, pageHeaders(page) ?? {})).status).toBe(404);
    // And the Task's workroom itself stays as hidden as before.
    expect((await api.read(page, task.body.task.ref)).status).toBe(404);
  });
});

