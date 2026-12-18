/**
 * The requests in messages that wait for a person's decision (messages/ownerRequests.ts, T-1027): `GET /api/inbox`'s
 * `requests`, which the Board's "Waiting on you", Today and the badge read. Worked out when read, as "waiting on my
 * decision" is for a Task (docs/DESIGN.md §2, anti-bloat item 4): read or not, followed or not, a request stays here
 * until it is decided or asked again, so none is lost in a thread.
 */

import { and, asc, eq, sql } from "drizzle-orm";

import type { InboxRequest } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isNotArchived, isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, messages, readStates } from "../db/schema.ts";
import { selectMessages, toMessageDto } from "../messages/queries.ts";
import { isRequest, REQUEST_FOR_KEY, stillWaits } from "../messages/requestStanding.ts";
import { convLastReadSql, laterInEffectSql } from "./needsMe.ts";

/** How many a list holds: more than anyone leaves undecided. */
const MAX_REQUESTS = 100;

/** The requests that wait for the actor's decision, oldest first. */
export async function waitingRequests(db: DbPool, actor: Pick<Actor, "id">): Promise<InboxRequest[]> {
  const rows = await selectMessages(db)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)))
    .where(and(isRequest, sql`${messages.metadata} ->> ${REQUEST_FOR_KEY} = ${actor.id}`, stillWaits(), isNotArchived, visibleTo(actor.id)))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(MAX_REQUESTS);
  if (rows.length === 0) return [];
  // What the inbox already counts as unread: a direct conversation's, and a followed thread's (getInbox.ts).
  const extra = await db
    .select({
      id: messages.id,
      target: targetFor(actor.id),
      countedUnread: sql<boolean>`(${messages.convSeq} > ${convLastReadSql}
        AND (${conversations.kind} = 'dm' OR coalesce(${readStates.following}, false)))`,
      laterUntil: sql<string | null>`CASE WHEN ${laterInEffectSql} THEN to_char(${readStates.laterUntil} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .leftJoin(readStates, and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)))
    .where(sql`${messages.id} IN (${sql.join(rows.map((row) => sql`${row.id}`), sql`, `)})`);
  const byId = new Map(extra.map((row) => [row.id, row]));
  return rows.flatMap((row) => {
    const more = byId.get(row.id);
    if (more === undefined) return [];
    return [{
      message: toMessageDto(row),
      target: more.target,
      counted_unread: more.countedUnread,
      ...(more.laterUntil === null ? {} : { later_until: more.laterUntil }),
    }];
  });
}
