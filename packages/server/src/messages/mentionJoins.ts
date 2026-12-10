/**
 * A person who mentions someone in a channel, or in a thread under one, puts them in that channel (T-57).
 *
 * - Only a person's mention does: an agent's mention wakes whom it names and changes no one's membership.
 * - In a public channel, any person's mention does. In a private one, only an owner's: joining a private channel
 *   shows its whole history.
 * - A mention in a Task's workroom or a Doc's conversation leaves the members of its Home as they are.
 * - Joining is membership alone: it does not change how the actor is woken there.
 *
 * Each join is recorded in the channel as an event that counts as no news, sent by the person who mentioned.
 */

import { and, asc, eq, inArray, ne, notExists } from "drizzle-orm";

import type { ActorKind, ActorRole } from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations } from "../db/schema.ts";
import { appendMessage, type Message } from "./appendMessage.ts";

/** What a channel's members are put there by. */
export interface ChannelToJoin {
  readonly id: string;
  readonly name: string;
  readonly kind: "channel" | "private";
}

interface Mentioner {
  readonly id: string;
  readonly kind: ActorKind;
  readonly role: ActorRole;
}

/** Metadata of the event that records who a mention put in the channel: their handles. */
const ADDED_BY_MENTION = "added_by_mention";

/**
 * True when the actor's mentions in a channel of this kind put those mentioned, if not in it yet, in the channel.
 * The one rule for sending and for telling the sender beforehand (`listActors`).
 */
export const mentionsJoin = (sender: Pick<Mentioner, "kind" | "role">, channelKind: ChannelToJoin["kind"]): boolean =>
  channelKind === "channel" ? sender.kind === "human" : isOwner(sender);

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
  if (sender.kind !== "human") return undefined;
  if (!["channel", "private", "thread"].includes(conversation.kind)) return undefined;
  const [channel] = await tx
    .select({ id: conversations.id, name: conversations.name, kind: conversations.kind })
    .from(conversations)
    .where(and(eq(conversations.id, conversation.rootId), inArray(conversations.kind, ["channel", "private"])));
  if (channel === undefined || channel.name === null) return undefined;
  const found: ChannelToJoin = { id: channel.id, name: channel.name, kind: channel.kind === "private" ? "private" : "channel" };
  return mentionsJoin(sender, found.kind) ? found : undefined;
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
  if (handles.length === 0) return [];
  const outside = await tx
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(
      and(
        inArray(actors.handle, [...handles]),
        ne(actors.id, sender.id),
        notExists(
          tx
            .select({ one: conversationMembers.actorId })
            .from(conversationMembers)
            .where(and(eq(conversationMembers.conversationId, channel.id), eq(conversationMembers.actorId, actors.id))),
        ),
      ),
    )
    .orderBy(asc(actors.handle));
  if (outside.length === 0) return [];

  const added = await tx
    .insert(conversationMembers)
    .values(outside.map((actor) => ({ conversationId: channel.id, actorId: actor.id })))
    .onConflictDoNothing()
    .returning({ actorId: conversationMembers.actorId });
  const addedIds = new Set(added.map((row) => row.actorId));
  return outside.filter((actor) => addedIds.has(actor.id)).map((actor) => actor.handle);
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
