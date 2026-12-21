/**
 * How far an agent has been shown a Doc's versions, apart from the comments it has fetched (T-1259): its channel's
 * guide given to a turn that ended well, or `pier doc show`, clears the Doc's version and status events from its inbox
 * up to what it was shown, and nothing else; an edit over comments it has not fetched is still refused.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SEEN_DOC_STATUS_HEADER, SEEN_DOC_VERSION_HEADER, type DocDto } from "@pier/shared/protocol";

import { follow } from "../conversations/readState.ts";
import type { Database } from "../db/client.ts";
import type { PendingDelivery } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries, addPending, pendingOf, splitPending } from "../runs/runLifecycle.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
let channel: string;
let doc: DocDto;
let text: string;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  channel = `#${workspace.channelName}`;
  text = "Rule 1.";
  const created = await api.createDoc(workspace.owner, { title: "Rules", content: `# Rules\n\n${text}\n`, home: channel });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  doc = created.body.doc;
  expect((await api.setGuide(workspace.owner, channel, doc.ref)).status).toBe(200);
  // As an agent that once edited or commented on the guide: it follows the Doc's conversation.
  await database.db.transaction((tx) => follow(tx, [workspace.agentId], doc.conversation_id));
});

const agent = () => ({ id: workspace.agentId, handle: workspace.agent.handle });

/** The owner writes the next version of the guide. */
async function edit(): Promise<void> {
  const next = `Rule ${Number(/\d+/.exec(text)?.[0]) + 1}.`;
  const edited = await api.editDoc(workspace.owner, doc.ref, { edits: [{ old_text: text, new_text: next }] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  text = next;
}

/** A delivery in the channel, which comes with the guide as it stands now. */
async function deliver(): Promise<PendingDelivery> {
  await api.send(workspace.owner, channel, { content: `@${workspace.agent.handle} go on`, force: true });
  const delivery = await composeDelivery(database.db, agent(), workspace.channelId, { wakeDepthLimit: 4, firstOfRun: true });
  if (delivery === undefined) throw new Error("Nothing was delivered.");
  return pendingOf(delivery);
}

const acknowledge = (pending: PendingDelivery, markRead = true) =>
  database.db.transaction((tx) => acknowledgeDeliveries(tx, workspace.agentId, { [workspace.channelId]: pending }, { markRead }));

/** How many messages of the Doc's conversation the agent's inbox counts unread: all of it, as `pier inbox --all` lists (T-1262). */
async function unread(): Promise<number> {
  const inbox = await api.inbox(workspace.agent, "?all=true");
  expect(inbox.status).toBe(200);
  return inbox.body.entries.find((entry) => entry.conversation.target === doc.ref)?.unread ?? 0;
}

const settle = async () => {
  const settled = await api.updateDoc(workspace.owner, doc.ref, { status: "settled" });
  expect(settled.status, JSON.stringify(settled.body)).toBe(200);
};

describe("an agent shown its channel's guide", () => {
  it("has its versions up to the one given no longer unread once the turn ends well, but comments and talk still are", async () => {
    await edit();
    await edit();
    expect(await unread()).toBe(2);

    // A comment between two versions: it stays unread, and the versions after it are cleared all the same.
    expect((await api.comment(workspace.owner, doc.ref, { body: "Whole Doc: shorter, please." })).status).toBe(201);
    await edit();
    await api.send(workspace.owner, doc.ref, { content: "Rule 4 is new.", force: true });
    expect(await unread()).toBe(5);

    const pending = await deliver();
    expect(pending.guides).toEqual([{ delivery: pending.delivered, doc: { id: doc.id, through: expect.any(Number) } }]);
    await acknowledge(pending);

    expect(await unread()).toBe(2);
  });

  it("is not counted as shown it when the turn did not end well", async () => {
    await edit();
    await acknowledge(await deliver(), false);

    expect(await unread()).toBe(1);
  });

  it("counts as shown only the version the delivery held, not its settling made before the turn ended", async () => {
    await edit();
    const pending = await deliver();
    await settle();
    expect(await unread()).toBe(2);

    await acknowledge(pending);

    expect(await unread()).toBe(1);
  });

  it("counts as shown, of two deliveries to one turn, only the one the turn was given", async () => {
    await edit();
    const first = await deliver();
    await edit();
    const second = await deliver();
    const both = addPending(first, second);
    expect(both.guides?.map((guide) => guide.delivery)).toEqual([first.delivered, second.delivered]);

    await acknowledge(splitPending({ [workspace.channelId]: both }, first.delivered).given[workspace.channelId]!);
    expect(await unread()).toBe(1);

    await acknowledge(both);
    expect(await unread()).toBe(0);
  });

  it("counts as shown nothing when the last delivery the turn was given held no guide", async () => {
    await edit();
    const bound = await deliver();
    expect((await api.setGuide(workspace.owner, channel, null)).status).toBe(200);
    const unbound = await deliver();
    expect(unbound.guides).toEqual([{ delivery: unbound.delivered, doc: null }]);

    await acknowledge(addPending(bound, unbound));

    expect(await unread()).toBe(1);
  });

  it("still may not edit over a comment it has not fetched, though it read the conversation and was given the guide", async () => {
    expect((await api.comment(workspace.owner, doc.ref, { body: "Whole Doc: keep it short." })).status).toBe(201);
    expect((await api.read(workspace.agent, doc.ref)).status).toBe(200);
    await edit();
    await acknowledge(await deliver());
    expect(await unread()).toBe(0);

    const refused = await api.editDoc(workspace.agent, doc.ref, { edits: [{ old_text: text, new_text: "Rule 9." }] });
    expect([refused.status, refused.error?.code]).toEqual([409, "UNREAD_COMMENTS"]);
    expect((await api.comments(workspace.agent, doc.ref)).status).toBe(200);
    expect((await api.editDoc(workspace.agent, doc.ref, { edits: [{ old_text: text, new_text: "Rule 9." }] })).status).toBe(200);
  });
});

/** As `pier doc show` fetches the comments of the whole Doc it shows. */
const shown = (version: number, status: string) =>
  api.comments(workspace.agent, doc.ref, "", { [SEEN_DOC_VERSION_HEADER]: String(version), [SEEN_DOC_STATUS_HEADER]: status });

describe("an agent shown a whole Doc by pier doc show", () => {
  it("has its versions and status up to what it was shown no longer unread", async () => {
    await edit();
    await edit();
    await settle();
    expect(await unread()).toBe(3);

    expect((await shown(2, "working")).status).toBe(200);
    expect(await unread()).toBe(2);

    // Shown before it was settled: the settling is news still.
    expect((await shown(3, "working")).status).toBe(200);
    expect(await unread()).toBe(1);

    expect((await shown(3, "settled")).status).toBe(200);
    expect(await unread()).toBe(0);
  });

  it("keeps them unread when only the comments were fetched, or peeked at", async () => {
    await edit();
    expect((await api.comments(workspace.agent, doc.ref)).status).toBe(200);
    expect((await api.comments(workspace.agent, doc.ref, "?peek=true", { [SEEN_DOC_VERSION_HEADER]: "2", [SEEN_DOC_STATUS_HEADER]: "working" })).status).toBe(
      200,
    );

    expect(await unread()).toBe(1);
  });
});
