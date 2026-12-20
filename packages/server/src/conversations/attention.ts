/**
 * What wakes an agent in a channel, and in a thread (docs/DESIGN.md §4.5).
 *
 * An agent in a channel is on standby there unless it watches it: then a person's new message there wakes it,
 * whoever the message names. On standby, a mention, a Task, or a reply in a thread it follows wakes it. Following a
 * thread is the same switch for a thread: an agent follows one it wrote in or was named in, until it stops.
 *
 * Standby is the default, and what an agent has when it joins a channel. A watching agent is woken (0 to N of them per
 * message) only by a person's top-level message posted after it began to watch (`conversation_members.watch_from_seq`);
 * watching again does not move that start. A top-level message by an agent wakes no watcher, and the hop limit holds
 * as always. When a thread is made, the root message's author and everyone it mentions follow it; being mentioned
 * there again, or posting there, follows it again. A thread followed again does not wake for the replies said while it
 * was not (`read_states.replies_wake_after_seq`): they stay unread, with no catch-up wake. Removing an agent from a
 * channel drops its watching with the membership.
 *
 * The one switch is `pier watch <channel|thread> [@handle] [--off]` (`POST /api/conversations/:target/watch`). For a
 * channel it acts only on an agent already in it: joining is the add-member operation, never a side effect of this,
 * above all in private channels. For a thread it acts on people too; a thread not followed no longer reaches the
 * inbox, but `pier read` still reads it. An agent sets its own. An owner sets it for any agent: the channel or thread
 * is looked up among what that agent sees, so private channels the owner is not in work too; `@handle:<seq>` alone is
 * looked up among the owner's own direct conversations, the agent's own are named by id, and the answer names the
 * thread by id when the owner does not see it. An admin agent sets another agent's watching of a channel only, in
 * channels both of them see, never a thread, and each change leaves a record in the channel (§4.5 item 6).
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import type { MessageDto, WatchResponse } from "@pier/shared/protocol";

import { isAdminAgent, isOwnerOrAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversationMembers, conversations, messages, readStates } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, ForbiddenError, InvalidRequestError } from "../errors.ts";
import { assertNotArchived, ensureThread, findConversation, parseTarget, refuseDirectThread } from "./access.ts";
import { holdCaller, recordChannelChange } from "./channelAdmin.ts";
import { follow, unfollow } from "./readState.ts";
import { withdrawAttention } from "../obligations/settle.ts";
import { actorNamed } from "../actors/handles.ts";

/** The handles of the agents in the channel that are on standby there, by handle. */
export async function standingBy(db: DbPool | DbTx, channelId: string): Promise<string[]> {
  const rows = await db
    .select({ handle: actors.handle })
    .from(conversationMembers)
    .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
    .where(
      and(eq(conversationMembers.conversationId, channelId), eq(actors.kind, "agent"), isNull(conversationMembers.watchFromSeq)),
    )
    .orderBy(asc(actors.handle));
  return rows.map((row) => row.handle);
}

async function actorByHandle(tx: DbTx, handle: string): Promise<{ readonly id: string; readonly handle: string; readonly kind: "human" | "agent" }> {
  const bare = handle.replace(/^@/, "");
  const [actor] = await tx.select({ id: actors.id, handle: actors.handle, kind: actors.kind }).from(actors).where(actorNamed(bare));
  if (actor === undefined) throw new InvalidRequestError(`No one is called @${bare}.`);
  return actor;
}

const adminInChannelsOnly = (): ForbiddenError =>
  new ForbiddenError("An admin agent changes what another agent watches in a channel, not in a thread: the agent follows a thread itself.");

/** The answer to it, and its record in the channel when it was done for another agent and changed something. */
/** What setWatching did: the answer, the conversation it was done in, and the event a change done for another recorded there. */
export type WatchChange = WatchResponse & { readonly conversationId: string; readonly event?: MessageDto | undefined };

/**
 * Starts or stops an agent watching a channel, or an actor following a thread. Of a channel, only an agent that is in
 * it: watching is about what wakes it, and joining is done by adding it. Anyone does it for themselves; an owner also
 * for any agent; an admin agent for another agent in a channel both of them see (not in a thread). Done for another,
 * a change to a channel is recorded there. Doing what is already so changes nothing, so watching again keeps where it
 * began.
 */
export async function setWatching(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "handle" | "role" | "run">,
  options: { readonly target: string; readonly handle?: string | undefined; readonly on: boolean },
): Promise<WatchChange> {
  const wakeDepth = await holdCaller(tx, caller);
  const target = parseTarget(options.target);
  const subject = options.handle === undefined ? caller : await actorByHandle(tx, options.handle);
  const forAnother = subject.id !== caller.id;
  const asAdmin = forAnother && isAdminAgent(caller);
  if (forAnother && !(isOwnerOrAdminAgent(caller) && subject.kind === "agent")) {
    throw new ForbiddenError("Each one watches for itself; an owner may also do it for any agent, and an admin agent for another agent in a channel.");
  }
  if (asAdmin && target.type === "thread") throw adminInChannelsOnly();
  // As the one it is for sees it: an owner manages an agent's channels, private ones it is not in among them, and
  // stops it following only where it can follow. An admin agent, only where it sees too: elsewhere, as if the channel
  // did not exist. But `@handle:<seq>` is the caller's own direct conversation with `@handle`, whoever it is done for:
  // the agent's with the same `@handle` may have a message of that number too. The agent's own is named by its id.
  const resolver = target.type === "thread" && target.handle !== undefined ? caller : subject;
  if (target.type === "thread") await ensureThread(tx, resolver.id, target);
  const named = await findConversation(tx, resolver.id, target);
  const conversation =
    named === undefined || resolver.id === subject.id ? named : await findConversation(tx, subject.id, { type: "id", id: named.id });
  if (conversation === undefined) throw new ConversationNotFoundError(options.target);
  if (asAdmin && (await findConversation(tx, caller.id, target))?.id !== conversation.id) throw new ConversationNotFoundError(options.target);
  // Named by its id, a thread passes the check on the target above: the conversation it resolved to decides.
  if (asAdmin && conversation.kind !== "channel" && conversation.kind !== "private") throw adminInChannelsOnly();
  // A thread under a direct message gets no new replies (T-669): there is nothing to follow there. After the checks
  // above, so that one who does not see it is told nothing of it.
  refuseDirectThread(conversation, options.target);

  if (conversation.kind === "channel" || conversation.kind === "private") {
    if (subject.kind !== "agent") {
      throw new InvalidRequestError(
        `@${subject.handle} is a person. Only an agent watches a channel: watching is about what wakes it. A person's channels are those they are in.`,
      );
    }
    // The channel's conversation lock, then its row, as renaming takes them; `last_seq` is then where the next message
    // comes after.
    await lockConversationsInOrder(tx, [conversation.id]);
    const [channel] = await tx
      .select({ lastSeq: conversations.lastSeq, archivedAt: conversations.archivedAt })
      .from(conversations)
      .where(eq(conversations.id, conversation.id))
      .for("no key update");
    if (channel === undefined || channel.archivedAt !== null) {
      throw new ConversationArchivedError(conversation.target);
    }
    const [before] = await tx
      .select({ watchFromSeq: conversationMembers.watchFromSeq })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, conversation.id), eq(conversationMembers.actorId, subject.id)));
    const changed = await tx
      .update(conversationMembers)
      .set({ watchFromSeq: options.on ? sql`coalesce(${conversationMembers.watchFromSeq}, ${channel?.lastSeq ?? 0})` : null })
      .where(and(eq(conversationMembers.conversationId, conversation.id), eq(conversationMembers.actorId, subject.id)))
      .returning({ watchFromSeq: conversationMembers.watchFromSeq });
    if (changed.length === 0) {
      throw new InvalidRequestError(
        `@${subject.handle} is not in ${conversation.target}. Only an agent in a channel watches it: an owner or an admin agent adds it first (pier channels add).`,
      );
    }
    const nowWatching = changed[0]?.watchFromSeq !== null;
    const wasWatching = before !== undefined && before.watchFromSeq !== null;
    if (!nowWatching) await withdrawAttention(tx, subject.id, conversation.id, "watched");
    const name = conversation.target;
    const event =
      forAnother && nowWatching !== wasWatching
        ? await recordChannelChange(tx, caller, conversation.id, nowWatching ? `set @${subject.handle} to watch ${name}` : `set @${subject.handle} to standby in ${name}`, wakeDepth)
        : undefined;
    return { target: conversation.target, handle: subject.handle, watching: nowWatching, conversationId: conversation.id, event };
  }

  if (conversation.kind !== "thread") {
    throw new InvalidRequestError(
      `${conversation.target} is not a channel or a thread. A direct message always wakes an agent, and a Task's workroom wakes whoever has the Task.`,
    );
  }
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(conversation.target);
  await lockConversationsInOrder(tx, [conversation.id, conversation.rootId]);
  await assertNotArchived(tx, conversation, conversation.target);
  if (options.on) await follow(tx, [subject.id], conversation.id);
  else {
    // Owed rows before the read state, the order a turn's acknowledgement takes them in (runs/runLifecycle.ts), so the
    // two never wait on each other (Codex on PR #600).
    await withdrawAttention(tx, subject.id, conversation.id, "follower");
    await unfollow(tx, subject.id, conversation.id);
  }
  const [state] = await tx
    .select({ following: readStates.following })
    .from(readStates)
    .where(and(eq(readStates.actorId, subject.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversation.id)));
  // A thread under a direct message reads differently to each of its two (`@<the other one>:<seq>`), and the agent's
  // `@owner:60` is the owner's own conversation when the owner sends it back: told to the caller as the caller
  // addresses it, or, when the caller does not see it, by its parent's id and the message's number, which names it for
  // the agent when sent back. A channel's thread reads the same to everyone who sees it.
  const perReader = forAnother && conversation.target.startsWith("@");
  const told = perReader
    ? ((await findConversation(tx, caller.id, { type: "id", id: conversation.id }))?.target ?? (await immutableThreadTarget(tx, conversation.id)))
    : conversation.target;
  return { target: told, handle: subject.handle, watching: state?.following ?? false, conversationId: conversation.id };
}

/** `<parent id>:<seq>` for a thread: what names it for whoever sees it, however its parent is called. */
async function immutableThreadTarget(tx: DbTx, threadId: string): Promise<string> {
  const [row] = await tx
    .select({ parentId: conversations.parentConversationId, seq: messages.convSeq })
    .from(conversations)
    .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
    .where(eq(conversations.id, threadId));
  return row?.parentId == null ? threadId : `${row.parentId}:${row.seq}`;
}
