import { and, asc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { ActorsResponse } from "@pier/shared/protocol";

import { isOwnerOrChannelMember } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { findConversation, parseTarget, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, readStates } from "../db/schema.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { mentionsJoin } from "../messages/mentionJoins.ts";

const otherMember = alias(conversationMembers, "other_member");

const columns = {
  id: actors.id,
  handle: actors.handle,
  kind: actors.kind,
  display_name: actors.displayName,
  description: actors.description,
  runtime: actors.runtime,
  avatar_seed: actors.avatarSeed,
  role: actors.role,
};

/**
 * Every person and agent, by handle: whom one can mention or write to, and for
 * an agent what runs it and what it is for. Without `targetText`, each actor also
 * carries `pinned_at` for the caller's direct message with that actor (`null`
 * when unpinned or for the caller itself). Given a conversation the caller can
 * see, only those who can see it too: mentioning anyone else there notifies
 * nobody (`mentionedActorIds`). Unless the caller's mention there puts those it names
 * in the channel (mentionJoins.ts): then also everyone else. For a channel, or a thread
 * under one, those in it and owners are also told, for each, whether it is in the
 * channel and whether their mention puts it there.
 */
export async function listActors(db: DbPool, caller: Pick<Actor, "id" | "kind" | "role">, targetText?: string): Promise<ActorsResponse> {
  if (targetText === undefined) {
    const [listed, pinnedDms] = await Promise.all([
      db.select(columns).from(actors).orderBy(asc(actors.handle)),
      db
        .select({
          actorId: otherMember.actorId,
          pinnedAt: readStates.pinnedAt,
        })
        .from(readStates)
        .innerJoin(conversations, eq(conversations.id, readStates.targetId))
        .innerJoin(
          conversationMembers,
          and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.actorId, caller.id)),
        )
        .innerJoin(
          otherMember,
          and(eq(otherMember.conversationId, conversations.id), ne(otherMember.actorId, caller.id)),
        )
        .where(
          and(
            eq(readStates.actorId, caller.id),
            eq(readStates.targetKind, "conv"),
            isNotNull(readStates.pinnedAt),
            eq(conversations.kind, "dm"),
            isNull(conversations.archivedAt),
          ),
        ),
    ]);
    const pinnedAtByActorId = new Map<string, string>();
    for (const row of pinnedDms) {
      if (row.pinnedAt !== null) {
        pinnedAtByActorId.set(row.actorId, row.pinnedAt.toISOString());
      }
    }
    return {
      actors: listed.map((actor) => ({
        ...actor,
        pinned_at: pinnedAtByActorId.get(actor.id) ?? null,
      })),
    };
  }

  const target = parseTarget(targetText);
  const conversation = await findConversation(db, caller.id, target);
  if (conversation === undefined) {
    // A direct conversation is made by its first message; until then, it would hold the two of them.
    if (target.type === "dm") {
      const found = await db
        .select(columns)
        .from(actors)
        .where(or(eq(actors.id, caller.id), eq(actors.handle, target.handle)))
        .orderBy(asc(actors.handle));
      if (found.some((actor) => actor.handle === target.handle)) return { actors: found };
    }
    throw new ConversationNotFoundError(targetText);
  }

  const [channel] = ["channel", "private", "thread"].includes(conversation.kind)
    ? await db
        .select({ kind: conversations.kind, callerIn: sql<boolean>`EXISTS (SELECT 1 FROM "conversation_members"
          WHERE "conversation_members"."conversation_id" = ${conversation.rootId} AND "conversation_members"."actor_id" = ${caller.id})` })
        .from(conversations)
        .where(eq(conversations.id, conversation.rootId))
    : [];
  // Membership hints in mention suggestions are for members and owners. To anyone else the list says
  // nothing that depends on it, though their mention still puts those it names in a public channel.
  if (channel === undefined || (channel.kind !== "channel" && channel.kind !== "private") || !isOwnerOrChannelMember(caller, channel.callerIn)) {
    return {
      actors: await db
        .select(columns)
        .from(actors)
        .innerJoin(root, eq(root.id, conversation.rootId))
        .where(visibleTo(actors.id))
        .orderBy(asc(actors.handle)),
    };
  }

  const joins = mentionsJoin(caller, channel.kind);
  // Literal SQL: in a select list Drizzle drops table qualifiers from interpolated columns.
  const inChannel = sql<boolean>`EXISTS (SELECT 1 FROM "conversation_members"
    WHERE "conversation_members"."conversation_id" = ${conversation.rootId} AND "conversation_members"."actor_id" = "actors"."id")`;
  const listed = await db
    .select({ ...columns, in_channel: inChannel })
    .from(actors)
    .innerJoin(root, eq(root.id, conversation.rootId))
    // Whom the caller's mention puts in the channel can be mentioned there too.
    .where(joins ? undefined : visibleTo(actors.id))
    .orderBy(asc(actors.handle));
  return {
    actors: listed.map((actor) => ({ ...actor, joins_on_mention: joins && !actor.in_channel && actor.id !== caller.id })),
  };
}
