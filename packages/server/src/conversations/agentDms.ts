/**
 * `GET /api/agent-dms`: the direct conversations of two others the owner may read in the web page (T-235). Only
 * lists them; reading goes through `findConversation` with `observe`, which takes the same conversations.
 */

import { and, desc, eq, notExists, sql } from "drizzle-orm";

import type { AgentDmsResponse } from "@pier/shared/protocol";

import { requireOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { conversationMembers, conversations } from "../db/schema.ts";

export async function listAgentDms(db: DbPool, owner: Actor): Promise<AgentDmsResponse> {
  requireOwnerWebSession(owner, "Only the owner, signed in to the web page, may look on at others' direct conversations.");
  // Literal SQL in the select list, where Drizzle drops table qualifiers from interpolated columns.
  const lastMessageAt = sql<Date | null>`(SELECT max("dm_message"."created_at") FROM "messages" "dm_message"
    WHERE "dm_message"."conversation_id" = "conversations"."id"
       OR "dm_message"."conversation_id" IN (SELECT "dm_thread"."id" FROM "conversations" "dm_thread"
            WHERE "dm_thread"."kind" = 'thread' AND "dm_thread"."parent_conversation_id" = "conversations"."id"))`;
  const rows = await db
    .select({
      id: conversations.id,
      lastSeq: conversations.lastSeq,
      between: sql<string[] | null>`(SELECT array_agg("pair_actor"."handle" ORDER BY "pair_actor"."handle")
        FROM "conversation_members" "pair_member"
        JOIN "actors" "pair_actor" ON "pair_actor"."id" = "pair_member"."actor_id"
        WHERE "pair_member"."conversation_id" = "conversations"."id")`,
      lastMessageAt: sql<string | null>`${lastMessageAt}`,
    })
    .from(conversations)
    .where(
      and(
        eq(conversations.kind, "dm"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(conversationMembers)
            .where(and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.actorId, owner.id))),
        ),
      ),
    )
    .orderBy(sql`${lastMessageAt} DESC NULLS LAST`, desc(conversations.id));
  const dms: AgentDmsResponse["dms"][number][] = [];
  for (const row of rows) {
    const [first, second] = row.between ?? [];
    if (first === undefined || second === undefined || row.lastMessageAt === null) continue;
    dms.push({
      id: row.id,
      between: [first, second],
      last_seq: row.lastSeq,
      last_message_at: new Date(row.lastMessageAt).toISOString(),
    });
  }
  return { dms };
}
