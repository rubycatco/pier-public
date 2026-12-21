/**
 * Migration 0062 (T-1361): Docs' public pages are retired. Their three tables go with their rows, the old requests to
 * publish Docs lose only what made them requests, and nothing else of a message or a Doc changes.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";

import type { DbPool, DbTx } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrations.ts";
import * as schema from "./schema.ts";

const MIGRATION = 62;
const SHA256 = "a".repeat(64);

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

async function one<T>(tx: DbTx, query: ReturnType<typeof sql>): Promise<T> {
  const result = (await tx.execute(query)) as { readonly rows: readonly T[] };
  const row = result.rows[0];
  if (row === undefined) throw new Error("A query in the migration test returned no row");
  return row;
}

/** Stores a message with this metadata, using only columns that existed before `MIGRATION`. */
async function oldMessage(tx: DbTx, conversationId: string, senderId: string, kind: "chat" | "event", content: string, metadata: object) {
  const { id } = await one<{ id: string }>(
    tx,
    sql`WITH "next" AS (
      UPDATE "conversations" SET "last_seq" = "last_seq" + 1 WHERE "id" = ${conversationId} RETURNING "last_seq"
    )
    INSERT INTO "messages" ("conversation_id", "conv_seq", "sender_id", "kind", "content", "metadata")
    SELECT ${conversationId}, "last_seq", ${senderId}, ${kind}, ${content}, ${JSON.stringify(metadata)}::jsonb FROM "next" RETURNING "id"`,
  );
  return id;
}

const PUBLISH_OPTIONS = [{ label: "Publish", approve: true }, { label: "Not now", approve: false }];

/** A workroom with an old request to publish a Doc, another request, a decision's record and a chat message; a Doc with a public page. */
async function seed(tx: DbTx) {
  const { id: owner } = await one<{ id: string }>(
    tx,
    sql`INSERT INTO "actors" ("kind", "handle", "display_name", "role") VALUES ('human', 'ada', 'Ada', 'owner') RETURNING "id"`,
  );
  const { id: room } = await one<{ id: string }>(tx, sql`INSERT INTO "conversations" ("kind", "name") VALUES ('channel', 'dev') RETURNING "id"`);
  const publish = await oldMessage(tx, room, owner, "event", "in progress → waiting; asks to publish D-1", {
    waiting_action: { kind: "publish_docs", docs: [{ ref: "D-1", draft_revision: 2 }] },
    waiting_options: PUBLISH_OPTIONS,
  });
  const grant = await oldMessage(tx, room, owner, "event", "in progress → waiting; asks for an MCP grant", {
    waiting_action: { kind: "grant_mcp", server: "files" },
    waiting_options: PUBLISH_OPTIONS,
  });
  const blocked = await oldMessage(tx, room, owner, "event", "approved; Not done: D-1 names a private channel", {
    publish_blocks: [{ ref: "D-1", rule: "private_reference" }],
    decision: { approve: true },
  });
  const chat = await oldMessage(tx, room, owner, "chat", "Publishing D-1 was approved", { mentions: ["ada"] });

  const { id: doc } = await one<{ id: string }>(
    tx,
    sql`INSERT INTO "docs" ("conversation_id", "title", "created_by") VALUES (${room}, 'Release runbook', ${owner}) RETURNING "id"`,
  );
  await tx.execute(sql`INSERT INTO "doc_publication_drafts" ("doc_id", "source_version", "title", "content", "content_sha256", "updated_by")
    VALUES (${doc}, 1, 'Release runbook', 'body', ${SHA256}, ${owner})`);
  const { id: publication } = await one<{ id: string }>(
    tx,
    sql`INSERT INTO "doc_publications" ("doc_id", "publication_number", "source_version", "draft_revision", "title", "content", "content_sha256", "approved_by")
      VALUES (${doc}, 1, 1, 1, 'Release runbook', 'body', ${SHA256}, ${owner}) RETURNING "id"`,
  );
  await tx.execute(sql`INSERT INTO "doc_public_links" ("doc_id", "publication_id", "token_hash", "share_token", "created_by")
    VALUES (${doc}, ${publication}, ${SHA256}, 'old-public-page-token-not-a-real-one', ${owner})`);
  return { publish, grant, blocked, chat, doc };
}

describe("migration 0062, Docs' public pages retired", () => {
  it("drops the three tables, takes only the publish request and publish_blocks out of messages, and keeps the Doc", async () => {
    const { db, finish } = await beforeTheMigration();
    const ids = await db.transaction((tx) => seed(tx));
    const before = await db.transaction(async (tx) =>
      (await tx.execute(sql`SELECT "id", "content", "metadata" FROM "messages" ORDER BY "conv_seq"`)) as {
        readonly rows: readonly { id: string; content: string; metadata: Record<string, unknown> }[];
      },
    );

    await finish();

    const after = await db.transaction(async (tx) =>
      (await tx.execute(sql`SELECT "id", "content", "metadata" FROM "messages" ORDER BY "conv_seq"`)) as {
        readonly rows: readonly { id: string; content: string; metadata: Record<string, unknown> }[];
      },
    );
    const metadataOf = (id: string) => after.rows.find((row) => row.id === id)?.metadata;
    expect(metadataOf(ids.publish)).toEqual({ waiting_options: PUBLISH_OPTIONS });
    expect(metadataOf(ids.grant)).toEqual({ waiting_action: { kind: "grant_mcp", server: "files" }, waiting_options: PUBLISH_OPTIONS });
    expect(metadataOf(ids.blocked)).toEqual({ decision: { approve: true } });
    expect(metadataOf(ids.chat)).toEqual({ mentions: ["ada"] });
    expect(after.rows.map((row) => [row.id, row.content])).toEqual(before.rows.map((row) => [row.id, row.content]));

    const left = await db.transaction((tx) =>
      one<{ drafts: string | null; publications: string | null; links: string | null; docs: number }>(
        tx,
        sql`SELECT to_regclass('doc_publication_drafts')::text AS "drafts", to_regclass('doc_publications')::text AS "publications",
          to_regclass('doc_public_links')::text AS "links", (SELECT count(*)::int FROM "docs" WHERE "id" = ${ids.doc}) AS "docs"`,
      ),
    );
    expect(left).toEqual({ drafts: null, publications: null, links: null, docs: 1 });
  });
});
