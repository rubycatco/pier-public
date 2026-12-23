/**
 * Says so when the limit on agents waking agents kept something from waking an agent
 * (docs/DESIGN.md §4.5).
 *
 * A message that deep in a chain is stored and counts as unread like any other,
 * and wakes nobody. Without a word about it, its sender believes the other agent
 * was called and the two wait for each other. So the sender is told in the answer
 * to its request, and a line in the conversation tells the people there. Only
 * when an agent would in fact have been woken: when the message is on record as
 * calling on it (obligations/, T-1136). Which limit held goes by why it does:
 * what happened to a Task wakes its agent further along than chat (`hopLimitFor`),
 * so one brief can wake whoever has the Task and not the third agent it names.
 *
 * It covers a message, a Task change (assignment, handover, approval, an
 * upstream Task completing) and a Doc comment that would have woken an agent
 * and did not, only because `wake_depth` reached the limit. Nothing is said for a
 * message that would wake nobody, for an `@` mention of a person, or below the limit;
 * a resend with the same idempotency key leaves no second line.
 *
 * ① The sender's receipt carries `not_woken: {handles, hop, limit, task_limit}`,
 * where `limit` is the one that held: L before hop 4L, 4L from there on. The CLI
 * words it ("@x is not woken by it: this is hop 5 since a person's message, and
 * from hop 4 on what agents say wakes no agents; changes to Tasks ... still do
 * below hop 16", from hop 16 "nothing agents do wakes an agent, changes to Tasks
 * included"), and with an older server that sends no `task_limit` says "from
 * hop 4 on agents wake no agents". ② The conversation gets an event people see,
 * "did not wake @x with [12]: …", which wakes nobody and is not unread. The wake
 * trace (`not_woken` in `wake_traces`) records `{hop, limit, task_limit}` in its
 * `detail`, and the page says from it which limit held.
 */

import { and, asc, eq, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";

import { hopLimitReason, type NotWoken, type ObligationReason } from "@pier/shared/protocol";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, obligations, readStates } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { channelJoinedByMention } from "../messages/mentionJoins.ts";
import { mentionedHandles } from "../messages/mentions.ts";
import { notHeldByItsTask } from "../obligations/owed.ts";
import { hopLimitFor } from "../obligations/owedBy.ts";
import { readStateOf, taskWakeDepthLimit } from "./wake.ts";
import { writeTraces } from "./wakeTraces.ts";
import { actorsNamed } from "../actors/handles.ts";

/**
 * The agents the message calls on, however many hops it is from a person's, by handle, and why: those on record as
 * owing it a response (obligations/record.ts), whether they still do or have responded since. Not one it no longer
 * calls on, as when the reply was passed to a Task, nor the sender of its own wake, which no limit holds.
 */
export function agentsWokenBy(
  executor: DbPool | DbTx,
  messageId: string,
): Promise<{ readonly id: string; readonly handle: string; readonly reason: ObligationReason }[]> {
  return executor
    .select({ id: actors.id, handle: actors.handle, reason: obligations.reason })
    .from(obligations)
    .innerJoin(actors, and(eq(actors.id, obligations.debtorId), eq(actors.kind, "agent"), isNull(actors.archivedAt)))
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(
      and(
        eq(obligations.causeId, messageId),
        ne(obligations.reason, "own_wake"),
        or(isNull(obligations.settledAt), inArray(obligations.settledHow, ["given", "read", "answered"])),
        notHeldByItsTask(),
        isNotArchived,
        visibleTo(actors.id),
      ),
    )
    .orderBy(asc(actors.handle));
}

/**
 * For the messages just stored in this transaction: who they would have woken and did not, because they are
 * `wakeDepthLimit` hops or more from a person's message, or `taskWakeDepthLimit` for what happened to a Task.
 * Each such message gets a line after it, in the name of whoever sent it, that wakes nobody and is nobody's
 * unread. Undefined when nobody was kept from waking.
 */
export async function sayWhoWasNotWoken(
  tx: DbTx,
  messageIds: readonly string[],
  wakeDepthLimit: number,
  now: Date = new Date(),
): Promise<NotWoken | undefined> {
  const handles = new Set<string>();
  const taskLimit = taskWakeDepthLimit(wakeDepthLimit);
  let hop = 0;
  for (const id of messageIds) {
    const [message] = await tx
      .select({ conversationId: messages.conversationId, convSeq: messages.convSeq, senderId: messages.senderId, wakeDepth: messages.wakeDepth })
      .from(messages)
      .where(eq(messages.id, id));
    if (message === undefined || message.wakeDepth < wakeDepthLimit) continue;

    // Below the limit for Tasks, only what wakes by the rules for chat was held back.
    const notWoken = (await agentsWokenBy(tx, id)).filter((agent) => message.wakeDepth >= hopLimitFor(agent.reason, wakeDepthLimit));
    if (notWoken.length === 0) continue;
    // Every message a request stores is the same hop: under the limit for Tasks, only that for chat can have held.
    const limit = message.wakeDepth >= taskLimit ? taskLimit : wakeDepthLimit;
    // For the record of what the message led to (wakeTraces.ts).
    await writeTraces(
      tx,
      notWoken.map((agent) => ({
        step: "not_woken",
        reason: "hop_limit",
        agentId: agent.id,
        conversationId: message.conversationId,
        sources: [id],
        detail: { hop: message.wakeDepth, limit: hopLimitFor(agent.reason, wakeDepthLimit), task_limit: taskLimit },
        dedupeKey: `not_woken ${id} ${agent.id}`,
      })),
      now,
    );

    for (const agent of notWoken) handles.add(agent.handle);
    hop = Math.max(hop, message.wakeDepth);
    await appendMessage(tx, {
      conversationId: message.conversationId,
      senderId: message.senderId,
      kind: "event",
      content:
        `did not wake ${notWoken.map((agent) => `@${agent.handle}`).join(", ")} with [${message.convSeq}]: it is hop ${message.wakeDepth} since a person's message, ` +
        `and ${hopLimitReason(limit, taskLimit)}. A person's message starts the count over.`,
      metadata: { not_woken: true },
      wakeDepth: message.wakeDepth,
      // For the people here to see. It names agents without mentioning them, and is no news to count.
      countsUnread: false,
      breaksFreshness: false,
    });
  }
  return handles.size === 0 ? undefined : { handles: [...handles].toSorted(), hop, limit: hop >= taskLimit ? taskLimit : wakeDepthLimit, task_limit: taskLimit };
}

/**
 * For the messages just stored in this transaction: the archived agents they would have woken (actors/agentArchive.ts),
 * by handle. That is an agent the message mentions, or the other member of a direct conversation it is in, or in a
 * thread under one. A mention is read from the text as well: an archived agent outside a private channel is not
 * among the message's mentions, since an owner's mention no longer puts it there (mentionJoins.ts). Such a name
 * counts only where the mention would have reached the agent: where it sees the conversation, or where the sender's
 * mention puts those it names in the channel. A name in a direct conversation of two others, or an agent's mention in
 * a private channel the archived one is not in, would not have woken it, so nothing is said of it (T-415).
 * Each such message gets a line after it, as for the limit above, so the people there see it too.
 * Undefined when there are none.
 */
export async function sayWhoIsArchived(tx: DbTx, messageIds: readonly string[]): Promise<string[] | undefined> {
  const handles = new Set<string>();
  for (const id of messageIds) {
    const [stored] = await tx
      .select({ content: messages.content, kind: conversations.kind, rootId: root.id, senderKind: actors.kind, senderRole: actors.role })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(and(eq(messages.id, id), eq(messages.kind, "chat")));
    if (stored === undefined) continue;
    const named = mentionedHandles(stored.content);
    // The sender's mention would have put a named agent in the channel, had it not been archived (mentionJoins.ts).
    const namedJoin =
      named.length > 0 && (await channelJoinedByMention(tx, { kind: stored.senderKind, role: stored.senderRole }, { kind: stored.kind, rootId: stored.rootId })) !== undefined;
    const archived = await tx
      .select({ handle: actors.handle, conversationId: messages.conversationId, convSeq: messages.convSeq, senderId: messages.senderId, wakeDepth: messages.wakeDepth })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .innerJoin(actors, and(eq(actors.kind, "agent"), isNotNull(actors.archivedAt), ne(actors.id, messages.senderId)))
      .where(
        and(
          eq(messages.id, id),
          eq(messages.kind, "chat"),
          or(
            sql`${actors.id} = ANY(${messages.mentions})`,
            named.length === 0 ? undefined : and(actorsNamed(named), namedJoin ? undefined : visibleTo(actors.id)),
            and(
              inArray(conversations.kind, ["dm", "thread"]),
              eq(root.kind, "dm"),
              sql`EXISTS (SELECT 1 FROM ${conversationMembers} WHERE ${conversationMembers.conversationId} = ${root.id} AND ${conversationMembers.actorId} = ${actors.id})`,
            ),
          ),
        ),
      )
      .orderBy(asc(actors.handle));
    const [message] = archived;
    if (message === undefined) continue;
    for (const agent of archived) handles.add(agent.handle);
    await appendMessage(tx, {
      conversationId: message.conversationId,
      senderId: message.senderId,
      kind: "event",
      content: `did not wake ${archived.map((agent) => `@${agent.handle}`).join(", ")} with [${message.convSeq}]: ${archived.length === 1 ? "it is" : "they are"} archived.`,
      metadata: { not_woken: true },
      wakeDepth: message.wakeDepth,
      // As the line for the limit: for the people here to see, no news to count.
      countsUnread: false,
      breaksFreshness: false,
    });
  }
  return handles.size === 0 ? undefined : [...handles].toSorted();
}

/**
 * For a reply an agent just sent in a thread: the agents that follow the thread and that it does not wake, by handle,
 * since a reply there wakes followers only when a person wrote it (obligations/owedBy.ts, T-952). Its sender is told, so an agent
 * that meant another to go on names it. Nothing is recorded in the conversation: such a reply is ordinary, and a line
 * after each would be noise. Undefined when there are none, and for a person's message or one outside a thread.
 */
export async function followersNotWoken(tx: DbTx, messageId: string): Promise<string[] | undefined> {
  const followers = await tx
    .select({ handle: actors.handle })
    .from(messages)
    .innerJoin(conversations, and(eq(conversations.id, messages.conversationId), eq(conversations.kind, "thread")))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(actors, and(eq(actors.kind, "agent"), isNull(actors.archivedAt), ne(actors.id, messages.senderId)))
    .innerJoin(readStates, and(readStateOf(actors.id), eq(readStates.following, true), sql`${messages.convSeq} > coalesce(${readStates.repliesWakeAfterSeq}, 0)`))
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.kind, "chat"),
        sql`EXISTS (SELECT 1 FROM "actors" "reply_sender" WHERE "reply_sender"."id" = ${messages.senderId} AND "reply_sender"."kind" = 'agent')`,
        isNotArchived,
        visibleTo(actors.id),
        notExists(tx.select({ one: sql`1` }).from(obligations).where(and(eq(obligations.causeId, messages.id), eq(obligations.debtorId, actors.id)))),
      ),
    )
    .orderBy(asc(actors.handle));
  return followers.length === 0 ? undefined : followers.map((follower) => follower.handle);
}
