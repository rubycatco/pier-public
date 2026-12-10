import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { RenameChannelResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { conversations, messages } from "../db/schema.ts";
import { createConversation, createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await server.drop();
});

const rename = (channel: string, to: string) =>
  api.call<RenameChannelResponse>(workspace.owner.token, "PATCH", `/api/channels/${encodeURIComponent(channel)}`, { body: { name: to } });
const create = (name: string) => api.call(workspace.owner.token, "POST", "/api/channels", { body: { name, private: false } });

describe("renaming channels at the same time", () => {
  it("gives a name to one channel only, whether it is asked for by renames or by creating one", async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
      const b = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
      const wanted = `wanted-${round}-${Date.now() % 100000}`;
      const results = await Promise.all([rename(a.name ?? "", wanted), rename(b.name ?? "", wanted), create(wanted)]);
      expect(results.filter((result) => result.status < 300), JSON.stringify(results.map((r) => r.body))).toHaveLength(1);

      // And an old name too: one of two channels may take the other's former name only while it is not one.
      const from = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
      const other = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
      const old = from.name ?? "";
      const raced = await Promise.all([rename(old, `${old}-new`), rename(other.name ?? "", old)]);
      const holders = await database.db
        .select({ name: conversations.name, formerNames: conversations.formerNames })
        .from(conversations)
        .where(eq(conversations.id, from.id));
      const otherNow = (await database.db.select({ name: conversations.name }).from(conversations).where(eq(conversations.id, other.id)))[0];
      const claimants = [holders[0]?.name === old || (holders[0]?.formerNames ?? []).includes(old), otherNow?.name === old];
      expect(claimants.filter(Boolean), JSON.stringify(raced.map((r) => r.body))).toHaveLength(1);
    }
  });

  it("records one event when the same rename back is asked twice at once", async () => {
    const channel = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    const name = channel.name ?? "";
    expect((await rename(name, `${name}-away`)).status).toBe(200);

    const results = await Promise.all([rename(`${name}-away`, name), rename(`${name}-away`, name)]);
    expect(results.map((result) => result.status).toSorted()).toStrictEqual([200, 400]);
    const events = await database.db
      .select({ content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, channel.id));
    expect(events.map((event) => event.content)).toStrictEqual([`renamed #${name} to #${name}-away`, `renamed #${name}-away to #${name}`]);
  });

  it("does not deadlock with messages sent there meanwhile, and keeps their sequence whole", async () => {
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]),
    );
    const name = channel.name ?? "";
    const sends = Array.from({ length: 12 }, (_, index) => api.send(workspace.owner, `#${name}`, `message ${index}`));
    const renames = [rename(name, `${name}-1`), rename(name, `${name}-2`)];
    const results = await Promise.all([...sends, ...renames]);
    expect(results.slice(0, 12).every((result) => result.status === 201), JSON.stringify(results.map((r) => r.body))).toBe(true);
    expect(results.slice(12).map((result) => result.status).toSorted()).toStrictEqual([200, 200]);

    const seqs = (await database.db.select({ seq: messages.convSeq }).from(messages).where(eq(messages.conversationId, channel.id)))
      .map((row) => row.seq)
      .toSorted((x, y) => x - y);
    expect(seqs).toStrictEqual(Array.from({ length: 14 }, (_, index) => index + 1));
    // Both old names, and the name now, name it.
    for (const target of [`#${name}`, `#${name}-1`, `#${name}-2`]) {
      expect((await api.read(workspace.owner, target)).body.conversation?.id).toBe(channel.id);
    }
  });
});
