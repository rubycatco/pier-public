/** What a delivery outside the agent's Tasks says of the conversations it is not for (composeDelivery.ts). */

import { and, eq, inArray, or } from "drizzle-orm";

import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, tasks } from "../db/schema.ts";
import { getInbox } from "../inbox/getInbox.ts";
import { owesInSql } from "../obligations/owed.ts";

export const counted = (count: number, noun: string): string => `${count} ${count === 1 ? noun : `${noun}s`}`;

const MAX_UNREAD_ELSEWHERE_LISTED = 10;

/**
 * One line on the agent's other sessions outside its Tasks, which do not hear this one (talkSeats.ts): so that two do not
 * answer one question or make one Task twice.
 */
export async function atWorkElsewhere(db: DbPool, agentId: string, beside: readonly string[] = []): Promise<string> {
  if (beside.length === 0) return "";
  const places = await db
    .select({ target: targetFor(agentId) })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(conversations.id, [...beside]), visibleTo(agentId)));
  const targets = places.map((place) => place.target).toSorted();
  if (targets.length === 0) return "";
  return `Your other sessions are at work now in ${targets.join(", ")}, and answer there. Before you make a Task or answer about the same thing, look there with pier read.`;
}

/**
 * One line of fact about what else is unread where the agent owes a response, as its `pier inbox` lists it (T-1262): a
 * count per conversation, and nothing about what to do with it. Here, all that is unread.
 */
export async function unreadElsewhere(
  db: DbPool,
  agent: { readonly id: string; readonly handle: string },
  conversation: { readonly id: string; readonly target: string },
  everythingShown: boolean,
  wakeDepthLimit: number,
  listsOthers: boolean,
): Promise<string> {
  const only = or(owesInSql(agent.id, wakeDepthLimit), eq(conversations.id, conversation.id));
  const { entries } = await getInbox(db, { id: agent.id, kind: "agent", handle: agent.handle, role: "member" }, { only });
  const count = (entry: (typeof entries)[number]): string => `${entry.unread}${entry.unread_capped ? "+" : ""}`;
  const unreadMessages = (entry: (typeof entries)[number]): string =>
    entry.unread_capped ? `${count(entry)} unread messages` : counted(entry.unread, "unread message");

  // The workroom of a Task the agent has is that Task's Run's to attend to, and wakes it without being read here.
  const workrooms = entries.filter((entry) => entry.conversation.kind === "task").map((entry) => entry.conversation.id);
  const ownWorkrooms = new Set(
    workrooms.length === 0
      ? []
      : (
          await db
            .select({ id: tasks.workroomConversationId })
            .from(tasks)
            .where(and(inArray(tasks.workroomConversationId, workrooms), eq(tasks.assigneeId, agent.id)))
        ).map((task) => task.id),
  );
  const here = entries.find((entry) => entry.conversation.id === conversation.id);
  // Where the agent may be at work in several conversations, a session of its own answers there.
  const others = listsOthers ? entries.filter((entry) => entry.conversation.id !== conversation.id && !ownWorkrooms.has(entry.conversation.id)) : [];
  const lines: string[] = [];
  // Where everything was shown, the count would only repeat what is above.
  if (here !== undefined && !everythingShown) {
    lines.push(`${conversation.target} has ${unreadMessages(here)}, the above included.`);
  }
  if (others.length > 0) {
    const listed = others
      .slice(0, MAX_UNREAD_ELSEWHERE_LISTED)
      .map((entry) => `${entry.conversation.kind === "thread" ? "thread " : ""}${entry.conversation.target} ${count(entry)}`);
    const unlisted = others.length - listed.length;
    const more = unlisted > 0 ? `, and ${counted(unlisted, "more conversation")}` : "";
    lines.push(`Waiting on you elsewhere (unread counts): ${listed.join(", ")}${more}.`);
  }
  return lines.join("\n");
}
