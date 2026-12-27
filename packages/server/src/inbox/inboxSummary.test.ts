import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ReceiptsResponse } from "@pier/shared/protocol";

import { follow } from "../conversations/readState.ts";
import { markAllRead } from "../conversations/markRead.ts";
import type { Database, DbTx } from "../db/client.ts";
import { conversations, readStates, tasks } from "../db/schema.ts";
import { createActor, createPgliteDatabase, insertTask, seedWorkspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";

let database: Database;
let api: ApiClient;
const receiptNotifications: string[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onReceiptsChanged: (conversationId) => receiptNotifications.push(conversationId),
    }),
  );
});

afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = () => inTx(seedWorkspace);
const human = () => inTx((tx) => createActor(tx, "human"));

describe("Board and Docs inbox summaries and batch mark-all-read", () => {
  it("keeps passive Task chatter out of board.needs_me and deduplicates waiting + @mention overlap by Task", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await human();

    const noisy = (await api.createTask(owner, { title: "Background build", home: `#${channelName}`, assignee: agent.handle })).body.task;
    await api.send(agent, noisy.ref, { content: "step 1 done", force: true });
    await api.send(agent, noisy.ref, { content: "step 2 done", force: true });

    let inbox = (await api.inbox(owner)).body;
    expect(inbox.board).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: true });

    // Overlap: one Task both waits on `owner` and has two unread `@owner` mentions in its workroom.
    const overlap = (await api.createTask(colleague, { title: "Deploy approval", home: `#${channelName}`, assignee: agent.handle })).body.task;
    expect((await api.updateTask(agent, overlap.ref, { status: "in_progress" })).status).toBe(200);
    await api.send(agent, overlap.ref, { content: `@${owner.handle} ready for review`, force: true });
    await api.send(agent, overlap.ref, { content: `@${owner.handle} tests are green`, force: true });
    const blocked = await api.updateTask(agent, overlap.ref, {
      status: "waiting",
      waiting_on: "approval",
      waiting_for: owner.handle,
      waiting_note: "Approve production deploy?",
    });
    expect(blocked.status).toBe(200);

    inbox = (await api.inbox(owner)).body;
    expect(inbox.board).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });

    // Marking all Tasks read clears unread counts, while keeping the waiting Task in `board.needs_me`.
    const cleared = await api.markAllRead(owner, { kind: "task" });
    expect([cleared.status, cleared.body]).toEqual([200, { marked: 2 }]);
    inbox = (await api.inbox(owner)).body;
    expect(inbox.board).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: false });
    expect(inbox.entries.filter((entry) => entry.conversation.kind === "task")).toEqual([]);

    // Approving resolves the wait and drops `board.needs_me` to 0.
    expect((await api.decideTask(owner, overlap.ref, "approve", { note: "Ship it." })).status).toBe(200);
    expect((await api.inbox(owner)).body.board?.needs_me).toBe(0);
  });

  it("counts only explicit @mentions and direct comment replies in docs.needs_me, excluding edits, block blame, and legacy reviews", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await human();

    const doc = (
      await api.createDoc(owner, {
        title: "Architecture spec",
        home: `#${channelName}`,
        content: "First paragraph by owner.\n\nSecond paragraph by owner.",
      })
    ).body.doc;

    // Ordinary Doc edit and status events set `has_unread` without incrementing `needs_me`.
    expect((await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Second paragraph by owner.", new_text: "Second paragraph edited." }] })).status).toBe(200);
    expect((await api.inbox(owner)).body.docs).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: true });

    // Quoting a block authored by `owner` without `@owner` still notifies `owner` (delivery unchanged), yet stays out of `needs_me`.
    const rootComment = (await api.comment(colleague, doc.ref, { quote: "First paragraph by owner.", body: "Consider trimming this section." })).body.comment;
    const afterQuote = (await api.inbox(owner)).body;
    expect(afterQuote.entries.find((entry) => entry.conversation.target === doc.ref)?.mentioned).toBe(true);
    expect(afterQuote.docs).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: true });

    // Owner replies `[2]` to colleague's `[1]`; colleague gets `needs_me = 1`.
    const ownerReply = (await api.comment(owner, doc.ref, { reply_to: rootComment.number, body: "How short?" })).body.comment;
    expect((await api.inbox(colleague)).body.docs?.needs_me).toBe(1);
    expect((await api.markAllRead(colleague, { kind: "doc" })).status).toBe(200);
    expect((await api.inbox(colleague)).body.docs?.needs_me).toBe(0);

    // Agent replies as a draft directly to owner's `[2]` (without `@colleague`) and publishes the review:
    // `owner` was directly replied to (`needs_me = 1`), whereas `colleague` only participated in the thread (`needs_me = 0`).
    expect((await api.comment(agent, doc.ref, { reply_to: ownerReply.number, body: "Two sentences.", draft: true })).status).toBe(201);
    expect((await api.comment(agent, doc.ref, { body: `@${owner.handle} also check the title.`, draft: true })).status).toBe(201);
    expect((await api.publishReview(agent, doc.ref)).status).toBe(200);

    // Both comments are on the same Doc, so `owner` sees `needs_me = 1` (deduplicated by Doc), and `colleague` sees `0`.
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(1);
    expect((await api.inbox(colleague)).body.docs).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: true });

    // Legacy `doc_review` messages written before `direct_for` existed are not backfilled or widened to `mentions`.
    const legacyDoc = (await api.createDoc(owner, { title: "Legacy Doc", home: `#${channelName}`, content: "Legacy text." })).body.doc;
    await inTx(async (tx) => {
      await appendMessage(tx, {
        conversationId: legacyDoc.conversation_id,
        senderId: colleague.id,
        kind: "chat",
        content: `A comment on ${legacyDoc.ref}`,
        mentions: [owner.id],
        metadata: { doc_review: legacyDoc.ref },
        countsUnread: true,
        breaksFreshness: true,
      });
      await follow(tx, [owner.id], legacyDoc.conversation_id);
    });
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(1);
  });

  it("clears docs.needs_me when comments are fetched on DocPage while leaving interleaved Discussion chat and its receipt unread", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await human();

    const doc = (await api.createDoc(owner, { title: "Rollout plan", home: `#${channelName}`, content: "Step 1." })).body.doc;
    const ownerRoot = (await api.comment(owner, doc.ref, { quote: "Step 1.", body: "Needs timing." })).body.comment;

    // Earlier sequence in Discussion: a person's chat message mentioning `@owner` (creates a pending receipt).
    const chat = (await api.send(colleague, doc.ref, `@${owner.handle} side note in Discussion`)).body.message;
    // Later sequence on the Doc: a comment replying directly to `owner`'s root comment.
    expect((await api.comment(agent, doc.ref, { reply_to: ownerRoot.number, body: "Added 15m window." })).status).toBe(201);

    expect((await api.inbox(owner)).body.docs).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });

    // Viewing DocPage fetches comments, advancing only `target_kind = 'doc'`.
    expect((await api.comments(owner, doc.ref)).status).toBe(200);

    // The reply to `owner` is seen; the Discussion mention of `owner` still needs them until the conversation is read
    // (needsMe.ts: a review clears on either cursor, Discussion only on the conversation's).
    const afterDocPage = (await api.inbox(owner)).body;
    expect(afterDocPage.docs).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });
    const docEntry = afterDocPage.entries.find((entry) => entry.conversation.target === doc.ref);
    expect([docEntry?.unread, docEntry?.needs_me]).toEqual([1, true]);

    const receiptsBefore = await api.call<ReceiptsResponse>(
      owner.token,
      "GET",
      `/api/conversations/${encodeURIComponent(doc.ref)}/receipts?from_seq=1&to_seq=${chat.conv_seq + 5}`,
    );
    expect(receiptsBefore.body.receipts[chat.id]).toMatchObject([{ actor_id: owner.id, state: "pending" }]);

    // Marking all Docs read then advances the conversation cursor and marks the Discussion chat receipt read,
    // without touching the separate `target_kind = 'doc'` cursor on untouched Docs.
    const otherDoc = (await api.createDoc(colleague, { title: "Untouched Doc", home: `#${channelName}`, content: "Draft." })).body.doc;
    await api.send(colleague, otherDoc.ref, `@${owner.handle} quick ping`);

    receiptNotifications.length = 0;
    const marked = await api.markAllRead(owner, { kind: "doc" });
    expect(marked.status).toBe(200);
    expect(marked.body.marked).toBeGreaterThanOrEqual(2);
    expect(receiptNotifications).toContain(doc.conversation_id);

    const receiptsAfter = await api.call<ReceiptsResponse>(
      owner.token,
      "GET",
      `/api/conversations/${encodeURIComponent(doc.ref)}/receipts?from_seq=1&to_seq=${chat.conv_seq + 5}`,
    );
    expect(receiptsAfter.body.receipts[chat.id]).toMatchObject([{ actor_id: owner.id, state: "read" }]);
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(0);

    const [untouchedDocCursor] = await database.db
      .select({ seq: readStates.lastReadSeq })
      .from(readStates)
      .where(and(eq(readStates.actorId, owner.id), eq(readStates.targetKind, "doc"), eq(readStates.targetId, otherDoc.id)));
    expect(untouchedDocCursor).toBeUndefined();
  });

  it("includes an @mention in the 201st Task workroom beyond the 200-entry inbox slice and clears all 201 in one request", async () => {
    const { owner, agent } = await seed();

    // Oldest Task (#1 of 201) has an unread `@owner` mention; 200 newer Tasks have plain unread activity.
    await inTx(async (tx) => {
      const oldest = await insertTask(tx, owner.id, { title: "Task 0" });
      await follow(tx, [owner.id], oldest.workroomId);
      await appendMessage(tx, {
        conversationId: oldest.workroomId,
        senderId: agent.id,
        kind: "chat",
        content: `@${owner.handle} need input on the oldest Task`,
        mentions: [owner.id],
        countsUnread: true,
        breaksFreshness: true,
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await inTx(async (tx) => {
      for (let index = 1; index < 201; index += 1) {
        const task = await insertTask(tx, owner.id, { title: `Task ${index}` });
        await follow(tx, [owner.id], task.workroomId);
        await appendMessage(tx, {
          conversationId: task.workroomId,
          senderId: agent.id,
          kind: "chat",
          content: `progress ${index}`,
          mentions: [],
          countsUnread: true,
          breaksFreshness: true,
        });
      }
    });

    const before = (await api.inbox(owner)).body;
    expect(before.entries).toHaveLength(200);
    expect(before.entries.some((entry) => entry.mentioned)).toBe(false);
    expect(before.board).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });

    const cleared = await api.markAllRead(owner, { kind: "task" });
    expect([cleared.status, cleared.body]).toEqual([200, { marked: 201 }]);

    const after = (await api.inbox(owner)).body;
    expect(after.board).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: false });
    expect(after.entries).toEqual([]);
  });

  it("leaves a new @mention that arrives after the mark-all-read snapshot unread, and refuses agents", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await human();

    const refused = await api.markAllRead(agent, { kind: "task" });
    expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);

    const task = (await api.createTask(owner, { title: "Race check", home: `#${channelName}`, assignee: agent.handle })).body.task;
    const first = (await api.send(colleague, task.ref, `@${owner.handle} before snapshot`)).body.message;
    let secondId = "";
    let secondSeq = 0;

    const result = await markAllRead(
      database.db,
      { id: owner.id, handle: owner.handle, kind: "human", role: "owner" },
      "task",
      {
        afterSnapshot: async () => {
          const arrived = (await api.send(colleague, task.ref, `@${owner.handle} arrived during clear`)).body.message;
          secondId = arrived.id;
          secondSeq = arrived.conv_seq;
        },
      },
    );
    expect(result).toEqual({ marked: 1 });

    const inbox = (await api.inbox(owner)).body;
    expect(inbox.board).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });
    expect(inbox.entries.find((entry) => entry.conversation.target === task.ref)).toMatchObject({
      unread: 1,
      mentioned: true,
    });

    const receipts = await api.call<ReceiptsResponse>(
      owner.token,
      "GET",
      `/api/conversations/${encodeURIComponent(task.ref)}/receipts?from_seq=1&to_seq=${secondSeq}`,
    );
    expect(receipts.body.receipts[first.id]?.find((entry) => entry.actor_id === owner.id)).toMatchObject({ state: "read" });
    expect(receipts.body.receipts[first.id]?.find((entry) => entry.actor_id === agent.id)).toMatchObject({ state: "pending" });
    expect(receipts.body.receipts[secondId]?.find((entry) => entry.actor_id === owner.id)).toMatchObject({ state: "pending" });
  });

  it("lists participated threads, Tasks, and Docs when include_read=true (keeping read items and excluding merely browsed threads, channels, DMs, and archived-channel threads)", async () => {
    const { owner, agent, channelId, channelName } = await seed();
    const colleague = await human();
    const stranger = await human();
    const channel = `#${channelName}`;

    // 1. Public thread `owner` started and read completely (`unread === 0`).
    const ownerRoot = (await api.send(owner, channel, "Design review for sidebar Activity")).body.message;
    const threadTarget = `${channel}:${ownerRoot.conv_seq}`;
    const threadReply = (await api.send(colleague, threadTarget, "Looks clean to me.")).body.message;
    expect((await api.markRead(owner, threadTarget, { up_to_seq: threadReply.conv_seq })).status).toBe(200);

    // 2. Another public thread `owner` only browsed (`markRead` advances cursor without following).
    const colleagueRoot = (await api.send(colleague, channel, "Unrelated ops thread")).body.message;
    const browsedThread = `${channel}:${colleagueRoot.conv_seq}`;
    const browsedReply = (await api.send(agent, browsedThread, { content: "Checked logs.", force: true })).body.message;
    expect((await api.markRead(owner, browsedThread, { up_to_seq: browsedReply.conv_seq })).status).toBe(200);

    // 3. Newly created Task and Doc with zero chat messages (`last_chat_at` is null, `last_activity_at` is non-null).
    await new Promise((resolve) => setTimeout(resolve, 3));
    const quietTask = (await api.createTask(owner, { title: "Silent Task without chat", home: channel })).body.task;
    await new Promise((resolve) => setTimeout(resolve, 3));
    const quietDoc = (await api.createDoc(owner, { title: "Silent Doc v1", home: channel, content: "Initial text." })).body.doc;

    // 4. Private channel Task invisible to `stranger`.
    await new Promise((resolve) => setTimeout(resolve, 3));
    const secretName = `priv-${channelName}`.slice(0, 32);
    expect(
      (
        await api.call(owner.token, "POST", "/api/channels", {
          body: { name: secretName, private: true, members: [colleague.handle] },
        })
      ).status,
    ).toBe(201);
    const secretTask = (
      await api.createTask(colleague, {
        title: "Private waiting Task",
        home: `#${secretName}`,
        assignee: colleague.handle,
      })
    ).body.task;
    expect((await api.updateTask(colleague, secretTask.ref, { status: "in_progress" })).status).toBe(200);
    // Put `secretTask` waiting on `owner` even after clearing `read_states` to verify that a Task asking them is kept.
    expect(
      (
        await api.updateTask(colleague, secretTask.ref, {
          status: "waiting",
          waiting_on: "approval",
          waiting_for: owner.handle,
          waiting_note: "Approve private rollout?",
        })
      ).status,
    ).toBe(200);
    await database.db
      .delete(readStates)
      .where(and(eq(readStates.actorId, owner.id), eq(readStates.targetId, secretTask.workroom_conversation_id)));

    // 5. Channel message and DM must not appear in `include_read=true` entries.
    await api.send(colleague, `@${owner.handle}`, "Direct ping");

    // Default `GET /api/inbox` omits the already-read thread, silent Task, and silent Doc,
    // and includes `last_message` previews on unread conversations such as DMs.
    const unreadOnly = (await api.inbox(owner)).body;
    expect(unreadOnly.entries.some((entry) => entry.conversation.target === threadTarget)).toBe(false);
    expect(unreadOnly.entries.some((entry) => entry.conversation.target === quietTask.ref)).toBe(false);
    expect(unreadOnly.entries.some((entry) => entry.conversation.target === quietDoc.ref)).toBe(false);
    expect(unreadOnly.entries.find((entry) => entry.conversation.target === `@${colleague.handle}`)).toMatchObject({
      unread: 1,
      last_message: { sender_handle: colleague.handle, kind: "chat", text: "Direct ping" },
    });

    // `GET /api/inbox?include_read=true` returns participated `thread`, `task`, `doc` + `waiting_on_me` Task, ordered newest activity first.
    const activity = (await api.inbox(owner, "?include_read=true")).body;
    const targets = activity.entries.map((entry) => entry.conversation.target);
    expect(targets).toEqual([secretTask.ref, quietDoc.ref, quietTask.ref, threadTarget]);
    expect(targets).not.toContain(browsedThread);
    expect(activity.entries.every((entry) => ["thread", "task", "doc"].includes(entry.conversation.kind))).toBe(true);

    const secretEntry = activity.entries.find((entry) => entry.conversation.target === secretTask.ref);
    expect(secretEntry).toMatchObject({
      private: true,
      home: `#${secretName}`,
      task: {
        title: "Private waiting Task",
        status: "waiting",
        waiting_on: "approval",
        waiting_for: owner.handle,
        waiting_for_kind: "human",
        waiting_note: "Approve private rollout?",
      },
    });

    const docEntry = activity.entries.find((entry) => entry.conversation.target === quietDoc.ref);
    expect(docEntry).toMatchObject({
      unread: 0,
      last_chat_at: null,
      private: false,
      home: channel,
      doc: { title: "Silent Doc v1", status: "working", version: 1, open_comments: 0, needs_me: false },
    });
    expect(typeof docEntry?.last_activity_at).toBe("string");

    const threadEntry = activity.entries.find((entry) => entry.conversation.target === threadTarget);
    expect(threadEntry).toMatchObject({
      unread: 0,
      topic: "Design review for sidebar Activity",
      last_message: { sender_handle: colleague.handle, kind: "chat", text: "Looks clean to me." },
    });

    // `kind=thread` keeps only the threads, read ones included (the Threads page's All, T-1241); no other kind.
    const threadsOnly = (await api.inbox(owner, "?include_read=true&kind=thread")).body;
    expect(threadsOnly.entries.map((entry) => entry.conversation.target)).toEqual([threadTarget]);
    expect((await api.inbox(owner, "?include_read=true&kind=task")).status).toBe(400);
    expect((await api.inbox(owner, "?include_read=true&kind=channel")).status).toBe(400);

    // `stranger` cannot see the private channel's waiting Task.
    const strangerActivity = (await api.inbox(stranger, "?include_read=true")).body;
    expect(strangerActivity.entries.some((entry) => entry.conversation.target === secretTask.ref)).toBe(false);

    // Archiving `channel` hides threads under it so a reused channel name can never collide.
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, channelId));
    const afterArchive = (await api.inbox(owner, "?include_read=true")).body;
    expect(afterArchive.entries.some((entry) => entry.conversation.target === threadTarget)).toBe(false);
    await database.db.update(conversations).set({ archivedAt: null }).where(eq(conversations.id, channelId));
  });

  it("paginates past item 201 without skipping or duplicating rows when timestamps are identical, and keeps threads summary uncapped", async () => {
    const { owner, agent, channelName } = await seed();
    const channel = `#${channelName}`;

    // Older followed thread with 3 unread messages, followed by 204 Tasks created in a single transaction
    // (identical `now()` timestamps) so the thread sits at rank 205 beyond page 1 (`MAX_ENTRIES = 200`).
    const rootMsg = (await api.send(owner, channel, "Older thread behind 204 Tasks")).body.message;
    const threadTarget = `${channel}:${rootMsg.conv_seq}`;
    await api.send(agent, threadTarget, { content: "reply 1", force: true });
    await api.send(agent, threadTarget, { content: `reply 2 @${owner.handle}`, force: true });
    await api.send(agent, threadTarget, { content: "reply 3", force: true });
    // An older direct message that needs the owner, who pinned it.
    await api.send(agent, `@${owner.handle}`, "Ping from before the batch");
    expect((await api.pin(owner, `@${agent.handle}`, true)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const workrooms: string[] = [];
    const sameTimestamp = new Date();
    await inTx(async (tx) => {
      for (let index = 0; index < 204; index += 1) {
        const created = await insertTask(tx, owner.id, { title: `Batch Task ${index}` });
        workrooms.push(created.workroomId);
        await tx
          .update(conversations)
          .set({ createdAt: sameTimestamp })
          .where(eq(conversations.id, created.workroomId));
        await tx.update(tasks).set({ createdAt: sameTimestamp, updatedAt: sameTimestamp }).where(eq(tasks.id, created.id));
        await follow(tx, [owner.id], created.workroomId);
        await appendMessage(tx, {
          conversationId: created.workroomId,
          senderId: agent.id,
          kind: "chat",
          content: `log ${index}`,
          mentions: [],
          countsUnread: true,
          breaksFreshness: true,
        });
        await tx
          .update(conversations)
          .set({ lastChatAt: sameTimestamp })
          .where(eq(conversations.id, created.workroomId));
      }
    });

    // Even on unadorned `GET /api/inbox` (where 200 Task workrooms fill `entries`), `threads` summary counts the 205th item's 3 unreads.
    // Of the 204 of one moment the same 200 are listed every time, by id. The pinned direct message comes after them, once
    // though it needs the owner too, then the thread, which mentions the owner (T-1186).
    const defaultInbox = (await api.inbox(owner)).body;
    expect(defaultInbox.entries.slice(0, 200).map((entry) => entry.conversation.id)).toEqual(workrooms.toSorted().slice(0, 200));
    expect(defaultInbox.entries.slice(200).map((entry) => [entry.conversation.target, entry.needs_me]))
      .toEqual([[`@${agent.handle}`, true], [threadTarget, true]]);
    expect(defaultInbox.threads).toEqual({ unread: 3, unread_capped: false, mentioned: true });

    // Page 1 of `?include_read=true`: 200 items + cursor + uncapped `threads` summary.
    const page1 = (await api.inbox(owner, "?include_read=true")).body;
    expect(page1.entries).toHaveLength(200);
    expect(typeof page1.next_before).toBe("string");
    expect(page1.threads).toEqual({ unread: 3, unread_capped: false, mentioned: true });

    // Page 2 using `before`: remaining 5 items (4 tied-timestamp Tasks + the older unread thread at #205), and `threads` summary is unchanged!
    const page2 = (await api.inbox(owner, `?include_read=true&before=${encodeURIComponent(page1.next_before ?? "")}`)).body;
    expect(page2.entries).toHaveLength(5);
    expect(page2.next_before).toBeNull();
    expect(page2.threads).toEqual({ unread: 3, unread_capped: false, mentioned: true });
    expect(page2.entries.at(-1)?.conversation.target).toBe(threadTarget);

    const seenIds = new Set([...page1.entries, ...page2.entries].map((entry) => entry.conversation.id));
    expect(seenIds.size).toBe(205);

    // Asked for threads only (T-1241), the thread is on the first page rather than behind 204 Tasks.
    const threadsOnly = (await api.inbox(owner, "?include_read=true&kind=thread&limit=50")).body;
    expect(threadsOnly.entries.map((entry) => entry.conversation.target)).toEqual([threadTarget]);
    expect(threadsOnly.next_before).toBeNull();
  });

  it("attributes server-authored events (by_server: true) to the server in last_message and counts them as unread for the stored owner", async () => {
    const { owner, channelName } = await seed();
    const channel = `#${channelName}`;

    const task = (await api.createTask(owner, { title: "Shipped Task", home: channel })).body.task;
    const rootMsg = (await api.send(owner, channel, "Release announcement thread")).body.message;
    const threadTarget = `${channel}:${rootMsg.conv_seq}`;
    const firstReply = (await api.send(owner, threadTarget, "Tracking deploy here.")).body.message;

    await inTx(async (tx) => {
      // Task workroom release event (`countsUnread: false`, stored under `owner.id` with `by_server: true`).
      await appendMessage(tx, {
        conversationId: task.workroom_conversation_id,
        senderId: owner.id,
        kind: "event",
        content: "is live at 5436f5f, with PR #130 of this Task.",
        metadata: BY_SERVER,
        wakeDepth: 0,
        countsUnread: false,
        breaksFreshness: false,
      });
      // Unread server-authored event in a followed thread (`countsUnread: true`, stored under `owner.id` with `by_server: true`).
      await appendMessage(tx, {
        conversationId: firstReply.conversation_id,
        senderId: owner.id,
        kind: "event",
        content: "is live at 5436f5f.",
        metadata: BY_SERVER,
        wakeDepth: 0,
        countsUnread: true,
        breaksFreshness: false,
      });
    });

    const defaultInbox = (await api.inbox(owner)).body;
    expect(defaultInbox.entries.find((entry) => entry.conversation.target === threadTarget)).toMatchObject({
      unread: 1,
      last_message: {
        sender_handle: owner.handle,
        kind: "event",
        text: "is live at 5436f5f.",
        by_server: true,
      },
    });
    const activity = (await api.inbox(owner, "?include_read=true")).body;
    expect(activity.threads).toEqual({ unread: 1, unread_capped: false, mentioned: false });
    expect(activity.board).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: false });
    expect(activity.entries.find((entry) => entry.conversation.target === task.ref)).toMatchObject({
      unread: 0,
    });
    expect(activity.entries.find((entry) => entry.conversation.target === threadTarget)).toMatchObject({
      unread: 1,
      last_message: {
        sender_handle: owner.handle,
        kind: "event",
        text: "is live at 5436f5f.",
        by_server: true,
      },
    });
  });

  it("clears displayed Doc versions and comments on DocPage while keeping unread Discussion chat (remaining 1) and protecting raced v3 updates", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await human();

    expect((await api.markDocRead(agent, "D-1", { version: 1 })).status).toBe(403);

    const doc = (
      await api.createDoc(owner, {
        title: "Daily operations report",
        home: `#${channelName}`,
        content: "Morning section.",
      })
    ).body.doc;
    expect((await api.pin(owner, doc.ref, true)).status).toBe(200);

    // Acceptance sequence: new version -> plain Discussion chat -> new comment.
    expect(
      (await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Morning section.", new_text: "Morning + Afternoon." }] }))
        .status,
    ).toBe(200);
    const discussionMsg = (await api.send(colleague, doc.ref, `@${owner.handle} check the numbers in Discussion`)).body
      .message;
    expect(
      (await api.comment(colleague, doc.ref, { quote: "Morning + Afternoon.", body: "Looks concise." })).status,
    ).toBe(201);
    const v2CommentSeq = (await api.comments(owner, doc.ref, "?peek=true")).body.comment_seq!;
    expect(v2CommentSeq).toBeGreaterThan(0);

    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(3);

    // 1) Viewing v2 with Comments collapsed (`comment_seq: null`) clears v2 but stops before the unshown comment: 2 unread left.
    expect(
      (await api.markDocRead(owner, doc.ref, { version: 2, status: "working", comment_seq: null })).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(2);

    // 2) Expanding Comments (`comment_seq: v2CommentSeq`) clears the comment too, leaving 1 unread Discussion message
    //    in both default `inbox` and `Activity` (`include_read=true`), with colleague's receipt still `pending`.
    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 2,
          status: "working",
          comment_seq: v2CommentSeq,
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(1);
    expect(
      (await api.inbox(owner, "?include_read=true")).body.entries.find((e) => e.conversation.target === doc.ref)?.unread,
    ).toBe(1);

    const receiptsStillPending = await api.call<ReceiptsResponse>(
      colleague.token,
      "GET",
      `/api/conversations/${encodeURIComponent(doc.ref)}/receipts?from_seq=1&to_seq=${discussionMsg.conv_seq + 5}`,
    );
    expect(receiptsStillPending.body.receipts[discussionMsg.id]).toMatchObject([{ actor_id: owner.id, state: "pending" }]);

    // 3) Out-of-order draft publication: another reviewer holds an older draft (smaller `comment_number`) while colleague
    //    publishes a newer comment (larger `comment_number`). If the older draft is published after `owner` fetched the
    //    displayed `comment_seq` but before `POST /read` arrives, the newly published draft stays unread (`1`).
    await api.markRead(owner, doc.ref, { up_to_seq: discussionMsg.conv_seq + 5 });
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)).toBeUndefined();

    const thirdReviewer = await human();
    const olderDraft = (
      await api.comment(thirdReviewer, doc.ref, { quote: "Morning", body: "Draft held back.", draft: true })
    ).body.comment;
    const newerPublished = (
      await api.comment(colleague, doc.ref, { quote: "Afternoon", body: "Published first." })
    ).body.comment;
    expect(olderDraft.number).toBeLessThan(newerPublished.number);

    const shownBeforeLatePublish = (await api.comments(owner, doc.ref, "?peek=true")).body.comment_seq!;
    expect((await api.call(thirdReviewer.token, "POST", `/api/docs/${doc.ref}/review`, { body: {} })).status).toBe(200);

    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 2,
          status: "working",
          comment_seq: shownBeforeLatePublish,
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(1);

    const shownAfterLatePublish = (await api.comments(owner, doc.ref, "?peek=true")).body.comment_seq!;
    expect(shownAfterLatePublish).toBeGreaterThan(shownBeforeLatePublish);
    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 2,
          status: "working",
          comment_seq: shownAfterLatePublish,
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)).toBeUndefined();

    // 4) Race protection: browser still displays v2 while agent writes v3 and a comment on v3 before confirmation arrives.
    // Agent's own UNREAD_COMMENTS gate remains unaffected by owner's DocPage read until the agent fetches comments itself.
    expect(
      (await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Morning + Afternoon.", new_text: "Full day v3." }] }))
        .status,
    ).toBe(409);
    expect((await api.comments(agent, doc.ref)).status).toBe(200);
    expect(
      (await api.editDoc(agent, doc.ref, { edits: [{ old_text: "Morning + Afternoon.", new_text: "Full day v3." }] }))
        .status,
    ).toBe(200);
    expect((await api.comment(colleague, doc.ref, { quote: "Full day v3.", body: "v3 note." })).status).toBe(201);
    const v3CommentSeq = (await api.comments(owner, doc.ref, "?peek=true")).body.comment_seq!;

    // Confirming only `version: 2` (via both `GET /comments` headers and `POST /read`) must leave v3 and its comment unread (`2`).
    expect(
      (
        await api.comments(owner, doc.ref, "", {
          "x-pier-seen-doc-version": "2",
          "x-pier-seen-doc-status": "working",
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(2);

    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 2,
          status: "working",
          comment_seq: v3CommentSeq,
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(2);

    // Once v3 actually renders on screen, confirming `version: 3` clears both.
    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 3,
          status: "working",
          comment_seq: v3CommentSeq,
        })
      ).status,
    ).toBe(200);
    // 5) Comments-only fetch without `x-pier-seen-doc-version` (e.g. `pier doc comments D-n`) must preserve unseen body updates
    //    for both people and agents, and Discussion-only events (such as Run failure or runtime limit notices) must stay unread
    //    even after `DocPage` confirms the latest version, status, and `comment_seq`.
    expect(
      (await api.editDoc(colleague, doc.ref, { edits: [{ old_text: "Full day v3.", new_text: "Full day v4." }] }))
        .status,
    ).toBe(200);
    expect((await api.comment(colleague, doc.ref, { quote: "Full day v4.", body: "v4 note." })).status).toBe(201);

    // Neither `owner` nor `agent` calling `GET /api/docs/:ref/comments` without `x-pier-seen-doc-version` clears unseen `v4`.
    expect((await api.comments(owner, doc.ref)).status).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(2);
    expect((await api.comments(agent, doc.ref)).status).toBe(200);
    expect((await api.inbox(agent)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBeGreaterThanOrEqual(2);

    // Append a Discussion-only Run failure event (`kind: 'event'`, `countsUnread: true`) plus a Doc `settled` status event.
    await database.db.transaction(async (tx) => {
      await appendMessage(tx, {
        conversationId: doc.conversation_id,
        senderId: agent.id,
        kind: "event",
        content: "Failed to run: runtime exited with code 1.",
        countsUnread: true,
        breaksFreshness: false,
      });
    });
    expect((await api.call(colleague.token, "PATCH", `/api/docs/${doc.ref}`, { body: { status: "settled" } })).status).toBe(
      200,
    );
    const v4CommentSeq = (await api.comments(owner, doc.ref, "?peek=true")).body.comment_seq!;

    // Confirming `version: 4, status: 'settled'` clears `v4`, the comment, and the `settled` status event,
    // while leaving the Discussion-only Run failure notice unread (`1`) until Discussion is marked read.
    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 4,
          status: "settled",
          comment_seq: v4CommentSeq,
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(1);

    // 6) Stale settled confirmation racing with `reopen -> next version`: colleague reopens v4, writes v5, and settles v5
    //    (which owner's browser renders as `version: 5, status: 'settled'`), then before owner's confirmation arrives,
    //    colleague explicitly reopens v5 and writes v6. Confirming stale `version: 5, status: 'settled'` clears the
    //    displayed v5 + settle-v5 events while preserving BOTH the unseen reopen-v5 event and v6
    //    (1 Run failure notice + 1 reopen-v5 + 1 v6 = 3 unread).
    expect(
      (
        await api.editDoc(colleague, doc.ref, {
          edits: [{ old_text: "Full day v4.", new_text: "Full day v5." }],
          reopen: true,
        })
      ).status,
    ).toBe(200);
    expect((await api.call(colleague.token, "PATCH", `/api/docs/${doc.ref}`, { body: { status: "settled" } })).status).toBe(
      200,
    );
    expect((await api.call(colleague.token, "PATCH", `/api/docs/${doc.ref}`, { body: { status: "working" } })).status).toBe(
      200,
    );
    expect(
      (await api.editDoc(colleague, doc.ref, { edits: [{ old_text: "Full day v5.", new_text: "Full day v6." }] }))
        .status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(5);

    expect(
      (
        await api.markDocRead(owner, doc.ref, {
          version: 5,
          status: "settled",
          comment_seq: v4CommentSeq,
        })
      ).status,
    ).toBe(200);
    expect((await api.inbox(owner)).body.entries.find((e) => e.conversation.target === doc.ref)?.unread).toBe(3);
  });
});
