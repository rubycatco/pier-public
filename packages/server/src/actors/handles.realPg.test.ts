/**
 * Renaming an agent while handles are being decided elsewhere (actors/handles.ts), on real PostgreSQL. A transaction
 * that makes or renames an agent takes the advisory lock `actor-handles` before any row, and asking to do either takes
 * no lock: so none holds a row while it waits for the lock, and an owner renaming an admin agent while that agent asks
 * to make or rename one cannot deadlock (each would have waited for the other).
 */

import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors, conversationMembers } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { lockActorHandles } from "./handles.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let api: ApiClient;
let workspace: Workspace;
let admin: TestActor;
let member: TestActor;
let task: TaskDto;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});

let counter = 0;
const fresh = (stem: string): string => `${stem}-${(counter += 1)}-${Date.now() % 100000}`;

beforeEach(async () => {
  ({ admin, member } = await database.db.transaction(async (tx) => {
    const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
    const plain = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
    await tx.insert(conversationMembers).values([
      { conversationId: workspace.channelId, actorId: made.id },
      { conversationId: workspace.channelId, actorId: plain.id },
    ]);
    return { admin: made, member: plain };
  }));
  const created = await api.createTask(workspace.owner, { title: "Rename an agent", home: `#${workspace.channelName}`, assignee: admin.handle });
  expect(created.status).toBe(201);
  task = (await api.updateTask(admin, created.body.task.ref, { status: "in_progress" })).body.task;
});

const ask = (action: unknown) => api.updateTask(admin, task.ref, { status: "waiting", waiting_on: "approval", waiting_action: action });
const rename = (handle: string, to: string) => api.call(workspace.owner.token, "PATCH", `/api/agents/${handle}`, { body: { handle: to } });

/**
 * Holds `actor-handles` in a transaction of its own, as one making or renaming an agent elsewhere does, until
 * `release` is called; resolves once it has the lock.
 */
async function holdHandles(): Promise<{ readonly release: () => Promise<void> }> {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = database.db.transaction(async (tx) => {
    await lockActorHandles(tx);
    held.resolve();
    await release.promise;
  });
  await held.promise;
  return {
    release: async () => {
      release.resolve();
      await done;
    },
  };
}

/** Resolves once another transaction waits for a lock. */
async function untilSomeoneWaits(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()",
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Nobody started waiting for a lock within 5 seconds");
}

/** Whether another transaction could lock the row now, without waiting. */
async function lockableNow(table: "actors" | "tasks", id: string): Promise<boolean> {
  await observer.query("BEGIN");
  try {
    await observer.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE NOWAIT`, [id]);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") return false;
    throw error;
  } finally {
    await observer.query("ROLLBACK");
  }
}

/** What `pending` came to, or `"still waiting"` when it has not settled within `ms`. */
const within = <T>(pending: Promise<T>, ms: number): Promise<T | "still waiting"> =>
  Promise.race([pending, new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), ms))]);

describe("renaming an agent while handles are being decided", () => {
  it("asking to make or rename an agent waits for no one: it only checks the name", async () => {
    const holder = await holdHandles();
    try {
      const created = await within(ask({ kind: "create_agent", handle: fresh("new"), runtime: "claude" }), 3_000);
      expect(created === "still waiting" ? created : created.status).toBe(200);
      const renamed = await within(ask({ kind: "update_agent", handle: member.handle, new_handle: fresh("renamed") }), 3_000);
      expect(renamed === "still waiting" ? renamed : renamed.status).toBe(200);
    } finally {
      await holder.release();
    }
  });

  it("the owner's rename takes the lock before the agent's row, so that the agent's own request is not stuck behind it", async () => {
    const holder = await holdHandles();
    const to = fresh("renamed");
    const renamed = rename(admin.handle, to);
    try {
      await untilSomeoneWaits();
      expect(await lockableNow("actors", admin.id)).toBe(true);
    } finally {
      await holder.release();
    }
    expect((await renamed).status).toBe(200);
    expect((await database.db.select({ handle: actors.handle }).from(actors).where(eq(actors.id, admin.id)))[0]?.handle).toBe(to);
  });

  it("approving a rename takes the lock before the Task's row and the agent's", async () => {
    const asked = (await ask({ kind: "update_agent", handle: member.handle, new_handle: fresh("renamed") })).body.task;
    const holder = await holdHandles();
    const approved = api.decideTask(workspace.owner, task.ref, "approve", { waiting_event_id: asked.waiting_event_id });
    try {
      await untilSomeoneWaits();
      expect(await lockableNow("tasks", task.id)).toBe(true);
      expect(await lockableNow("actors", member.id)).toBe(true);
    } finally {
      await holder.release();
    }
    expect((await approved).status).toBe(200);
  });

  it("an owner renaming an admin agent while it asks to make an agent: both go through", async () => {
    for (let round = 0; round < 5; round += 1) {
      const old = (await database.db.select({ handle: actors.handle }).from(actors).where(eq(actors.id, admin.id)))[0]?.handle ?? "";
      const [renamed, asked] = await Promise.all([rename(old, fresh("renamed")), ask({ kind: "create_agent", handle: fresh("new"), runtime: "claude" })]);
      expect([renamed.status, asked.status], JSON.stringify([renamed.body, asked.body])).toEqual([200, 200]);
      // Back to work, for the next request.
      expect((await api.decideTask(workspace.owner, task.ref, "decline", {})).status).toBe(200);
    }
  });
});
