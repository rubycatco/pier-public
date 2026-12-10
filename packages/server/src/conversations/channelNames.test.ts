import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RenameChannelResponse } from "@pier/shared/protocol";

import { createAgent, createChannel, serverCommand } from "../admin.ts";
import type { Database } from "../db/client.ts";
import { conversationMembers, conversations, messages } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { clearPublicationPreflightCache, runPublicationPreflight } from "../docs/publicPreflight.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findNeeds } from "../runs/wake.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
let name: string;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  name = workspace.channelName;
});

let counter = 0;
const fresh = (stem: string): string => `${stem}-${(counter += 1)}-${Date.now() % 100000}`;

const rename = (channel: string, to: string, as: { token: string } = workspace.owner) =>
  api.call<RenameChannelResponse>(as.token, "PATCH", `/api/channels/${encodeURIComponent(channel)}`, { body: { name: to } });

const row = async (id: string) => {
  const [found] = await database.db
    .select({ name: conversations.name, formerNames: conversations.formerNames })
    .from(conversations)
    .where(eq(conversations.id, id));
  return found;
};

describe("renaming a channel", () => {
  it("is for owners, records it in the channel, and lists the channel by its new name", async () => {
    const to = fresh("renamed");
    const refused = await rename(name, to, workspace.agent);
    expect(refused.status).toBe(403);

    const renamed = await rename(`#${name}`, `#${to}`);
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toStrictEqual({ channel: { name: to, private: false, former_names: [name] } });

    const read = await api.read(workspace.agent, `#${to}`);
    expect(read.body.conversation).toMatchObject({ id: workspace.channelId, name: to, target: `#${to}` });
    const event = read.body.messages.at(-1);
    expect(event).toMatchObject({ kind: "event", content: `renamed #${name} to #${to}`, sender_id: workspace.ownerId, mentions: [] });
    const [stored] = await database.db.select().from(messages).where(eq(messages.id, event?.id ?? ""));
    // News to whoever is in it, as other events in a channel that count are; never a reason to read on before speaking.
    expect(stored).toMatchObject({ countsUnread: true, breaksFreshness: false, wakeDepth: 0 });

    const listed = (await api.channels(workspace.agent)).body.channels.find((each) => each.id === workspace.channelId);
    expect(listed).toMatchObject({ name: to, target: `#${to}`, former_names: [name] });
  });

  it("keeps the old name naming the same channel and its threads, for reading, sending, watching and members", async () => {
    const first = await api.send(workspace.owner, `#${name}`, "before the rename");
    expect(first.status).toBe(201);
    const seq = first.body.message.conv_seq;
    expect((await api.send(workspace.agent, `#${name}:${seq}`, "a reply before")).status).toBe(201);
    const to = fresh("renamed");
    expect((await rename(name, to)).status).toBe(200);

    const byOld = await api.read(workspace.agent, `#${name}`);
    expect(byOld.status).toBe(200);
    expect(byOld.body.conversation).toMatchObject({ id: workspace.channelId, target: `#${to}` });
    const sent = await api.send(workspace.agent, `#${name}`, "after, by the old name");
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.conversation_id).toBe(workspace.channelId);

    const threadByOld = await api.read(workspace.agent, `#${name}:${seq}`);
    const threadByNew = await api.read(workspace.agent, `#${to}:${seq}`);
    expect(threadByOld.status).toBe(200);
    expect(threadByOld.body.conversation.id).toBe(threadByNew.body.conversation.id);
    expect(threadByOld.body.conversation.target).toBe(`#${to}:${seq}`);
    expect((await api.send(workspace.owner, `#${name}:${seq}`, "a reply by the old name")).body.message.conversation_id).toBe(
      threadByNew.body.conversation.id,
    );

    expect((await api.watch(workspace.owner, `#${name}`, true, workspace.agent.handle)).status).toBe(200);
    const members = await api.call<{ members: { handle: string }[] }>(workspace.agent.token, "GET", `/api/channels/${name}/members`);
    expect(members.status).toBe(200);
    expect(members.body.members.map((member) => member.handle).toSorted()).toStrictEqual(
      [workspace.owner.handle, workspace.agent.handle].toSorted(),
    );
    expect((await api.setGuide(workspace.owner, `#${name}`, null)).body).toStrictEqual({ channel: `#${to}`, guide: null });
  });

  it("wakes nobody, not even an agent that watches the channel", async () => {
    expect((await api.watch(workspace.owner, `#${name}`, true, workspace.agent.handle)).status).toBe(200);
    expect((await rename(name, fresh("quiet"))).status).toBe(200);
    const mine = async () => (await findNeeds(database.db, 4)).filter((need) => need.agentId === workspace.agentId);
    expect(await mine()).toStrictEqual([]);

    // What would: a person's new message there.
    await api.send(workspace.owner, `#${name}`, "a new topic");
    expect((await mine()).map((need) => need.conversationId)).toStrictEqual([workspace.channelId]);
  });

  it("refuses a bad name, the same name, and a name another open channel has or had", async () => {
    expect((await rename(name, "Not A Name")).status).toBe(400);
    expect((await rename(name, name)).error?.message).toContain("is already called that");
    expect((await rename(fresh("nothing"), fresh("x"))).error?.message).toContain("No channel named");

    const other = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    expect((await rename(name, other.name ?? "")).error?.message).toBe(`#${other.name} already exists.`);

    const to = fresh("moved");
    expect((await rename(other.name ?? "", to)).status).toBe(200);
    // The other channel's former name still names it: nobody else may have it.
    const taken = await rename(name, other.name ?? "");
    expect(taken.status).toBe(400);
    expect(taken.error?.message).toContain(`#${other.name} is a former name of #${to}`);
    const created = await api.call(workspace.owner.token, "POST", "/api/channels", { body: { name: other.name, private: false } });
    expect(created.error?.message).toContain(`#${other.name} is a former name of #${to}`);
  });

  it("says only that a name is taken when the channel that had it is private and hidden from the owner", async () => {
    const someone = await database.db.transaction((tx) => createActor(tx, "human"));
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [someone.id]));
    const to = fresh("hidden");
    await database.db.transaction(async (tx) => {
      await tx
        .update(conversations)
        .set({ name: to, formerNames: [hidden.name ?? ""] })
        .where(eq(conversations.id, hidden.id));
    });

    const taken = await rename(name, hidden.name ?? "");
    expect(taken.error?.message).toBe(`The name #${hidden.name} is taken. Pick another.`);
    expect(taken.error?.message).not.toContain(to);
  });

  it("takes a name back that the channel had, and records each rename once", async () => {
    const to = fresh("away");
    expect((await rename(name, to)).status).toBe(200);
    const back = await rename(to, name);
    expect(back.body).toStrictEqual({ channel: { name, private: false, former_names: [to] } });
    expect(await row(workspace.channelId)).toStrictEqual({ name, formerNames: [to] });

    const events = (await api.read(workspace.owner, `#${to}`)).body.messages.filter((message) => message.kind === "event");
    expect(events.map((message) => message.content)).toStrictEqual([`renamed #${name} to #${to}`, `renamed #${to} to #${name}`]);
  });

  it("gives every name back when the channel is archived", async () => {
    const to = fresh("archived");
    expect((await rename(name, to)).status).toBe(200);
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, workspace.channelId));

    expect((await api.read(workspace.agent, `#${name}`)).status).toBe(404);
    const again = await api.call(workspace.owner.token, "POST", "/api/channels", { body: { name, private: false } });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });

  it("hides a private channel's old name from whoever is not in it, as if there were none", async () => {
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const outsider = await database.db.transaction((tx) => createActor(tx, "agent"));
    const to = fresh("secret");
    expect((await rename(secret.name ?? "", to)).body.channel).toMatchObject({ private: true });

    const never = fresh("never");
    const nowhere = await api.read(outsider, `#${never}`);
    const old = await api.read(outsider, `#${secret.name}`);
    expect(old.status).toBe(nowhere.status);
    expect(old.error?.code).toBe(nowhere.error?.code);
    expect(old.error?.message).toBe(nowhere.error?.message.replace(never, secret.name ?? ""));
    expect((await api.read(workspace.owner, `#${secret.name}`)).status).toBe(200);
  });

  it("puts a new agent in #general after it was renamed, once when it is named by both names", async () => {
    await database.db.transaction((tx) => createChannel(tx, serverCommand, { name: "general", private: false, members: [] }));
    const [general] = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.name, "general"));
    const to = fresh("lobby");
    expect((await rename("general", to)).status).toBe(200);

    const byDefault = await database.db.transaction((tx) => createAgent(tx, serverCommand, { handle: fresh("newcomer"), runtime: "claude", runner: `laptop-${workspace.owner.handle}` }));
    expect(byDefault.channels).toStrictEqual([to]);
    const byBoth = await database.db.transaction((tx) =>
      createAgent(tx, serverCommand, { handle: fresh("twice"), runtime: "claude", runner: `laptop-${workspace.owner.handle}`, channels: ["general", to] }),
    );
    expect(byBoth.channels).toStrictEqual([to]);
    const joined = await database.db.select().from(conversationMembers).where(eq(conversationMembers.conversationId, general?.id ?? ""));
    expect(joined.filter((member) => member.role !== "admin")).toHaveLength(2);
    // Out of the way of other tests.
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, general?.id ?? ""));
  });

  it("flags a private channel's old name in a public edition, as its name is", async () => {
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    expect((await rename(secret.name ?? "", fresh("hush"))).status).toBe(200);
    clearPublicationPreflightCache();

    const preflight = await runPublicationPreflight(database.db, {
      actorId: workspace.ownerId,
      title: "Notes",
      content: `We talked about it in #${secret.name}.\n`,
      byline: null,
      sourceHomeKind: "channel",
      coalesce: false,
    });
    expect(preflight.findings.some((finding) => finding.rule === "private_reference" && finding.excerpt === `#${secret.name}`)).toBe(true);
  });
});
