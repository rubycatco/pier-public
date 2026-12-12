/**
 * Says so when the limit on agents waking agents kept something from waking an agent
 * (docs/DESIGN.md §4.5).
 *
 * A message that deep in a chain is stored and counts as unread like any other,
 * and wakes nobody. Without a word about it, its sender believes the other agent
 * was called and the two wait for each other. So the sender is told in the answer
 * to its request, and a line in the conversation tells the people there. Only
 * when an agent would in fact have been woken: the same test as for waking,
 * without the limit. Which limit held is worked out for each agent: what happened
 * to a Task wakes its agent further along than chat (`taskWakeDepthLimit`), so
 * one brief can wake whoever has the Task and not the third agent it names.
 */

import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import { hopLimitReason, type NotWoken } from "@pier/shared/protocol";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, readStates } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { mentionedHandles } from "../messages/mentions.ts";
import { isTaskChangeFor, readStateOf, taskWakeDepthLimit, wouldWake } from "./wake.ts";
import { writeTraces } from "./wakeTraces.ts";

/**
 * The agents the message would wake, however many hops it is from a person's: by handle. `taskChange` when it
 * would wake the agent as what happened to a Task (`isTaskChangeFor`), which goes by its own limit.
 */
export function agentsWokenBy(
  executor: DbPool | DbTx,
  messageId: string,
): Promise<{ readonly id: string; readonly handle: string; readonly taskChange: boolean }[]> {
  return executor
    .select({ id: actors.id, handle: actors.handle, taskChange: sql<boolean>`coalesce(${isTaskChangeFor(actors.id)}, false)` })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(actors, eq(actors.kind, "agent"))
    .leftJoin(readStates, readStateOf(actors.id))
    .where(and(eq(messages.id, messageId), isNotArchived, visibleTo(actors.id), isNull(actors.archivedAt), wouldWake(actors.id)))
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
    const limitFor = (agent: { readonly taskChange: boolean }): number => (agent.taskChange ? taskLimit : wakeDepthLimit);
    const notWoken = (await agentsWokenBy(tx, id)).filter((agent) => message.wakeDepth >= limitFor(agent));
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
        detail: { hop: message.wakeDepth, limit: limitFor(agent), task_limit: taskLimit },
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
 * among the message's mentions, since an owner's mention no longer puts it there (mentionJoins.ts). Each such message gets a line after it, as for the limit above, so the people there see it too.
 * Undefined when there are none.
 */
export async function sayWhoIsArchived(tx: DbTx, messageIds: readonly string[]): Promise<string[] | undefined> {
  const handles = new Set<string>();
  for (const id of messageIds) {
    const [stored] = await tx.select({ content: messages.content }).from(messages).where(and(eq(messages.id, id), eq(messages.kind, "chat")));
    if (stored === undefined) continue;
    const named = mentionedHandles(stored.content);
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
            named.length === 0 ? undefined : inArray(actors.handle, named),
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
