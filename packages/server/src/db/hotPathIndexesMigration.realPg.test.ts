/**
 * Migration 0070 (T-1741): verifies `LOCK TABLE ... IN SHARE MODE NOWAIT` fails fast with SQLSTATE `55P03`
 * against concurrent writes and retries cleanly without deadlocking, and verifies PostgreSQL chooses all seven
 * hot-path B-tree indexes under default planner settings.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "./client.ts";
import { migrateDatabase } from "./migrations.ts";
import { sqlStateOf } from "./sqlState.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "./testing.ts";

const MIGRATION_0070_INDEXES = [
  "idx_tasks_origin_message",
  "idx_runs_target_conversation",
  "idx_panels_conversation",
  "idx_conversations_parent_kind",
  "idx_messages_pr_result",
  "idx_messages_non_pr_event_created_at",
  "idx_read_states_target",
  "idx_doc_versions_ref_keys",
] as const;

let server: RealPgDatabase;
let database: Database;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  workspace = await database.db.transaction(seedWorkspace);
});

afterAll(async () => {
  await server.drop();
});

async function existing0070Indexes(): Promise<string[]> {
  const result = (await database.db.execute(sql`
    SELECT "indexname" FROM "pg_indexes"
    WHERE "schemaname" = 'public'
      AND "indexname" IN (${sql.join(MIGRATION_0070_INDEXES.map((name) => sql`${name}`), sql`, `)})
    ORDER BY "indexname"
  `)) as { rows: { indexname: string }[] };
  return result.rows.map((row) => row.indexname);
}

describe("migration 0070 NOWAIT table locks (T-1741)", () => {
  it("fails fast with 55P03 against an in-flight createTask write, rolls back cleanly, and succeeds on retry", async () => {
    // Rewind the throwaway database to migration 0069 so `migrateDatabase` applies 0070 for real.
    await database.db.transaction(async (tx) => {
      for (const name of MIGRATION_0070_INDEXES) await tx.execute(sql.raw(`DROP INDEX IF EXISTS "${name}"`));
      await tx.execute(sql`
        DELETE FROM "drizzle"."__drizzle_migrations"
        WHERE "id" = (SELECT max("id") FROM "drizzle"."__drizzle_migrations")
      `);
    });
    expect(await existing0070Indexes()).toEqual([]);

    // Simulate `createTask`: insert into `conversations` first (ROW EXCLUSIVE on `conversations`),
    // then hold the transaction open before inserting into `tasks` (the reverse of 0070's index order).
    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    const businessWrite = database.db.transaction(async (tx) => {
      const inserted = (await tx.execute(sql`INSERT INTO "conversations" ("kind") VALUES ('task') RETURNING "id"`)) as {
        rows: { id: string }[];
      };
      const workroomId = inserted.rows[0]!.id;
      writeStarted.resolve();
      await finishWrite.promise;
      await tx.execute(sql`
        INSERT INTO "tasks" ("title", "workroom_conversation_id", "created_by")
        VALUES ('Created during migration conflict', ${workroomId}::uuid, ${workspace.ownerId}::uuid)
      `);
    });

    await writeStarted.promise;
    try {
      let caught: unknown;
      try {
        await migrateDatabase(server.url);
      } catch (error) {
        caught = error;
      }
      expect(sqlStateOf(caught)).toBe("55P03");
      expect(await existing0070Indexes()).toEqual([]);
    } finally {
      finishWrite.resolve();
    }

    // The in-flight business write commits without deadlocking (no 40P01), and the retry creates all 8 indexes.
    await businessWrite;
    await migrateDatabase(server.url);
    expect(await existing0070Indexes()).toEqual([...MIGRATION_0070_INDEXES].toSorted());
  });
});

interface ExplainNode {
  readonly "Node Type"?: string;
  readonly "Index Name"?: string;
  readonly "Temp Read Blocks"?: number;
  readonly "Temp Written Blocks"?: number;
  readonly Plans?: readonly ExplainNode[];
}

function collectIndexNames(node: ExplainNode): string[] {
  const own = node["Index Name"] === undefined ? [] : [node["Index Name"]];
  return [...own, ...(node.Plans ?? []).flatMap(collectIndexNames)];
}

function sumTempBlocks(node: ExplainNode): { readonly read: number; readonly written: number } {
  let read = node["Temp Read Blocks"] ?? 0;
  let written = node["Temp Written Blocks"] ?? 0;
  for (const child of node.Plans ?? []) {
    const sub = sumTempBlocks(child);
    read += sub.read;
    written += sub.written;
  }
  return { read, written };
}

describe("hot-path index plans under PostgreSQL default planner (T-1741)", () => {
  it("uses all seven B-tree indexes with default planner settings and zero temp disk blocks on taskTrends", async () => {
    // Seed enough realistic rows across the indexed tables for PostgreSQL's cost model to prefer indexes naturally.
    await database.db.execute(sql`
      WITH rooms AS (
        INSERT INTO "conversations" ("kind", "parent_conversation_id")
        SELECT 'task', ${workspace.channelId}::uuid FROM generate_series(1, 250) RETURNING "id"
      ), numbered_rooms AS (
        SELECT "id", row_number() OVER () AS rn FROM rooms
      ), root_msgs AS (
        INSERT INTO "messages" ("conversation_id", "sender_id", "conv_seq", "kind", "content", "created_at")
        SELECT ${workspace.channelId}::uuid, ${workspace.ownerId}::uuid, 10000 + g, 'chat', 'Root message ' || g,
          now() - ((g % 90)::text || ' days')::interval
        FROM generate_series(1, 400) AS g
        RETURNING "id", "conv_seq"
      ), threads AS (
        INSERT INTO "conversations" ("kind", "parent_conversation_id", "parent_message_id")
        SELECT 'thread', ${workspace.channelId}::uuid, "id" FROM root_msgs WHERE "conv_seq" <= 10005
        RETURNING "id"
      ), extra_channels AS (
        INSERT INTO "conversations" ("kind", "name")
        SELECT 'channel', 'ch-' || g FROM generate_series(1, 40) AS g RETURNING "id"
      ), extra_tasks AS (
        INSERT INTO "conversations" ("kind", "parent_conversation_id")
        SELECT 'task', ec."id" FROM extra_channels ec, generate_series(1, 20)
        RETURNING "id"
      ), made_tasks AS (
        INSERT INTO "tasks" ("title", "workroom_conversation_id", "origin_message_id", "created_by", "assignee_id", "status")
        SELECT 'Task ' || nr.rn, nr."id",
          CASE WHEN nr.rn <= 5 THEN (SELECT "id" FROM root_msgs WHERE "conv_seq" = 10000 + nr.rn) ELSE NULL END,
          ${workspace.ownerId}::uuid, ${workspace.agentId}::uuid, 'in_progress'
        FROM numbered_rooms nr
        RETURNING "id", "workroom_conversation_id", "task_number"
      ), inserted_runs AS (
        INSERT INTO "runs" ("agent_id", "runner_id", "target_conversation_id", "task_id", "status", "runtime")
        SELECT ${workspace.agentId}::uuid, ${workspace.runnerId}::uuid, mt."workroom_conversation_id", mt."id", 'stopped', 'codex'
        FROM made_tasks mt, generate_series(1, 3)
      ), inserted_panels AS (
        INSERT INTO "panels" ("conversation_id", "task_id", "kind", "subject_kind", "subject", "trigger", "status", "requested_by", "deadline_at", "settled_at")
        SELECT mt."workroom_conversation_id", mt."id", 'review', 'code', '{"kind":"code"}'::jsonb, 'manual', 'completed', ${workspace.ownerId}::uuid, now() + interval '1 hour', now()
        FROM made_tasks mt
      ), inserted_rs AS (
        INSERT INTO "read_states" ("actor_id", "target_kind", "target_id", "last_read_seq")
        SELECT ${workspace.agentId}::uuid, 'conv', nr."id", 1 FROM numbered_rooms nr
        UNION ALL
        SELECT ${workspace.ownerId}::uuid, 'conv', nr."id", 1 FROM numbered_rooms nr
        UNION ALL
        SELECT ${workspace.agentId}::uuid, 'conv', et."id", 1 FROM extra_tasks et
        UNION ALL
        SELECT ${workspace.ownerId}::uuid, 'conv', et."id", 1 FROM extra_tasks et
      ), old_events AS (
        INSERT INTO "messages" ("conversation_id", "sender_id", "conv_seq", "kind", "content", "metadata", "created_at")
        SELECT mt."workroom_conversation_id", ${workspace.agentId}::uuid, g,
          'event',
          CASE WHEN g % 3 = 0 THEN 'PR watched' ELSE 'todo → in progress' END,
          CASE WHEN g % 3 = 0 THEN '{"by_server":true,"pr_result":{"pr":"o/r#1","key":"watching","head":"abc","asked_at":"2026-10-01T00:00:00Z"}}'::jsonb
            ELSE '{"by_server":true}'::jsonb END,
          CASE WHEN g = 1 AND mt."task_number" <= 10 THEN now() - interval '1 day' ELSE now() - ((15 + (g % 90))::text || ' days')::interval END
        FROM made_tasks mt, generate_series(1, 20) AS g
      )
      SELECT 1
    `);
    await database.db.execute(sql`VACUUM ANALYZE tasks, runs, panels, conversations, messages, read_states`);

    const sampleRoom = (await database.db.execute(sql`SELECT "workroom_conversation_id" AS "id" FROM "tasks" WHERE "origin_message_id" IS NOT NULL LIMIT 1`)) as {
      rows: { id: string }[];
    };
    const roomId = sampleRoom.rows[0]!.id;
    const sampleOrigin = (await database.db.execute(sql`SELECT "origin_message_id" AS "id" FROM "tasks" WHERE "origin_message_id" IS NOT NULL LIMIT 1`)) as {
      rows: { id: string }[];
    };
    const originId = sampleOrigin.rows[0]!.id;

    const explainIndexes = async (query: ReturnType<typeof sql>): Promise<string[]> => {
      const res = (await database.db.execute(sql`EXPLAIN (FORMAT JSON) ${query}`)) as {
        rows: { "QUERY PLAN": { Plan: ExplainNode }[] }[];
      };
      return collectIndexNames(res.rows[0]!["QUERY PLAN"][0]!.Plan);
    };

    expect(await explainIndexes(sql`SELECT "id" FROM "tasks" WHERE "origin_message_id" = ${originId}::uuid`)).toContain("idx_tasks_origin_message");
    expect(await explainIndexes(sql`SELECT "id" FROM "runs" WHERE "target_conversation_id" = ${roomId}::uuid`)).toContain("idx_runs_target_conversation");
    expect(await explainIndexes(sql`SELECT "id" FROM "panels" WHERE "conversation_id" = ${roomId}::uuid`)).toContain("idx_panels_conversation");
    expect(await explainIndexes(sql`SELECT "id" FROM "conversations" WHERE "parent_conversation_id" = ${workspace.channelId}::uuid AND "kind" = 'thread'`)).toContain("idx_conversations_parent_kind");
    expect(await explainIndexes(sql`SELECT "actor_id" FROM "read_states" WHERE "target_kind" = 'conv' AND "target_id" = ${roomId}::uuid`)).toContain("idx_read_states_target");
    expect(await explainIndexes(sql`
      SELECT "conversation_id", "metadata" -> 'pr_result' FROM "messages"
      WHERE "conversation_id" = ${roomId}::uuid AND "kind" = 'event' AND "metadata" ? 'pr_result'
      ORDER BY "conv_seq"
    `)).toContain("idx_messages_pr_result");

    // Verify `getTaskTrends` materialized CTE query uses `idx_messages_non_pr_event_created_at` with zero temp disk spills.
    const trendsExplain = (await database.db.execute(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      WITH "recent_events" AS MATERIALIZED (
        SELECT "conversation_id", "conv_seq", "sender_id", "created_at", "content",
          ("metadata" @> '{"by_server":true}'::jsonb) AS "by_server"
        FROM "messages"
        WHERE "kind" = 'event'
          AND NOT ("metadata" ? 'pr_result')
          AND "created_at" >= now() - interval '7 days'
          AND "created_at" < now()
      )
      SELECT "conversations"."id", "actors"."handle", "recent_events"."created_at", "recent_events"."content",
        "recent_events"."by_server",
        CASE WHEN row_number() OVER (PARTITION BY "conversations"."id" ORDER BY "recent_events"."created_at", "recent_events"."conv_seq") = 1
          THEN "tasks"."merged_prs" END AS "prs"
      FROM "recent_events"
      INNER JOIN "conversations" ON "conversations"."id" = "recent_events"."conversation_id"
      INNER JOIN "tasks" ON "tasks"."workroom_conversation_id" = "conversations"."id"
      LEFT JOIN "actors" ON "actors"."id" = "recent_events"."sender_id"
      ORDER BY "recent_events"."created_at" ASC, "recent_events"."conv_seq" ASC
    `)) as { rows: { "QUERY PLAN": { Plan: ExplainNode }[] }[] };
    const trendsRoot = trendsExplain.rows[0]!["QUERY PLAN"][0]!.Plan;
    expect(collectIndexNames(trendsRoot)).toContain("idx_messages_non_pr_event_created_at");
    expect(sumTempBlocks(trendsRoot)).toEqual({ read: 0, written: 0 });
  });
});
