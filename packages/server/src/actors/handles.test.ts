import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ActorDto, ActorsResponse, ManagedAgentsResponse, RefsResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { createActor, createPgliteDatabase, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { InvalidRequestError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { mentionedActorIds } from "../messages/sendMessage.ts";
import { renameAgent, runnerKeyOf } from "./handles.ts";

/** Renaming an agent (actors/handles.ts): the old handle still names it, and no one else may take it. */

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
/** A handle no test has used, sorting after every `agent-…` and `human-…` one when `late`. */
const fresh = (late = false): string => `${late ? "zz" : "aa"}-${randomUUID().slice(0, 8)}`;

let workspace: Workspace;
let owner: TestActor;
let agent: TestActor;
let other: TestActor;
beforeEach(async () => {
  workspace = await inTx(seedWorkspace);
  owner = workspace.owner;
  agent = workspace.agent;
  other = await inTx((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));
});

async function rename(from: string, to: string, by: TestActor = owner): Promise<{ status: number; message: string | undefined }> {
  const done = await api.call<ManagedAgentsResponse>(by.token, "PATCH", `/api/agents/${from}`, { body: { handle: to } });
  return { status: done.status, message: done.error?.message };
}

async function renamed(from: string, to: string): Promise<void> {
  expect(await rename(from, to)).toEqual({ status: 200, message: undefined });
}

const rowOf = async (id: string) =>
  (await database.db.select({ handle: actors.handle, formerHandles: actors.formerHandles, displayName: actors.displayName, avatarSeed: actors.avatarSeed }).from(actors).where(eq(actors.id, id)))[0];

async function say(actor: TestActor, target: string, content: string) {
  const sent = await api.send(actor, target, { content, force: true });
  expect([sent.status, sent.error?.message], `sending "${content}" to ${target}`).toEqual([201, undefined]);
  return sent.body.message;
}

async function listed(caller: TestActor, handle: string): Promise<ActorDto | undefined> {
  const response = await api.call<ActorsResponse>(caller.token, "GET", "/api/actors");
  return response.body.actors.find((actor) => actor.handle === handle);
}

describe("renaming an agent", () => {
  it("gives it the new handle, keeps the old one, and its display name when that was the old handle", async () => {
    const to = fresh();
    await renamed(agent.handle, to);

    // No avatar seed is made up for it: the page draws it from its first handle, as before.
    expect(await rowOf(agent.id)).toEqual({ handle: to, formerHandles: [agent.handle], displayName: to, avatarSeed: null });
    expect(await listed(owner, to)).toMatchObject({ id: agent.id, handle: to, former_handles: [agent.handle] });
    expect(await listed(owner, agent.handle)).toBeUndefined();
  });

  it("keeps an avatar seed and a display name of their own", async () => {
    await database.db.update(actors).set({ displayName: "Scout the Second", avatarSeed: "harbour" }).where(eq(actors.id, agent.id));
    await renamed(agent.handle, fresh());

    expect(await rowOf(agent.id)).toMatchObject({ displayName: "Scout the Second", avatarSeed: "harbour" });
  });

  it("is for owners only, and for agents only", async () => {
    expect((await rename(agent.handle, fresh(), other)).status).toBe(403);
    expect((await rename(owner.handle, fresh())).status).toBe(404);
  });

  it("refuses a handle that is not one", async () => {
    expect((await rename(agent.handle, "Not A Handle")).status).toBe(400);
  });

  it("is set with a portrait and a description in one Save, and both are set again by the old handle", async () => {
    const to = fresh();
    const saved = await api.call<ManagedAgentsResponse>(owner.token, "PATCH", `/api/agents/${agent.handle}`, {
      body: { handle: to, avatar_seed: "pier:bell", description: "Looks things up" },
    });
    expect([saved.status, saved.error?.message]).toEqual([200, undefined]);
    expect(await rowOf(agent.id)).toMatchObject({ handle: to, avatarSeed: "pier:bell" });

    const again = await api.call<ManagedAgentsResponse>(owner.token, "PATCH", `/api/agents/${agent.handle}`, {
      body: { avatar_seed: null, description: "Finds things" },
    });
    expect([again.status, again.error?.message]).toEqual([200, undefined]);
    expect(await rowOf(agent.id)).toMatchObject({ handle: to, avatarSeed: null });
    expect(await listed(owner, to)).toMatchObject({ description: "Finds things" });
    const own = await api.call(agent.token, "PUT", `/api/agents/${agent.handle}/description`, { body: { description: "Mine" } });
    expect([own.status, own.error?.message]).toEqual([200, undefined]);
  });
});

describe("the old handle", () => {
  it("is mentioned as the agent: a message naming both reaches it once", async () => {
    const old = agent.handle;
    const to = fresh();
    await renamed(old, to);

    const message = await say(owner, `#${workspace.channelName}`, `@${old} and @${to}, look`);
    expect(message.mentions).toEqual([agent.id]);
    expect(await inTx((tx) => mentionedActorIds(tx, workspace.channelId, `@${old}`))).toEqual([agent.id]);
  });

  it("reaches the same direct conversation, as @old and dm:a+old:n, from both sides", async () => {
    const old = agent.handle;
    const first = await say(owner, `@${old}`, "before");
    const to = fresh(true);
    await renamed(old, to);

    // Written to the old handle and the new one: one conversation.
    const again = await say(owner, `@${old}`, "after, to the old handle");
    const third = await say(owner, `@${to}`, "after, to the new one");
    expect(new Set([first.conversation_id, again.conversation_id, third.conversation_id]).size).toBe(1);

    // Its address as written before the rename, with the pair in the order the old handles sorted in.
    const written = `dm:${[owner.handle, old].toSorted().join("+")}:1`;
    for (const reader of [owner, agent]) {
      const found = await api.call<RefsResponse>(reader.token, "GET", `/api/refs?${new URLSearchParams({ ref: written })}`);
      expect([found.status, found.error?.message, found.body.message?.id], `${written} read by ${reader === owner ? "the owner" : "the agent"}`).toEqual([200, undefined, first.id]);
    }
    const bystander = await api.call<RefsResponse>(other.token, "GET", `/api/refs?${new URLSearchParams({ ref: written })}`);
    expect(bystander.status).toBe(404);

    const read = await api.read(owner, `@${old}`);
    expect([read.status, read.error?.message, read.body.messages?.map((message) => message.id)]).toEqual([200, undefined, [first.id, again.id, third.id]]);
  });

  it("is found by what refers to it: a text written with the old pair, and one with the new", async () => {
    const old = agent.handle;
    const first = await say(owner, `@${old}`, "before");
    const before = `dm:${[owner.handle, old].toSorted().join("+")}:1`;
    await say(owner, `#${workspace.channelName}`, `see ${before}`);
    const to = fresh(true);
    await renamed(old, to);
    const after = `dm:${[owner.handle, to].toSorted().join("+")}:1`;
    await say(owner, `#${workspace.channelName}`, `and ${after}`);

    const found = await api.call<RefsResponse>(owner.token, "GET", `/api/refs?${new URLSearchParams({ ref: after })}`);
    expect([found.status, found.body.message?.id]).toEqual([200, first.id]);
    expect(found.body.sources.map((source) => source.excerpt ?? "")).toHaveLength(2);
  });

  it("names it when both of a direct conversation's two were renamed, whichever way their names sort", async () => {
    const [a, b] = [agent.handle, other.handle];
    const first = await say(agent, `@${b}`, "hello");
    await renamed(a, fresh(true));
    await renamed(b, fresh());

    const written = `dm:${[a, b].toSorted().join("+")}:1`;
    for (const reader of [agent, other]) {
      const found = await api.call<RefsResponse>(reader.token, "GET", `/api/refs?${new URLSearchParams({ ref: written })}`);
      expect([found.status, found.error?.message, found.body.message?.id]).toEqual([200, undefined, first.id]);
    }
  });

  it("can be given a Task", async () => {
    const old = agent.handle;
    await renamed(old, fresh());
    const made = await api.createTask(owner, { title: "Look at it", assignee: `@${old}` });
    expect([made.status, made.error?.message, made.body.task?.assignee]).toEqual([201, undefined, (await rowOf(agent.id))?.handle]);
  });
});

describe("who may take a name", () => {
  it("no one else: not a new agent, and not another agent's rename, archived or not", async () => {
    const old = agent.handle;
    const to = fresh();
    await renamed(old, to);

    const made = await api.call(owner.token, "POST", "/api/agents", { body: { handle: old, runtime: "claude" } });
    expect([made.status, made.error?.message]).toEqual([400, `@${old} is taken: it is a former handle of @${to}.`]);
    expect(await rename(other.handle, old)).toEqual({ status: 400, message: `@${old} is taken: it is a former handle of @${to}.` });
    expect(await rename(other.handle, to)).toEqual({ status: 400, message: `@${to} already exists.` });

    const archived = await api.call(owner.token, "POST", `/api/agents/${to}/archive`);
    expect(archived.status, archived.error?.message).toBe(200);
    expect((await rename(other.handle, old)).status).toBe(400);
  });

  it("the agent itself, renaming back: its first handle stays first, and keys it on runners", async () => {
    const old = agent.handle;
    const to = fresh();
    await renamed(old, to);
    await renamed(to, old);

    const row = await rowOf(agent.id);
    expect(row).toMatchObject({ handle: old, formerHandles: [old, to] });
    expect(row === undefined ? undefined : runnerKeyOf(row)).toBe(old);
    // Listed as kept, the first first: the page draws its avatar from that one.
    expect(await listed(owner, old)).toMatchObject({ former_handles: [old, to] });
    // And on again, by the name it had in between: nothing is listed twice.
    await renamed(old, to);
    expect(await rowOf(agent.id)).toMatchObject({ handle: to, formerHandles: [old, to] });
  });

  it("not an approved request asked before another rename: it is not undone", async () => {
    const old = agent.handle;
    await renamed(old, fresh());
    const stale = inTx((tx) => renameAgent(tx, { handle: old, to: fresh(), expected: { id: agent.id, handle: old } }));
    await expect(stale).rejects.toBeInstanceOf(InvalidRequestError);
  });
});
