import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { conversations, docs } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { guideSnapshotFor } from "./guides.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
let channel: string;
/** The channels whose viewers were told to read the list again. */
let told: string[];

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, onChannelArchivedChanged: (id) => told.push(id) }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  told = [];
  workspace = await database.db.transaction(seedWorkspace);
  channel = `#${workspace.channelName}`;
});

const written = async (body: Record<string, unknown> = {}, as: { token: string } = workspace.owner) => {
  const created = await api.createDoc(as, { title: "How we work here", content: "# Rules\n\n- Open a PR when done.\n", ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.doc;
};

const snapshotFor = (conversationId: string, agentId = workspace.agentId) => guideSnapshotFor(database.db, agentId, conversationId);

describe("binding a guide to a channel", () => {
  it("tells the pages that are open, since a guide is no longer saved by itself (T-2148)", async () => {
    const doc = await written();
    for (const guide of [doc.ref, doc.ref, null, null]) expect((await api.setGuide(workspace.owner, channel, guide)).status).toBe(200);
    // Once for each change.
    expect(told).toEqual([workspace.channelId, workspace.channelId]);
  });

  it("is for owners, and shows the guide to whoever sees the channel", async () => {
    const doc = await written({ home: channel });

    expect((await api.setGuide(workspace.agent, channel, doc.ref)).status).toBe(403);
    const bound = await api.setGuide(workspace.owner, channel, doc.ref);

    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    expect(bound.body).toStrictEqual({ channel, guide: { doc: doc.ref, title: "How we work here", version: 1 } });
    const listed = (await api.channels(workspace.agent)).body.channels.find((each) => each.id === workspace.channelId);
    expect(listed?.guide).toStrictEqual({ doc: doc.ref, title: "How we work here", version: 1 });

    expect((await api.setGuide(workspace.owner, channel, null)).body).toStrictEqual({ channel, guide: null });
    expect((await api.channels(workspace.agent)).body.channels.find((each) => each.id === workspace.channelId)?.guide).toBeNull();
  });

  it("takes a Doc everybody sees, or one kept in the channel, and no other", async () => {
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const elsewhere = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    const kept = await written({ home: `#${secret.name}` });

    const refused = await api.setGuide(workspace.owner, channel, kept.ref);
    expect(refused.status).toBe(400);
    expect(refused.error?.message).toContain(`${kept.ref} is kept in #${secret.name}, which not everyone in ${channel} sees`);
    // A private channel may have a Doc kept in itself.
    expect((await api.setGuide(workspace.owner, `#${secret.name}`, kept.ref)).status).toBe(200);
    expect((await api.setGuide(workspace.owner, channel, (await written({ home: null })).ref)).status).toBe(200);
    expect((await api.setGuide(workspace.owner, channel, (await written({ home: `#${elsewhere.name}` })).ref)).status).toBe(200);
    expect((await api.setGuide(workspace.owner, channel, "D-99999")).status).toBe(404);

    const archived = await written({ home: channel });
    await database.db.update(docs).set({ status: "archived" }).where(eq(docs.id, archived.id));
    expect((await api.setGuide(workspace.owner, channel, archived.ref)).error?.message).toContain("is archived");
  });

  it("is hidden from whoever cannot see the Doc any more, and is then given to no session of theirs", async () => {
    const doc = await written({ home: null });
    await api.setGuide(workspace.owner, channel, doc.ref);
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    // Kept now where only the owner sees it, as no request could make it.
    await database.db.update(conversations).set({ parentConversationId: secret.id }).where(eq(conversations.id, doc.conversation_id));

    const forAgent = (await api.channels(workspace.agent)).body.channels.find((each) => each.id === workspace.channelId);
    const forOwner = (await api.channels(workspace.owner)).body.channels.find((each) => each.id === workspace.channelId);

    expect(forAgent?.guide).toBeNull();
    expect(forOwner?.guide?.doc).toBe(doc.ref);
    expect(await snapshotFor(workspace.channelId)).toBeNull();
  });
});

describe("the guide a session is to know", () => {
  let doc: Awaited<ReturnType<typeof written>>;
  beforeEach(async () => {
    doc = await written({ home: channel });
    await api.setGuide(workspace.owner, channel, doc.ref);
  });

  it("is the channel's, whole and as of its current version, in the channel and in its threads, Tasks and Docs", async () => {
    await api.editDoc(workspace.owner, doc.ref, { edits: [{ old_text: "- Open a PR when done.", new_text: "- Open a PR when done.\n- Never merge." }] });
    const root = await api.send(workspace.owner, channel, { content: "a topic", force: true });
    const thread = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: workspace.channelId, parentMessageId: root.body.message.id }),
    );
    const task = (await api.createTask(workspace.owner, { title: "Fix it", home: channel })).body.task;
    const other = await written({ home: channel });

    const expected = {
      channel,
      doc: doc.ref,
      doc_id: doc.id,
      version: 2,
      content: "# Rules\n\n- Open a PR when done.\n- Never merge.\n",
    };
    for (const where of [workspace.channelId, thread.id, task.workroom_conversation_id, other.conversation_id, doc.conversation_id]) {
      expect(await snapshotFor(where)).toStrictEqual(expected);
    }
  });

  it("is none in a direct conversation, in what is kept there, and in a channel with no guide", async () => {
    const dm = (await api.send(workspace.owner, `@${workspace.agent.handle}`, { content: "hi", force: true })).body.message.conversation_id;
    const task = (await api.createTask(workspace.owner, { title: "Private", home: `@${workspace.agent.handle}` })).body.task;
    const unguided = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]));

    expect(await snapshotFor(dm)).toBeNull();
    expect(await snapshotFor(task.workroom_conversation_id)).toBeNull();
    expect(await snapshotFor(unguided.id)).toBeNull();
  });

  it("is none once the Doc is archived", async () => {
    await database.db.update(docs).set({ status: "archived" }).where(eq(docs.id, doc.id));

    expect(await snapshotFor(workspace.channelId)).toBeNull();
  });

  it("comes with every delivery, beside its text and not in it", async () => {
    await api.send(workspace.owner, channel, { content: `@${workspace.agent.handle} what now?`, force: true });

    const delivery = await composeDelivery(database.db, { id: workspace.agentId, handle: workspace.agent.handle }, workspace.channelId, {
      wakeDepthLimit: 4,
      firstOfRun: true,
    });

    expect(delivery?.guide).toMatchObject({ doc: doc.ref, version: 1 });
    expect(delivery?.text).not.toContain("Open a PR when done");
  });
});
