/**
 * Migration 0068 (T-1554): `pier consult` is retired. The advisors of channels and the session of an answer go with
 * two indexes; the consults asked before, their answers and their cards stay as they were.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";

import { MIGRATIONS_FOLDER } from "./migrations.ts";

const MIGRATION = 68;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

/** A database migrated up to the one before `MIGRATION`, and a way to apply `MIGRATION` itself. */
async function beforeTheMigration() {
  const folder = await mkdtemp(join(tmpdir(), "pier-migrations-"));
  await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number }[] };
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((entry) => entry.idx < MIGRATION) }));

  const client = new PGlite();
  const db = drizzle({ client });
  await migrate(db, { migrationsFolder: folder });
  cleanup = async () => {
    await client.close();
    await rm(folder, { recursive: true, force: true });
  };
  const rows = async (query: SQL) => (await db.execute<Record<string, unknown>>(query)).rows;
  return {
    rows,
    finish: async () => {
      await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((entry) => entry.idx <= MIGRATION) }));
      await migrate(db, { migrationsFolder: folder });
    },
  };
}

const without = (row: Record<string, unknown>, column: string) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== column));

describe("migration 0068, pier consult's columns dropped", () => {
  it("drops the two columns and the two indexes, and keeps channels, consults, answers and cards", async () => {
    const { rows, finish } = await beforeTheMigration();
    const [owner] = await rows(sql`INSERT INTO "actors" ("kind", "handle", "display_name", "role") VALUES ('human', 'ada', 'Ada', 'owner') RETURNING "id"`);
    const [channel] = await rows(sql`INSERT INTO "conversations" ("kind", "name", "last_seq", "advisors")
      VALUES ('channel', 'dev', 1, '[{"id":"a1","name":"astra","runtime":"codex","model":null,"effort":null}]') RETURNING "id"`);
    const subject = JSON.stringify({ kind: "question", channel: "#dev", question: "Sound?", advisors: [] });
    const [panel] = await rows(sql`INSERT INTO "panels" ("kind", "status", "conversation_id", "requested_by", "subject_kind", "subject", "deadline_at", "settled_at")
      VALUES ('consult', 'completed', ${channel!.id}, ${owner!.id}, 'question', ${subject}::jsonb, now(), now()) RETURNING "id"`);
    await rows(sql`INSERT INTO "panel_runs" ("panel_id", "runtime", "status", "body", "started_at", "ended_at", "session")
      VALUES (${panel!.id}, 'codex', 'completed', 'It holds.', now(), now(), '{"turn":2}')`);
    const card = JSON.stringify({ panel_conclusion: { panel_id: panel!.id, kind: "consult", models: [{ session: { turn: 2 } }] } });
    await rows(sql`INSERT INTO "messages" ("conversation_id", "conv_seq", "sender_id", "kind", "content", "metadata")
      VALUES (${channel!.id}, 1, ${owner!.id}, 'event', 'ada consulted astra', ${card}::jsonb)`);

    const everything = async () => ({
      conversations: await rows(sql`SELECT * FROM "conversations"`),
      panels: await rows(sql`SELECT * FROM "panels"`),
      runs: await rows(sql`SELECT * FROM "panel_runs"`),
      messages: await rows(sql`SELECT * FROM "messages"`),
    });
    const indexes = async () =>
      (await rows(sql`SELECT "indexname" FROM "pg_indexes" WHERE "tablename" = 'panels' ORDER BY "indexname"`)).map((row) => row.indexname);
    const before = await everything();
    const indexed = await indexes();
    expect(before.conversations[0]).toHaveProperty("advisors");

    await finish();

    expect(await everything()).toEqual({
      ...before,
      conversations: before.conversations.map((row) => without(row, "advisors")),
      runs: before.runs.map((row) => without(row, "session")),
    });
    expect(await indexes()).toEqual(indexed.filter((name) => name !== "uq_running_consult_panel" && name !== "uq_running_discuss_panel"));
  });
});
