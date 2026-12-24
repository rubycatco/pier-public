/**
 * The owner who mentions someone in a channel, or in a thread under one, puts them in that channel (T-57).
 *
 * - Only the owner's mention does, in a public channel and a private one alike: an agent's mention wakes whom it
 *   names and changes no one's membership. Joining a private channel shows its whole history.
 * - A mention in a Task's workroom or a Doc's conversation leaves the members of its Home as they are.
 * - Joining is membership alone: it does not change how the actor is woken there.
 *
 * Each join is recorded in the channel as an event that counts as no news, sent by the owner who mentioned.
 *
 * The join and its event ("`added @b to #x`") are written in the transaction that sends the message, adding the
 * actor to `conversation_members`. The event does not trip the Freshness Gate and mentions nobody. Resending with the
 * same idempotency key adds nobody and records no second event.
 *
 * For a channel and its threads, `GET /api/actors?target=` (actors/listActors.ts) returns `in_channel` and
 * `joins_on_mention` for each actor, so the composer can warn before sending. Only members who can see the channel
 * and the owner get these fields (docs/DESIGN.md §4.5 says how this differs from the member list); for everyone
 * else the list and its order do not depend on who has joined.
 */

import { and, asc, eq, inArray, isNull, ne, notExists } from "drizzle-orm";

import type { ActorKind, ActorRole } from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations } from "../db/schema.ts";
import { appendMessage, type Message } from "./appendMessage.ts";
import { actorsNamed } from "../actors/handles.ts";

/** What a channel's members are put there by. */
export interface ChannelToJoin {
  readonly id: string;
  readonly name: string;
}

interface Mentioner {
  readonly id: string;
  readonly kind: ActorKind;
  readonly role: ActorRole;
}

/** Metadata of the event that records who a mention put in the channel: their handles. */
const ADDED_BY_MENTION = "added_by_mention";

/**
 * True when the actor's mentions in a channel put those mentioned, if not in it yet, in the channel. The one rule
 * for sending and for telling the sender beforehand (`listActors`).
 */
export const mentionsJoin = (sender: Pick<Mentioner, "kind" | "role">): boolean => isOwner(sender);

/**
 * The channel a mention in the conversation would put people in, when the sender's mentions there do that: the
 * channel itself, or the channel above a thread. Nothing for a direct conversation, a Task's workroom, a Doc's
 * conversation or a thread under one of those.
 */
export async function channelJoinedByMention(
  tx: DbTx,
  sender: Pick<Mentioner, "kind" | "role">,
  conversation: { readonly kind: string; readonly rootId: string },
): Promise<ChannelToJoin | undefined> {
  if (!mentionsJoin(sender)) return undefined;
  if (!["channel", "private", "thread"].includes(conversation.kind)) return undefined;
  const [channel] = await tx
    .select({ id: conversations.id, name: conversations.name })
    .from(conversations)
    .where(and(eq(conversations.id, conversation.rootId), inArray(conversations.kind, ["channel", "private"])));
  if (channel === undefined || channel.name === null) return undefined;
  return { id: channel.id, name: channel.name };
}

/**
 * Puts those the handles name in the channel, unless they are in it already or are the sender: the handles of those
 * it put there. Call it holding the channel's lock, before working out whom the message mentions: in a private
 * channel only those in it can be mentioned.
 */
export async function joinMentioned(
  tx: DbTx,
  sender: Pick<Mentioner, "id">,
  channel: ChannelToJoin,
  handles: readonly string[],
): Promise<readonly string[]> {
  const outside = await namedOutside(tx, sender, channel, handles);
  if (outside.length === 0) return [];

  const added = await tx
    .insert(conversationMembers)
    .values(outside.map((actor) => ({ conversationId: channel.id, actorId: actor.id })))
    .onConflictDoNothing()
    .returning({ actorId: conversationMembers.actorId });
  const addedIds = new Set(added.map((row) => row.actorId));
  return outside.filter((actor) => addedIds.has(actor.id)).map((actor) => actor.handle);
}

/** Those the handles name whom the sender's mention puts in the channel: not in it yet, and not the sender. */
export async function namedOutside(
  tx: DbTx,
  sender: Pick<Mentioner, "id">,
  channel: Pick<ChannelToJoin, "id">,
  handles: readonly string[],
): Promise<{ readonly id: string; readonly handle: string }[]> {
  if (handles.length === 0) return [];
  return tx
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(
      and(
        actorsNamed([...handles]),
        ne(actors.id, sender.id),
        // A mention puts no archived agent anywhere: it is told it is archived instead (runs/notWoken.ts).
        isNull(actors.archivedAt),
        notExists(
          tx
            .select({ one: conversationMembers.actorId })
            .from(conversationMembers)
            .where(and(eq(conversationMembers.conversationId, channel.id), eq(conversationMembers.actorId, actors.id))),
        ),
      ),
    )
    .orderBy(asc(actors.handle));
}

/** Records in the channel that the sender's mention put these in it. After the message that did. */
export function recordJoin(
  tx: DbTx,
  sender: Pick<Mentioner, "id">,
  channel: ChannelToJoin,
  joined: readonly string[],
  wakeDepth: number,
): Promise<Message> {
  return appendMessage(tx, {
    conversationId: channel.id,
    senderId: sender.id,
    kind: "event",
    content: `added ${joined.map((handle) => `@${handle}`).join(", ")} to #${channel.name}`,
    metadata: { [ADDED_BY_MENTION]: joined },
    wakeDepth,
    // A record of who is in the channel now. It names them without mentioning them, and is no news to count.
    countsUnread: false,
    breaksFreshness: false,
  });
}
