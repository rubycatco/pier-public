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
import { actorNamed } from "./handles.ts";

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
  former_handles: actors.formerHandles,
};

/** Archived agents are left out of every list unless asked for with `archived: "include"` (actors/agentArchive.ts). */
const notArchived = isNull(actors.archivedAt);

/**
 * Every person and agent, by handle: whom one can mention or write to, and for
 * an agent what runs it and what it is for. Without `targetText`, each actor also
 * carries `pinned_at` and `sidebar_position` for the caller's direct message with
 * that actor (`null` when unpinned or unplaced, and for the caller itself). Given a
 * conversation the caller can see, only those who can see it too: mentioning anyone else there notifies
 * nobody (`mentionedActorIds`). Unless the caller's mention there puts those it names
 * in the channel (mentionJoins.ts): then also everyone else. For a channel, or a thread
 * under one, those in it and owners are also told, for each, whether it is in the
 * channel and whether their mention puts it there.
 */
export async function listActors(
  db: DbPool,
  caller: Pick<Actor, "id" | "kind" | "role">,
  targetText?: string,
  options: { readonly archived?: "include" | undefined } = {},
): Promise<ActorsResponse> {
  if (targetText === undefined) {
    const [listed, placedDms] = await Promise.all([
      db
        .select({ ...columns, archivedAt: actors.archivedAt })
        .from(actors)
        .where(options.archived === "include" ? undefined : notArchived)
        .orderBy(asc(actors.handle)),
      db
        .select({
          actorId: otherMember.actorId,
          pinnedAt: readStates.pinnedAt,
          sidebarPosition: readStates.sidebarPosition,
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
            or(isNotNull(readStates.pinnedAt), isNotNull(readStates.sidebarPosition)),
            eq(conversations.kind, "dm"),
            isNull(conversations.archivedAt),
          ),
        ),
    ]);
    const placedByActorId = new Map(placedDms.map((row) => [row.actorId, row]));
    return {
      actors: listed.map(({ archivedAt, ...actor }) => ({
        ...actor,
        pinned_at: placedByActorId.get(actor.id)?.pinnedAt?.toISOString() ?? null,
        sidebar_position: placedByActorId.get(actor.id)?.sidebarPosition ?? null,
        archived_at: archivedAt?.toISOString() ?? null,
      })),
    };
  }

  // Asked for with archived agents: each actor says whether it is archived, and an archived one joins no channel.
  const include = options.archived === "include";
  const scoped = include ? undefined : notArchived;
  const targetColumns = { ...columns, archivedAt: actors.archivedAt };
  const withArchived = <T extends { readonly archivedAt: Date | null }>({ archivedAt, ...actor }: T): Omit<T, "archivedAt"> & { archived_at?: string | null } =>
    include ? { ...actor, archived_at: archivedAt?.toISOString() ?? null } : actor;
  const target = parseTarget(targetText);
  const conversation = await findConversation(db, caller.id, target);
  if (conversation === undefined) {
    // A direct conversation is made by its first message; until then, it would hold the two of them.
    if (target.type === "dm") {
      const found = await db
        .select(targetColumns)
        .from(actors)
        .where(and(or(eq(actors.id, caller.id), actorNamed(target.handle)), scoped))
        .orderBy(asc(actors.handle));
      // Another than the caller, or the caller by its handle: `@old` names whoever had it (actors/handles.ts).
      if (found.some((actor) => actor.id !== caller.id || actor.handle === target.handle)) return { actors: found.map(withArchived) };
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
  // Membership hints in mention suggestions are for members and the owner. To anyone else the list says
  // nothing that depends on it.
  if (channel === undefined || (channel.kind !== "channel" && channel.kind !== "private") || !isOwnerOrChannelMember(caller, channel.callerIn)) {
    const visible = await db
      .select(targetColumns)
      .from(actors)
      .innerJoin(root, eq(root.id, conversation.rootId))
      .where(and(visibleTo(actors.id), scoped))
      .orderBy(asc(actors.handle));
    return { actors: visible.map(withArchived) };
  }

  const joins = mentionsJoin(caller);
  // Literal SQL: in a select list Drizzle drops table qualifiers from interpolated columns.
  const inChannel = sql<boolean>`EXISTS (SELECT 1 FROM "conversation_members"
    WHERE "conversation_members"."conversation_id" = ${conversation.rootId} AND "conversation_members"."actor_id" = "actors"."id")`;
  const listed = await db
    .select({ ...targetColumns, in_channel: inChannel })
    .from(actors)
    .innerJoin(root, eq(root.id, conversation.rootId))
    // Whom the caller's mention puts in the channel can be mentioned there too.
    .where(joins ? scoped : and(visibleTo(actors.id), scoped))
    .orderBy(asc(actors.handle));
  return {
    actors: listed.map((actor) => ({
      ...withArchived(actor),
      joins_on_mention: joins && !actor.in_channel && actor.id !== caller.id && actor.archivedAt === null,
    })),
  };
}
