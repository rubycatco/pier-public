import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { inboxAttentionCount } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { conversationMembers, conversations, docs, readStates } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  seedWorkspace,
  violatedConstraint,
  type Workspace,
} from "../db/testing.ts";
import { seedNewerDocs, seedUnreadTasks } from "../docs/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
const changedFor: (string | undefined)[] = [];
const docChangedFor: (string | undefined)[] = [];
const actorsChangedFor: (string | undefined)[] = [];
const inboxChangedFor: string[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onChannelsChanged: (actorId) => changedFor.push(actorId),
      onDocChanged: (actorId) => docChangedFor.push(actorId),
      onActorsChanged: (actorId) => actorsChangedFor.push(actorId),
      onInboxChanged: (actorId) => inboxChangedFor.push(actorId),
    }),
  );
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  changedFor.length = 0;
  docChangedFor.length = 0;
  actorsChangedFor.length = 0;
  inboxChangedFor.length = 0;
  workspace = await database.db.transaction(seedWorkspace);
});

describe("personal channel pins (read_states.pinned_at)", () => {
  it("pins and unpins per actor by immutable conversation.id, notifying only that actor's channel list", async () => {
    const alice = await database.db.transaction((tx) => createActor(tx, "human", { handle: `alice-${workspace.owner.handle}` }));

    const pinned = await api.pin(workspace.owner, workspace.channelId, true);
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body).toMatchObject({
      id: workspace.channelId,
      target: `#${workspace.channelName}`,
      pinned: true,
      pinned_at: expect.any(String),
    });
    expect(changedFor).toEqual([workspace.ownerId]);

    const ownerListed = (await api.channels(workspace.owner)).body.channels.find((c) => c.id === workspace.channelId);
    const aliceListed = (await api.channels(alice)).body.channels.find((c) => c.id === workspace.channelId);
    expect(ownerListed?.pinned_at).toBe(pinned.body.pinned_at);
    expect(aliceListed?.pinned_at).toBeNull();

    const unpinned = await api.pin(workspace.owner, workspace.channelId, false);
    expect(unpinned.status).toBe(200);
    expect(unpinned.body).toEqual({
      id: workspace.channelId,
      target: `#${workspace.channelName}`,
      pinned: false,
      pinned_at: null,
    });
    expect((await api.channels(workspace.owner)).body.channels.find((c) => c.id === workspace.channelId)?.pinned_at).toBeNull();
  });

  it("pins an unjoined public channel without joining it or altering existing last_read_seq / following", async () => {
    const alice = await database.db.transaction((tx) => createActor(tx, "human", { handle: `reader-${workspace.owner.handle}` }));
    const openSquare = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel", name: `square-${workspace.channelName}` }, [workspace.ownerId]),
    );
    await api.send(workspace.owner, `#${openSquare.name}`, "First announcement");
    await api.send(workspace.owner, `#${openSquare.name}`, "Second announcement");

    // Seed an existing read_states cursor and custom `following = false` for Alice before she pins the channel.
    await database.db.insert(readStates).values({
      actorId: alice.id,
      targetKind: "conv",
      targetId: openSquare.id,
      lastReadSeq: 1,
      lastDeliveredSeq: 0,
      following: false,
    });

    const pinned = await api.pin(alice, openSquare.id, true);
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body.pinned).toBe(true);

    // Still not a member, not added to inbox, and existing read cursor + following setting are untouched.
    const listed = (await api.channels(alice)).body.channels.find((c) => c.id === openSquare.id);
    expect(listed).toMatchObject({ id: openSquare.id, member: false, pinned_at: pinned.body.pinned_at });

    const membership = await database.db
      .select()
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, openSquare.id), eq(conversationMembers.actorId, alice.id)));
    expect(membership).toEqual([]);

    const inboxTargets = (await api.inbox(alice)).body.entries.map((entry) => entry.conversation.id);
    expect(inboxTargets).not.toContain(openSquare.id);

    const [stateAfterPin] = await database.db
      .select()
      .from(readStates)
      .where(and(eq(readStates.actorId, alice.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, openSquare.id)));
    expect(stateAfterPin).toMatchObject({
      lastReadSeq: 1,
      lastDeliveredSeq: 0,
      following: false,
    });
    expect(stateAfterPin?.pinnedAt).not.toBeNull();

    // Unpinning clears `pinned_at` and still preserves `last_read_seq` and `following`.
    const unpinned = await api.pin(alice, openSquare.id, false);
    expect(unpinned.status).toBe(200);
    const [stateAfterUnpin] = await database.db
      .select()
      .from(readStates)
      .where(and(eq(readStates.actorId, alice.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, openSquare.id)));
    expect(stateAfterUnpin).toMatchObject({
      lastReadSeq: 1,
      lastDeliveredSeq: 0,
      following: false,
      pinnedAt: null,
    });
  });

  it("preserves original pin order when an already-pinned channel is pinned again", async () => {
    const second = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel", name: `second-${workspace.channelName}` }, [workspace.ownerId]),
    );

    const firstPin = await api.pin(workspace.owner, workspace.channelId, true);
    expect(firstPin.status).toBe(200);
    // Backdate the first pin by 10 seconds so ordering between first and second is deterministic without sleeping.
    const earlier = new Date(Date.now() - 10_000);
    await database.db
      .update(readStates)
      .set({ pinnedAt: earlier })
      .where(
        and(
          eq(readStates.actorId, workspace.ownerId),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, workspace.channelId),
        ),
      );

    const secondPin = await api.pin(workspace.owner, second.id, true);
    expect(secondPin.status).toBe(200);

    // Repeating `pinned: true` on the first channel must keep `earlier`, leaving first before second.
    const repeatFirst = await api.pin(workspace.owner, workspace.channelId, true);
    expect(repeatFirst.status).toBe(200);
    expect(repeatFirst.body.pinned_at).toBe(earlier.toISOString());

    const channels = (await api.channels(workspace.owner)).body.channels
      .filter((c) => c.id === workspace.channelId || c.id === second.id)
      .toSorted((a, b) => Date.parse(a.pinned_at ?? "") - Date.parse(b.pinned_at ?? ""))
      .map((c) => c.id);
    expect(channels).toEqual([workspace.channelId, second.id]);
  });

  it("hides private channels the caller cannot see and refuses archived or non-channel conversations", async () => {
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { handle: `outsider-${workspace.owner.handle}` }));
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: `vault-${workspace.channelName}` }, [workspace.ownerId, outsider.id]),
    );

    // While a member, `outsider` can pin the private channel; once removed, they neither see it in `/api/channels` nor can pin it.
    expect((await api.pin(outsider, secret.id, true)).status).toBe(200);
    await database.db
      .delete(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, secret.id), eq(conversationMembers.actorId, outsider.id)));
    expect((await api.channels(outsider)).body.channels.some((c) => c.id === secret.id)).toBe(false);
    expect((await api.pin(outsider, secret.id, true)).status).toBe(404);

    // Self-DMs, Task workrooms, threads, and archived channels cannot be pinned.
    expect((await api.pin(workspace.owner, `@${workspace.owner.handle}`, true)).status).toBe(400);

    const rootMessage = (await api.send(workspace.owner, `#${workspace.channelName}`, "Thread root")).body.message;
    await api.send(workspace.owner, `#${workspace.channelName}:${rootMessage.conv_seq}`, "Reply");
    expect((await api.pin(workspace.owner, `#${workspace.channelName}:${rootMessage.conv_seq}`, true)).status).toBe(400);

    const task = (await api.createTask(workspace.owner, { title: "Not a channel" })).body.task;
    expect((await api.pin(workspace.owner, task.ref, true)).status).toBe(400);

    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, secret.id));
    expect((await api.pin(workspace.owner, secret.id, true)).status).toBe(400);

    // Schema constraint: `target_kind = 'doc'` rows in `read_states` may never set `pinned_at`.
    expect(
      await violatedConstraint(
        database.db.insert(readStates).values({
          actorId: workspace.ownerId,
          targetKind: "doc",
          targetId: workspace.channelId,
          pinnedAt: new Date(),
        }),
      ),
    ).toBe("read_states_pinned_target_check");
  });

  it("pins Docs per actor on read_states('conv', doc.conversation_id) with following=false, preserving conv.last_read_seq and counting only post-pin updates for pure readers", async () => {
    const reader = await database.db.transaction((tx) => createActor(tx, "human"));
    const writer = await database.db.transaction((tx) => createActor(tx, "human"));

    // Writer creates D-n and edits it before `reader` pins it, plus sends an old Discussion message.
    const created = (
      await api.createDoc(writer, {
        title: "Daily digest",
        home: `#${workspace.channelName}`,
        content: "Day 1 summary.",
      })
    ).body.doc;
    expect(
      (
        await api.editDoc(writer, created.ref, {
          edits: [{ old_text: "Day 1 summary.", new_text: "Day 1 summary.\n\nDay 2 summary." }],
        })
      ).status,
    ).toBe(200);
    const oldChat = (await api.send(writer, created.ref, "Pre-pin note in Discussion")).body.message;

    docChangedFor.length = 0;
    changedFor.length = 0;

    // Pure reader pins by Doc ref (`D-n`): notifies only `reader` via `onDocChanged`, keeps `following = false` and `last_read_seq = 0`.
    const pinned = await api.pin(reader, created.ref, true);
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body).toMatchObject({
      id: created.conversation_id,
      target: created.ref,
      pinned: true,
      pinned_at: expect.any(String),
    });
    expect(docChangedFor).toEqual([reader.id]);
    expect(changedFor).toEqual([]);

    const [convState] = await database.db
      .select()
      .from(readStates)
      .where(
        and(
          eq(readStates.actorId, reader.id),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, created.conversation_id),
        ),
      );
    expect(convState).toMatchObject({
      following: false,
      lastReadSeq: 0,
      lastDeliveredSeq: 0,
    });
    expect(convState?.pinnedAt).not.toBeNull();

    // `GET /api/docs` and `GET /api/docs/:ref` expose `pinned_at` only to `reader`.
    expect((await api.docs(reader)).body.docs.find((d) => d.id === created.id)?.pinned_at).toBe(pinned.body.pinned_at);
    expect((await api.doc(reader, created.ref)).body.doc.pinned_at).toBe(pinned.body.pinned_at);
    expect((await api.docs(writer)).body.docs.find((d) => d.id === created.id)?.pinned_at).toBeNull();

    // Pre-pin edits/chat do NOT burst as unread in `GET /api/inbox` for the pure reader, yet `read --unread` still sees history because `conv.last_read_seq` stayed 0.
    expect((await api.inbox(reader)).body.entries.find((e) => e.conversation.target === created.ref)).toBeUndefined();
    expect((await api.inbox(reader)).body.docs).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: false });
    const unreadHistory = (await api.read(reader, created.ref, "?unread=true&peek=true")).body;
    expect(unreadHistory.messages.some((m) => m.id === oldChat.id)).toBe(true);

    // Repeating Pin (including by `doc.id`) preserves the original `pinned_at`.
    const repeatByDocId = await api.pin(reader, created.id, true);
    expect(repeatByDocId.status).toBe(200);
    expect(repeatByDocId.body.pinned_at).toBe(pinned.body.pinned_at);

    // Wait 2ms so post-pin timestamps strictly follow `pinned_at`, then writer publishes Day 3.
    await new Promise((resolve) => setTimeout(resolve, 2));
    expect(
      (
        await api.editDoc(writer, created.ref, {
          edits: [{ old_text: "Day 2 summary.", new_text: "Day 2 summary.\n\nDay 3 summary." }],
        })
      ).status,
    ).toBe(200);

    // Pure reader now sees `unread: 1` in `inbox`, while `Activity` (`include_read=true`) still excludes pure-pinned Docs.
    const inboxAfterEdit = (await api.inbox(reader)).body;
    expect(inboxAfterEdit.entries.find((e) => e.conversation.target === created.ref)).toMatchObject({ unread: 1 });
    expect(inboxAfterEdit.docs).toEqual({ needs_me: 0, needs_me_capped: false, has_unread: true });
    expect((await api.inbox(reader, "?include_read=true")).body.entries.some((e) => e.conversation.target === created.ref)).toBe(
      false,
    );

    // Reading v3 on `DocPage` clears the unread badge; Unpin and Re-pin preserve both read cursors.
    expect((await api.markDocRead(reader, created.ref, { version: 3, status: "working", comment_seq: 0 })).status).toBe(200);
    expect((await api.inbox(reader)).body.entries.find((e) => e.conversation.target === created.ref)).toBeUndefined();

    expect((await api.pin(reader, created.conversation_id, false)).body.pinned).toBe(false);
    expect((await api.pin(reader, created.ref, true)).body.pinned).toBe(true);
    const [docStateAfterRepin] = await database.db
      .select()
      .from(readStates)
      .where(and(eq(readStates.actorId, reader.id), eq(readStates.targetKind, "doc"), eq(readStates.targetId, created.id)));
    expect(docStateAfterRepin?.lastReadSeq).toBeGreaterThan(0);
  });

  it("keeps pinned Docs and their unread counts past both 200-item caps, and drops them when archived or private Home access is revoked", async () => {
    const reader = await database.db.transaction((tx) => createActor(tx, "human"));
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: `priv-${workspace.channelName}` }, [workspace.ownerId, reader.id]),
    );

    const pinnedPrivateDoc = (
      await api.createDoc(workspace.owner, {
        title: "Private daily report",
        home: `#${secret.name}`,
        content: "Issue 1.",
      })
    ).body.doc;
    const pinnedPublicDoc = (
      await api.createDoc(workspace.owner, {
        title: "Public release log",
        home: `#${workspace.channelName}`,
        content: "v1.",
      })
    ).body.doc;

    expect((await api.pin(reader, pinnedPrivateDoc.ref, true)).status).toBe(200);
    expect((await api.pin(reader, pinnedPublicDoc.ref, true)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 2));

    expect(
      (await api.editDoc(workspace.owner, pinnedPrivateDoc.ref, { edits: [{ old_text: "Issue 1.", new_text: "Issue 2." }] })).status,
    ).toBe(200);
    expect(
      (await api.editDoc(workspace.owner, pinnedPublicDoc.ref, { edits: [{ old_text: "v1.", new_text: "v2." }] })).status,
    ).toBe(200);

    // Push both pinned Docs outside the newest-200 `GET /api/docs` window AND outside the newest-200 `GET /api/inbox` window.
    await new Promise((resolve) => setTimeout(resolve, 2));
    await seedNewerDocs(database.db, workspace.ownerId, 202);
    await seedUnreadTasks(database.db, reader.id, workspace.agentId, 202);

    const listedDocs = (await api.docs(reader)).body.docs;
    expect(listedDocs.length).toBe(202); // 200 newest + 2 older pinned Docs
    expect(listedDocs.find((d) => d.ref === pinnedPrivateDoc.ref)?.pinned_at).not.toBeNull();
    expect(listedDocs.find((d) => d.ref === pinnedPublicDoc.ref)?.pinned_at).not.toBeNull();

    const inboxOverflow = (await api.inbox(reader)).body;
    expect(inboxOverflow.entries.find((e) => e.conversation.target === pinnedPrivateDoc.ref)).toMatchObject({ unread: 1 });
    expect(inboxOverflow.entries.find((e) => e.conversation.target === pinnedPublicDoc.ref)).toMatchObject({ unread: 1 });

    // 1) Revoking `reader` from the private Home notifies `reader` and drops `pinnedPrivateDoc` from both lists.
    changedFor.length = 0;
    docChangedFor.length = 0;
    const revokeRes = await api.call(
      workspace.owner.token,
      "DELETE",
      `/api/channels/${encodeURIComponent(secret.name!)}/members/${encodeURIComponent(reader.handle)}`,
    );
    expect(revokeRes.status).toBe(200);
    expect(changedFor).toContain(reader.id);
    expect(docChangedFor).toContain(reader.id);

    expect((await api.docs(reader)).body.docs.some((d) => d.ref === pinnedPrivateDoc.ref)).toBe(false);
    expect((await api.inbox(reader)).body.entries.some((e) => e.conversation.target === pinnedPrivateDoc.ref)).toBe(false);
    expect((await api.pin(reader, pinnedPrivateDoc.ref, true)).status).toBe(404);

    // 2) Archiving `pinnedPublicDoc` clears its `pinned_at`, drops it past the 200-Doc cap and from `inbox`, and refuses pinning.
    await database.db.update(docs).set({ status: "archived" }).where(eq(docs.id, pinnedPublicDoc.id));
    expect((await api.docs(reader)).body.docs.some((d) => d.ref === pinnedPublicDoc.ref)).toBe(false);
    expect((await api.doc(reader, pinnedPublicDoc.ref)).body.doc.pinned_at).toBeNull();
    expect((await api.inbox(reader)).body.entries.some((e) => e.conversation.target === pinnedPublicDoc.ref)).toBe(false);
    expect((await api.pin(reader, pinnedPublicDoc.ref, true)).status).toBe(400);
  });

  it("pins and unpins agent and human DMs lazily on first pin, keeps uncreated DM unpins 404, preserves cursors, and isolates per actor", async () => {
    const alice = await database.db.transaction((tx) => createActor(tx, "human"));

    // Unpinning a never-messaged agent returns 404 without creating a DM row.
    expect((await api.pin(workspace.owner, `@${workspace.agent.handle}`, false)).status).toBe(404);
    expect(await database.db.select().from(conversations).where(eq(conversations.kind, "dm"))).toEqual([]);
    expect(actorsChangedFor).toEqual([]);
    expect(inboxChangedFor).toEqual([]);

    // Pinning a never-messaged agent lazily creates the DM row, notifies only the caller, and does not add an empty DM to inbox.
    const pinnedAgent = await api.pin(workspace.owner, `@${workspace.agent.handle}`, true);
    expect(pinnedAgent.status, JSON.stringify(pinnedAgent.body)).toBe(200);
    expect(pinnedAgent.body).toMatchObject({
      id: expect.any(String),
      target: `@${workspace.agent.handle}`,
      pinned: true,
      pinned_at: expect.any(String),
    });
    expect(actorsChangedFor).toEqual([workspace.ownerId]);
    expect(inboxChangedFor).toEqual([workspace.ownerId]);
    expect(changedFor).toEqual([]);
    expect(docChangedFor).toEqual([]);
    expect((await api.inbox(workspace.owner)).body.entries.some((e) => e.conversation.id === pinnedAgent.body.id)).toBe(false);

    // Pinning another human DM works identically; self-DM is refused with 400; non-member pinning a DM UUID is 404.
    const pinnedAlice = await api.pin(workspace.owner, `@${alice.handle}`, true);
    expect(pinnedAlice.status, JSON.stringify(pinnedAlice.body)).toBe(200);
    expect(pinnedAlice.body).toMatchObject({
      target: `@${alice.handle}`,
      pinned: true,
      pinned_at: expect.any(String),
    });
    expect((await api.pin(workspace.owner, `@${workspace.owner.handle}`, true)).status).toBe(400);
    expect((await api.pin(alice, pinnedAgent.body.id, true)).status).toBe(404);

    // `GET /api/actors` exposes `pinned_at` only to the caller; `GET /api/actors?target=...` omits it.
    const ownerActors = (await api.actors(workspace.owner)).body.actors;
    expect(ownerActors.find((a) => a.id === workspace.agentId)?.pinned_at).toBe(pinnedAgent.body.pinned_at);
    expect(ownerActors.find((a) => a.id === alice.id)?.pinned_at).toBe(pinnedAlice.body.pinned_at);
    expect(ownerActors.find((a) => a.id === workspace.ownerId)?.pinned_at).toBeNull();

    const agentActors = (await api.actors(workspace.agent)).body.actors;
    expect(agentActors.find((a) => a.id === workspace.ownerId)?.pinned_at).toBeNull();
    const channelActors = (await api.actors(workspace.owner, `#${workspace.channelName}`)).body.actors;
    expect(channelActors.find((a) => a.id === workspace.agentId)?.pinned_at).toBeUndefined();

    // Repeating `pinned: true` preserves the original `pinned_at` timestamp.
    const earlier = new Date(Date.now() - 10_000);
    await database.db
      .update(readStates)
      .set({ pinnedAt: earlier, lastReadSeq: 4, lastDeliveredSeq: 2 })
      .where(
        and(
          eq(readStates.actorId, workspace.ownerId),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, pinnedAgent.body.id),
        ),
      );
    const repeatPin = await api.pin(workspace.owner, `@${workspace.agent.handle}`, true);
    expect(repeatPin.status).toBe(200);
    expect(repeatPin.body.pinned_at).toBe(earlier.toISOString());

    // Unpinning clears `pinned_at`, preserves read/delivered cursors & following, notifies caller, and repeating unpin returns 200.
    actorsChangedFor.length = 0;
    inboxChangedFor.length = 0;
    const unpinned = await api.pin(workspace.owner, `@${workspace.agent.handle}`, false);
    expect(unpinned.status).toBe(200);
    expect(unpinned.body).toEqual({
      id: pinnedAgent.body.id,
      target: `@${workspace.agent.handle}`,
      pinned: false,
      pinned_at: null,
    });
    expect(actorsChangedFor).toEqual([workspace.ownerId]);
    expect(inboxChangedFor).toEqual([workspace.ownerId]);

    const [stateAfterUnpin] = await database.db
      .select()
      .from(readStates)
      .where(
        and(
          eq(readStates.actorId, workspace.ownerId),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, pinnedAgent.body.id),
        ),
      );
    expect(stateAfterUnpin).toMatchObject({
      lastReadSeq: 4,
      lastDeliveredSeq: 2,
      following: true,
      pinnedAt: null,
    });

    const repeatUnpin = await api.pin(workspace.owner, `@${workspace.agent.handle}`, false);
    expect(repeatUnpin.status).toBe(200);
    expect(repeatUnpin.body).toEqual({
      id: pinnedAgent.body.id,
      target: `@${workspace.agent.handle}`,
      pinned: false,
      pinned_at: null,
    });
  });

  it("lists what needs the reader past the 200-entry inbox cap, so the count of what waits on them misses none (T-1186)", async () => {
    const reader = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "human");
      await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: made.id });
      return made;
    });
    await api.send(workspace.agent, `@${reader.handle}`, "Ping from before the 200-item burst");
    await api.send(workspace.agent, `#${workspace.channelName}`, `@${reader.handle} and a mention, also older`);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await seedUnreadTasks(database.db, reader.id, workspace.agentId, 202);

    const inbox = (await api.inbox(reader)).body;
    expect(inbox.entries.filter((e) => e.needs_me === true).map((e) => e.conversation.target).toSorted()).toEqual(
      [`#${workspace.channelName}`, `@${workspace.agent.handle}`].toSorted(),
    );
    // 202 Tasks with unread chat need nobody: the count is the direct message and the mention.
    expect(inboxAttentionCount(inbox)).toBe(2);
  });

  it("includes unread pinned DMs past the 200-entry inbox cap and emits inbox:updated on pin and unpin", async () => {
    const reader = await database.db.transaction((tx) => createActor(tx, "human"));
    const ping = (await api.send(workspace.agent, `@${reader.handle}`, "Ping from before the 200-item burst")).body.message!;
    // Put off, it is only unread: a DM that needs the reader is listed past the cap anyway (T-1186).
    await database.db.insert(readStates).values({
      actorId: reader.id, targetKind: "conv", targetId: ping.conversation_id, following: true,
      laterUntil: new Date(Date.now() + 3_600_000), laterSeq: ping.conv_seq,
    }).onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { laterUntil: new Date(Date.now() + 3_600_000), laterSeq: ping.conv_seq },
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await seedUnreadTasks(database.db, reader.id, workspace.agentId, 202);

    // Before pinning: the older unread DM is pushed past the newest-200 inbox cap.
    expect((await api.inbox(reader)).body.entries.some((e) => e.conversation.target === `@${workspace.agent.handle}`)).toBe(
      false,
    );

    // Pinning notifies `reader`'s actors + inbox so other devices immediately refetch and show the overflow unread DM.
    actorsChangedFor.length = 0;
    inboxChangedFor.length = 0;
    const pinned = await api.pin(reader, `@${workspace.agent.handle}`, true);
    expect(pinned.status).toBe(200);
    expect(actorsChangedFor).toEqual([reader.id]);
    expect(inboxChangedFor).toEqual([reader.id]);

    const inboxAfterPin = (await api.inbox(reader)).body;
    expect(inboxAfterPin.entries.find((e) => e.conversation.target === `@${workspace.agent.handle}`)).toMatchObject({
      unread: 1,
    });

    // Unpinning notifies `reader`'s actors + inbox again and drops the overflow DM back out of the capped slice.
    actorsChangedFor.length = 0;
    inboxChangedFor.length = 0;
    const unpinned = await api.pin(reader, `@${workspace.agent.handle}`, false);
    expect(unpinned.status).toBe(200);
    expect(actorsChangedFor).toEqual([reader.id]);
    expect(inboxChangedFor).toEqual([reader.id]);
    expect((await api.inbox(reader)).body.entries.some((e) => e.conversation.target === `@${workspace.agent.handle}`)).toBe(
      false,
    );
  });
});
