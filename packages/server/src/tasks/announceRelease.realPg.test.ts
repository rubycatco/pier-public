import { eq } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { DbPool } from "../db/client.ts";
import { messages, releaseAnnouncements, tasks } from "../db/schema.ts";
import { createConversation, createRealPgDatabase, seedWorkspace, untilABackendWaitsForLock, type RealPgDatabase } from "../db/testing.ts";
import type { RuntimeRelease } from "../release.ts";
import { findOwed } from "../obligations/owed.ts";
import { announceRelease } from "./announceRelease.ts";
import { recordPrResults } from "./prWatch.ts";
import { candidatesOf } from "./releaseWatch.ts";

const B = "b".repeat(40);
const release: RuntimeRelease = {
  build: { version: `0.0.0-${B}`, commit: B, built_at: "2026-12-08T12:00:00.000Z" },
  repo: "rubycatco/pier",
  previous_commit: "a".repeat(40),
  added_pr_count: 2,
  pull_requests: [2, 3].map((number) => ({ number, commit: String(number).repeat(40), notes: [] })),
  checkpoints: {},
};

let database: RealPgDatabase;
beforeEach(async () => {
  database = await createRealPgDatabase();
});
afterEach(async () => {
  await database.drop();
});

it("is said once when two servers of the same build start at the same time", async () => {
  const first = database.connect().db;
  const second = database.connect().db;
  const workspace = await first.transaction((tx) => seedWorkspace(tx));
  const workrooms: string[] = [];
  for (const number of [2, 3]) {
    workrooms.push(
      await first.transaction(async (tx) => {
        const workroom = await createConversation(tx, { kind: "task", parentConversationId: workspace.channelId });
        await tx.insert(tasks).values({
          workroomConversationId: workroom.id,
          title: "Work",
          status: "done",
          createdBy: workspace.ownerId,
          mergedPrs: [{ repo: "rubycatco/pier", number, url: `https://github.com/rubycatco/pier/pull/${number}`, merge_commit: String(number).repeat(40) }],
        });
        return workroom.id;
      }),
    );
  }

  // Both have found no record of the build, and look for its Tasks at the same moment.
  const holder = new pg.Client({ connectionString: database.url });
  await holder.connect();
  let both: string[][];
  let starting: Promise<string[]>[] = [];
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE");
    starting = [first, second].map((db) => announceRelease(db, release, { wakeDepthLimit: 4 }));
    // Count the waiters in pg_locks alone: inside this transaction pg_stat_activity stays as it was when first read,
    // so a connection opened after that never shows in it and the wait would not end.
    const deadline = Date.now() + 10_000;
    for (let waiting = 0; waiting < 2; ) {
      if (Date.now() > deadline) throw new Error(`Only ${waiting} of the 2 connections came to wait for the tasks table.`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const { rows } = await holder.query(
        "SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE locktype = 'relation' AND NOT granted AND relation = 'tasks'::regclass AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      );
      waiting = (rows[0] as { n: number }).n;
    }
    await holder.query("COMMIT");
    both = await Promise.all(starting);
  } finally {
    // Ending the connection gives the lock back, so neither announcement is left waiting when the database is dropped.
    await holder.end();
    await Promise.allSettled(starting);
  }

  expect(both.flat().toSorted()).toEqual([...workrooms, workspace.channelId].toSorted());
  expect(await first.select().from(releaseAnnouncements)).toHaveLength(1);
  for (const conversationId of [...workrooms, workspace.channelId]) {
    expect(await first.select().from(messages).where(eq(messages.conversationId, conversationId))).toHaveLength(1);
  }
});

const MERGED = { repo: "rubycatco/pier", number: 2, url: "https://github.com/rubycatco/pier/pull/2", merge_commit: "2".repeat(40) };

/** An agent's Task in progress, whose workroom was told that its pull request was merged. */
async function openTaskWithMerge(db: DbPool) {
  const workspace = await db.transaction((tx) => seedWorkspace(tx));
  const task = await db.transaction(async (tx) => {
    const workroom = await createConversation(tx, { kind: "task", parentConversationId: workspace.channelId });
    const [row] = await tx
      .insert(tasks)
      .values({ workroomConversationId: workroom.id, title: "Work", status: "in_progress", assigneeId: workspace.agentId, createdBy: workspace.ownerId })
      .returning({ id: tasks.id });
    return { id: row!.id, workroomId: workroom.id };
  });
  await recordPrResults(db, { taskId: task.id, prs: [{ ...MERGED, state: "merged", head: "c".repeat(40) }], askedAt: new Date("2026-12-08T11:00:00.000Z"), wakeDepthLimit: 4 });
  return { workspace, task };
}

it.each([
  ["a server build", async (db: DbPool, workroomId: string) => (await announceRelease(db, release, { wakeDepthLimit: 4 })).includes(workroomId)],
  ["another repository's deployment", async (db: DbPool) => (await candidatesOf(db, new Map(), { now: new Date() })).get("rubycatco/pier")?.length === 1],
] as const)("finds a Task that closes while it looks for the Tasks of %s", async (_, finds) => {
  const { db } = database.connect();
  const { task } = await openTaskWithMerge(db);
  const holder = new pg.Client({ connectionString: database.url });
  const observer = new pg.Client({ connectionString: database.url });
  await Promise.all([holder.connect(), observer.connect()]);
  let finding: Promise<boolean> | undefined;
  try {
    // The Task closes, its pull request recorded with it, while the look at the workrooms' events waits.
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE");
    finding = finds(db, task.workroomId);
    for (let attempt = 0, waiting = 0; waiting === 0; attempt += 1) {
      if (attempt === 500) throw new Error("Nothing came to wait for the messages table.");
      await new Promise((resolve) => setTimeout(resolve, 10));
      const { rows } = await observer.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'relation' AND NOT granted AND relation = 'messages'::regclass");
      waiting = (rows[0] as { n: number }).n;
    }
    await holder.query("UPDATE tasks SET status = 'done', merged_prs = $1 WHERE id = $2", [JSON.stringify([MERGED]), task.id]);
    await holder.query("COMMIT");
    expect(await finding).toBe(true);
  } finally {
    await holder.end();
    await observer.end();
    await finding?.catch(() => {});
  }
});

it.each([["closed", "done"], ["left open", "in_progress"]] as const)("goes by the Task as it is when it is told, %s by a change under way", async (_, status) => {
  const { db } = database.connect();
  const { workspace, task } = await openTaskWithMerge(db);

  const observer = new pg.Client({ connectionString: database.url });
  await observer.connect();
  const holding = Promise.withResolvers<void>();
  const letGo = Promise.withResolvers<void>();
  const changing = db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for("update");
    holding.resolve();
    await letGo.promise;
    await tx.update(tasks).set({ status }).where(eq(tasks.id, task.id));
  });
  await holding.promise;
  // The build finds the Task open, and then waits for the change to its row.
  const telling = announceRelease(db, release, { wakeDepthLimit: 4 });
  try {
    await untilABackendWaitsForLock(observer, "transactionid");
  } finally {
    letGo.resolve();
    await changing;
    await observer.end();
  }
  expect(await telling).toEqual([task.workroomId, workspace.channelId]);
  const line = (await db.select().from(messages).where(eq(messages.conversationId, task.workroomId))).at(-1)!;
  const wakes = status === "in_progress";
  expect(line).toMatchObject({ content: "is live at bbbbbbb, with PR #2 of this Task.", senderId: wakes ? workspace.agentId : workspace.ownerId });
  expect((await findOwed(db, 4)).some((owed) => owed.causes.some((cause) => cause.id === line.id))).toBe(wakes);
});
