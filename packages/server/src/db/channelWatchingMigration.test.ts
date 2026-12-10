/**
 * Migration 0025 (T-59): a channel's host comes to watch it, and an agent that stood by there is on standby without
 * being woken all at once for the replies said meanwhile in the threads it follows.
 */

import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";

import { appendMessage } from "../messages/appendMessage.ts";
import { findNeeds } from "../runs/wake.ts";
import type { DbPool, DbTx } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrations.ts";
import * as schema from "./schema.ts";

const MIGRATION = 25;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

/** A database migrated up to the one before `MIGRATION`, and a way to apply the rest. */
async function beforeTheMigration(): Promise<{ readonly db: DbPool; readonly finish: () => Promise<void> }> {
  const folder = await mkdtemp(join(tmpdir(), "pier-migrations-"));
  await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number }[] };
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((entry) => entry.idx < MIGRATION) }));

  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: folder });
  cleanup = async () => {
    await client.close();
    await rm(folder, { recursive: true, force: true });
  };
  return { db: db as unknown as DbPool, finish: () => migrate(db, { migrationsFolder: MIGRATIONS_FOLDER }) };
}

const chat = (conversationId: string, senderId: string, content: string) => ({
  conversationId,
  senderId,
  kind: "chat" as const,
  content,
  countsUnread: true,
  breaksFreshness: true,
});

/** Inserts an actor using only columns that existed before `MIGRATION`. */
async function insertOldActor(tx: DbTx, kind: "human" | "agent", role: "owner" | "member" = "member"): Promise<{ readonly id: string }> {
  const handle = `${kind}-${randomUUID().slice(0, 8)}`;
  const result = (await tx.execute(
    sql`INSERT INTO "actors" ("kind", "handle", "display_name", "role") VALUES (${kind}, ${handle}, ${handle}, ${role}) RETURNING "id"`,
  )) as { readonly rows: readonly { readonly id: string }[] };
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error("Inserting actor in migration test returned no id");
  return { id };
}

/** Inserts a conversation using only columns that existed before `MIGRATION`. */
async function insertOldConversation(tx: DbTx, columnsAndValues: SQL): Promise<string> {
  const result = (await tx.execute(sql`INSERT INTO "conversations" ${columnsAndValues} RETURNING "id"`)) as {
    readonly rows: readonly { readonly id: string }[];
  };
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error("Inserting a conversation in migration test returned no id");
  return id;
}

/**
 * A public channel #dev as it was before: a host named at seq 2 that never joined it, an agent that stood by there
 * and follows a thread under its first message, and one that follows the thread without standing by.
 */
async function seedTheOldModel(tx: DbTx) {
  const owner = await insertOldActor(tx, "human", "owner");
  const host = await insertOldActor(tx, "agent");
  const stoodBy = await insertOldActor(tx, "agent");
  const plain = await insertOldActor(tx, "agent");
  const channelId = await insertOldConversation(tx, sql`("kind", "name") VALUES ('channel', 'dev')`);
  for (const member of [owner, stoodBy, plain]) {
    await tx.execute(sql`INSERT INTO "conversation_members" ("conversation_id", "actor_id") VALUES (${channelId}, ${member.id})`);
  }
  const root = await appendMessage(tx, chat(channelId, owner.id, "a topic"));
  await appendMessage(tx, chat(channelId, owner.id, "said before the host was named"));
  await tx.execute(sql`UPDATE "conversations" SET "host_id" = ${host.id}, "host_from_seq" = 2 WHERE "id" = ${channelId}`);
  await appendMessage(tx, chat(channelId, owner.id, "a topic the host was woken for"));

  const threadId = await insertOldConversation(
    tx,
    sql`("kind", "parent_conversation_id", "parent_message_id") VALUES ('thread', ${channelId}, ${root.id})`,
  );
  await tx.execute(
    sql`INSERT INTO "read_states" ("actor_id", "target_kind", "target_id", "following") VALUES
      (${stoodBy.id}, 'conv', ${threadId}, true),
      (${plain.id}, 'conv', ${threadId}, true),
      (${stoodBy.id}, 'conv', ${channelId}, true)`,
  );
  await tx.execute(sql`UPDATE "read_states" SET "mute_from_seq" = 1 WHERE "actor_id" = ${stoodBy.id} AND "target_id" = ${channelId}`);
  await appendMessage(tx, chat(threadId, owner.id, "a reply while it stood by"));
  return { owner, host, stoodBy, plain, channelId, threadId };
}

describe("migration 0025, channel watching", () => {
  it("makes the host watch from when it was named, joining a public channel it was not in, and spares an agent that stood by", async () => {
    const { db, finish } = await beforeTheMigration();
    const { owner, host, stoodBy, plain, channelId, threadId } = await db.transaction((tx) => seedTheOldModel(tx));

    await finish();

    const members = await db
      .select({ actorId: schema.conversationMembers.actorId, watchFromSeq: schema.conversationMembers.watchFromSeq })
      .from(schema.conversationMembers)
      .where(eq(schema.conversationMembers.conversationId, channelId));
    expect(new Map(members.map((member) => [member.actorId, member.watchFromSeq]))).toEqual(
      new Map([
        [owner.id, null],
        [host.id, 2],
        [stoodBy.id, null],
        [plain.id, null],
      ]),
    );
    const [spared] = await db
      .select({ after: schema.readStates.repliesWakeAfterSeq })
      .from(schema.readStates)
      .where(and(eq(schema.readStates.actorId, stoodBy.id), eq(schema.readStates.targetId, threadId)));
    expect(spared?.after).toBe(1);

    // What wakes whom now: the host for the topic after it was named, the agent that never stood by for the reply;
    // the one that stood by only for what is said from now on.
    const needs = async () =>
      (await findNeeds(db, 4)).map((need) => `${need.agentId === host.id ? "host" : need.agentId === stoodBy.id ? "stoodBy" : "plain"} ${need.conversationId === channelId ? "channel" : "thread"}`).toSorted();
    expect(await needs()).toEqual(["host channel", "plain thread"]);
    await db.transaction((tx) => appendMessage(tx, chat(threadId, owner.id, "a reply after the migration")));
    expect(await needs()).toEqual(["host channel", "plain thread", "stoodBy thread"]);
  });
});
