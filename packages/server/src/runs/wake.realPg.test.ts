/**
 * Query-plan regression guard for `findUnreadNeeds` on real PostgreSQL (T-262).
 *
 * Migration 0040 added `actors.archived_at` to a tiny `actors` table (~17 rows, below autoanalyze's
 * 50-row threshold), leaving `pg_stats` with no entry for `archived_at`. PostgreSQL estimates
 * `archived_at IS NULL` with a 0.5% default selectivity, clamping the `agents` CTE estimate to 1 row
 * while it actually returns all active agents. Before T-262, that misestimate flipped Branch 5 into a
 * Nested Loop scanning `messages` once per agent (`loops = N`).
 *
 * This test reproduces that exact unanalyzed-column state, confirms the pre-fix SQL triggers repeated
 * sequential scans of `messages`, and verifies `unreadNeedsQuery` keeps total `Actual Loops` of
 * sequential scans on both `messages` and `read_states` at most 1.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, readStates, tasks } from "../db/schema.ts";
import { createActor, createConversation, createRealPgDatabase, insertTask, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, SELF_WAKE, unreadNeedsQuery } from "./wake.ts";

interface ExplainNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Actual Loops"?: number;
  readonly Plans?: readonly ExplainNode[];
}

interface ExplainJsonRow {
  readonly "QUERY PLAN": readonly [{ readonly Plan: ExplainNode }];
}

/** Accumulates `Actual Loops` across every `Seq Scan` node in the plan tree, keyed by base table name. */
function seqScanLoopsByRelation(root: ExplainNode): Map<string, number> {
  const totals = new Map<string, number>();
  const visit = (node: ExplainNode): void => {
    if (node["Node Type"] === "Seq Scan" && node["Relation Name"] !== undefined) {
      totals.set(node["Relation Name"], (totals.get(node["Relation Name"]) ?? 0) + (node["Actual Loops"] ?? 0));
    }
    for (const child of node.Plans ?? []) visit(child);
  };
  visit(root);
  return totals;
}

/**
 * Frozen pre-T-262 (v54 / PR #229) `findUnreadNeeds` SQL that regressed to scanning `messages` once
 * per active agent when `actors.archived_at` lacked statistics.
 */
function preFixV54UnreadNeedsSql(wakeDepthLimit: number) {
  const selfWakeJson = JSON.stringify(SELF_WAKE);
  return sql`
    WITH "agents" AS MATERIALIZED (
      SELECT ${actors.id} AS "id"
      FROM ${actors}
      WHERE ${actors.kind} = 'agent' AND ${actors.archivedAt} IS NULL
    ),
    "candidates" AS (
      SELECT "cm"."actor_id" AS "agent_id", "cm"."conversation_id" AS "conversation_id"
      FROM ${conversationMembers} AS "cm"
      INNER JOIN "agents" AS "a" ON "a"."id" = "cm"."actor_id"
      INNER JOIN ${conversations} AS "c" ON "c"."id" = "cm"."conversation_id" AND "c"."archived_at" IS NULL
      WHERE "c"."kind" = 'dm'
         OR ("c"."kind" IN ('channel', 'private') AND "cm"."watch_from_seq" IS NOT NULL AND "c"."last_seq" > "cm"."watch_from_seq")
      UNION
      SELECT "rs"."actor_id" AS "agent_id", "rs"."target_id" AS "conversation_id"
      FROM ${readStates} AS "rs"
      INNER JOIN "agents" AS "a" ON "a"."id" = "rs"."actor_id"
      INNER JOIN ${conversations} AS "c" ON "c"."id" = "rs"."target_id" AND "c"."kind" = 'thread' AND "c"."archived_at" IS NULL
      WHERE "rs"."target_kind" = 'conv'
        AND "rs"."following" = true
        AND "c"."last_seq" > GREATEST("rs"."last_read_seq", "rs"."last_delivered_seq", coalesce("rs"."replies_wake_after_seq", 0))
      UNION
      SELECT "t"."assignee_id" AS "agent_id", "t"."workroom_conversation_id" AS "conversation_id"
      FROM ${tasks} AS "t"
      INNER JOIN "agents" AS "a" ON "a"."id" = "t"."assignee_id"
      INNER JOIN ${conversations} AS "c" ON "c"."id" = "t"."workroom_conversation_id" AND "c"."kind" = 'task' AND "c"."archived_at" IS NULL
      LEFT JOIN ${readStates} AS "rs"
        ON "rs"."actor_id" = "t"."assignee_id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "c"."id"
      WHERE "c"."last_seq" > GREATEST(coalesce("rs"."last_read_seq", 0), coalesce("rs"."last_delivered_seq", 0))
        AND (
          "t"."status" IN ('in_progress', 'todo')
          OR EXISTS (
            SELECT 1 FROM ${messages} AS "m"
            WHERE "m"."conversation_id" = "c"."id"
              AND "m"."conv_seq" > GREATEST(coalesce("rs"."last_read_seq", 0), coalesce("rs"."last_delivered_seq", 0))
              AND "m"."kind" = 'chat'
              AND "m"."sender_id" <> "t"."assignee_id"
              AND "m"."wake_depth" < ${wakeDepthLimit}
          )
        )
      UNION
      SELECT "t"."waiting_for_id" AS "agent_id", "t"."workroom_conversation_id" AS "conversation_id"
      FROM ${tasks} AS "t"
      INNER JOIN "agents" AS "a" ON "a"."id" = "t"."waiting_for_id"
      WHERE "t"."status" = 'waiting' AND "t"."waiting_for_id" IS NOT NULL
      UNION
      SELECT "target"."actor_id" AS "agent_id", "m"."conversation_id" AS "conversation_id"
      FROM (
        SELECT "msg"."conversation_id", "msg"."conv_seq", "msg"."sender_id", "msg"."kind", "msg"."mentions"
        FROM ${messages} AS "msg"
        WHERE ("msg"."kind" = 'chat' AND cardinality("msg"."mentions") > 0 AND "msg"."wake_depth" < ${wakeDepthLimit})
           OR ("msg"."kind" = 'event' AND "msg"."metadata" @> ${selfWakeJson}::jsonb)
      ) AS "m"
      CROSS JOIN LATERAL unnest(
        CASE
          WHEN "m"."kind" = 'chat' THEN "m"."mentions"
          ELSE ARRAY["m"."sender_id"]
        END
      ) AS "target"("actor_id")
      INNER JOIN "agents" AS "a" ON "a"."id" = "target"."actor_id"
      LEFT JOIN ${readStates} AS "rs"
        ON "rs"."actor_id" = "a"."id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "m"."conversation_id"
      WHERE (
          ("m"."kind" = 'chat' AND "m"."sender_id" <> "a"."id")
          OR ("m"."kind" = 'event' AND "m"."sender_id" = "a"."id")
        )
        AND "m"."conv_seq" > GREATEST(coalesce("rs"."last_read_seq", 0), coalesce("rs"."last_delivered_seq", 0))
    )
    SELECT "candidates"."agent_id", "candidates"."conversation_id"
    FROM "candidates"
  `;
}

let server: RealPgDatabase;
let database: Database;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
});

afterAll(async () => {
  await server.drop();
});

describe("findUnreadNeeds PostgreSQL query plan (T-262)", () => {
  it("scans messages and read_states at most once even when actors.archived_at lacks statistics", async () => {
    const AGENT_COUNT = 16;
    const workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    const agentIds = [workspace.agentId];

    await database.db.transaction(async (tx) => {
      for (let i = 1; i < AGENT_COUNT; i += 1) {
        const agent = await createActor(tx, "agent", {
          defaultRunnerId: workspace.runnerId,
          runtime: "claude",
        });
        agentIds.push(agent.id);
      }

      // Create enough conversations, tasks, messages (with mentions and self-wakes), and read_states
      // to match realistic planner thresholds.
      const taskWorkrooms: { readonly convId: string; readonly assigneeId: string }[] = [];
      for (let i = 0; i < 120; i += 1) {
        const assigneeId = agentIds[i % agentIds.length]!;
        const task = await insertTask(tx, workspace.ownerId, {
          homeId: workspace.channelId,
          assigneeId,
          status: i < 112 ? "done" : "in_progress",
        });
        taskWorkrooms.push({ convId: task.workroomId, assigneeId });
      }

      const body = "m".repeat(320);
      const messageRows: (typeof messages.$inferInsert)[] = [];
      const readStateRows: (typeof readStates.$inferInsert)[] = [];

      for (let i = 0; i < taskWorkrooms.length; i += 1) {
        const { convId, assigneeId } = taskWorkrooms[i]!;
        const perConv = 25;
        for (let seq = 1; seq <= perConv; seq += 1) {
          const isSelfWake = seq === 10 && i % 4 === 0;
          const hasMention = !isSelfWake && seq % 4 === 0;
          const mentionedId = agentIds[(i + seq) % agentIds.length]!;
          messageRows.push({
            conversationId: convId,
            convSeq: seq,
            senderId: isSelfWake ? assigneeId : seq % 2 === 0 ? workspace.ownerId : assigneeId,
            kind: isSelfWake ? "event" : "chat",
            content: body,
            mentions: hasMention ? [mentionedId] : [],
            metadata: isSelfWake ? SELF_WAKE : {},
            wakeDepth: 0,
            countsUnread: !isSelfWake,
            breaksFreshness: !isSelfWake,
          });
        }
        readStateRows.push({
          actorId: assigneeId,
          targetKind: "conv",
          targetId: convId,
          lastReadSeq: perConv,
          lastDeliveredSeq: perConv,
          following: true,
        });
      }

      for (let i = 0; i < messageRows.length; i += 500) {
        await tx.insert(messages).values(messageRows.slice(i, i + 500));
      }
      await tx.execute(sql`
        UPDATE ${conversations} AS "c"
        SET "last_seq" = "sub"."max_seq", "last_chat_seq" = "sub"."max_seq"
        FROM (SELECT "conversation_id", max("conv_seq") AS "max_seq" FROM ${messages} GROUP BY "conversation_id") AS "sub"
        WHERE "c"."id" = "sub"."conversation_id"
      `);
      await tx.insert(readStates).values(readStateRows).onConflictDoNothing();
      // Catch up every agent on every conversation so the fixture is idle (0 unread needs).
      await tx.execute(sql`
        INSERT INTO ${readStates} ("actor_id", "target_kind", "target_id", "last_read_seq", "last_delivered_seq", "following")
        SELECT "a"."id", 'conv', "c"."id", "c"."last_seq", "c"."last_seq", false
        FROM ${actors} AS "a"
        CROSS JOIN ${conversations} AS "c"
        WHERE "a"."kind" = 'agent'
        ON CONFLICT ("actor_id", "target_kind", "target_id") DO NOTHING
      `);

      // Also add a few DMs so Branch 1 exercises its join.
      for (const agentId of agentIds) {
        const dmKey = [workspace.ownerId, agentId].toSorted().join(":");
        await createConversation(tx, { kind: "dm", dmKey }, [workspace.ownerId, agentId]);
      }
    });

    // Populate statistics on all tables, then recreate `actors.archived_at` without analyzing `actors`
    // to reproduce the exact post-migration-0040 state where `pg_stats` has no entry for `archived_at`.
    await database.db.execute(sql`ANALYZE`);
    await database.db.execute(sql`ALTER TABLE "actors" DROP COLUMN "archived_at"`);
    await database.db.execute(sql`ALTER TABLE "actors" ADD COLUMN "archived_at" timestamp with time zone`);
    await database.db.execute(
      sql`ALTER TABLE "actors" ADD CONSTRAINT "actors_archived_agent_check" CHECK ("actors"."archived_at" IS NULL OR "actors"."kind" = 'agent')`,
    );

    // 1. Confirm the frozen pre-fix v54 query reproduces the multi-scan regression on this exact fixture.
    const oldExplain = (await database.db.execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${preFixV54UnreadNeedsSql(DEFAULT_WAKE_DEPTH_LIMIT)}`,
    )) as { readonly rows: readonly ExplainJsonRow[] };
    const oldRoot = oldExplain.rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    expect(oldRoot).toBeDefined();
    const oldSeqLoops = seqScanLoopsByRelation(oldRoot!);
    expect(oldSeqLoops.get("messages") ?? 0).toBeGreaterThan(1);

    // 2. Verify the fixed `unreadNeedsQuery` scans `messages` and `read_states` at most once.
    const newExplain = (await database.db.execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${unreadNeedsQuery(DEFAULT_WAKE_DEPTH_LIMIT)}`,
    )) as { readonly rows: readonly ExplainJsonRow[] };
    const newRoot = newExplain.rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    expect(newRoot).toBeDefined();
    const newSeqLoops = seqScanLoopsByRelation(newRoot!);
    expect(newSeqLoops.get("messages") ?? 0).toBeLessThanOrEqual(1);
    expect(newSeqLoops.get("read_states") ?? 0).toBeLessThanOrEqual(1);

    // 3. Sanity-check that `findNeeds` itself returns idle empty results cleanly.
    expect(await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).toEqual([]);
  });
});
