import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { ChannelsResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { conversationMembers, conversations, readStates } from "../db/schema.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "./access.ts";
import { guidesOf } from "./guides.ts";

/**
 * The channels the actor can see, public and private, by name, with how many agents in each watch it and how
 * many are on standby, when the caller pinned it and where they put it in their sidebar, the guide bound to each
 * when the actor can see it, and the GitHub repositories it follows (conversations/channelRepos.ts).
 *
 * Open channels only by default; pass `{ archived: "include" }` to also include archived visible channels.
 */
export async function listChannels(
  db: DbPool,
  actor: Actor,
  options: { readonly archived?: "include" | undefined } = {},
): Promise<ChannelsResponse> {
  const includeArchived = options.archived === "include";
  const channels = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      former_names: conversations.formerNames,
      githubRepos: conversations.githubRepos,
      advisors: conversations.advisors,
      target: targetFor(actor.id),
      archivedAt: conversations.archivedAt,
      // Literal SQL: in a select list, Drizzle drops table qualifiers from interpolated columns.
      watching_count: sql<number>`(SELECT count(*) FROM "conversation_members" "watcher"
        JOIN "actors" "watcher_actor" ON "watcher_actor"."id" = "watcher"."actor_id"
        WHERE "watcher"."conversation_id" = "conversations"."id" AND "watcher_actor"."kind" = 'agent'
          AND "watcher"."watch_from_seq" IS NOT NULL)`.mapWith(Number),
      standby_count: sql<number>`(SELECT count(*) FROM "conversation_members" "waiter"
        JOIN "actors" "waiter_actor" ON "waiter_actor"."id" = "waiter"."actor_id"
        WHERE "waiter"."conversation_id" = "conversations"."id" AND "waiter_actor"."kind" = 'agent'
          AND "waiter"."watch_from_seq" IS NULL)`.mapWith(Number),
      member: sql<boolean>`EXISTS (
        SELECT 1 FROM ${conversationMembers}
         WHERE ${conversationMembers.conversationId} = ${conversations.id} AND ${conversationMembers.actorId} = ${actor.id}
      )`,
      pinnedAt: readStates.pinnedAt,
      sidebarPosition: readStates.sidebarPosition,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(
        eq(readStates.actorId, actor.id),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, conversations.id),
      ),
    )
    .where(
      and(
        inArray(conversations.kind, ["channel", "private"]),
        includeArchived ? undefined : isNull(conversations.archivedAt),
        visibleTo(actor.id),
      ),
    )
    .orderBy(asc(conversations.name), desc(conversations.archivedAt));
  const guides = await guidesOf(db, actor.id, channels.map((channel) => channel.id));
  return {
    channels: channels.map(({ pinnedAt, sidebarPosition, archivedAt, githubRepos, ...channel }) => ({
      ...channel,
      github_repos: githubRepos.map((each) => each.repo),
      ...(archivedAt === null ? {} : { archived_at: archivedAt.toISOString() }),
      guide: guides.get(channel.id) ?? null,
      pinned_at: archivedAt !== null || pinnedAt === null ? null : pinnedAt.toISOString(),
      sidebar_position: archivedAt !== null ? null : sidebarPosition,
    })),
  };
}
