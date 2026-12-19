/**
 * Seven calendar days of Tasks done, pull requests merged and requests made of the owner, for the Board's figures
 * (T-422, T-1192). Read from the visible workrooms' events once, without loading any Task's details.
 */
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { TaskTrendsResponse } from "@pier/shared/protocol";

import { requireOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { eventReaches, type WorkroomEvent } from "../collab/collab.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, tasks } from "../db/schema.ts";
import { isByServer } from "../messages/byServer.ts";
import { isRequest, REQUEST_FOR_KEY } from "../messages/requestStanding.ts";
import { parseUsageTimeZone, reportDay, shiftDateKey, startOfDayInZone } from "../usage/workspaceUsage.ts";
import { readDay } from "./taskDay.ts";

export async function getTaskTrends(
  db: DbPool, reader: Actor, selected: string, tz: string | undefined, now: Date,
): Promise<TaskTrendsResponse> {
  requireOwnerWebSession(reader, "Only the signed-in owner can read Task trends.");
  const { formatter } = parseUsageTimeZone(tz);
  const last = reportDay(selected, formatter, now);
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = shiftDateKey(last, index - 6);
    const end = startOfDayInZone(shiftDateKey(date, 1), formatter);
    return { date, until: end < now ? end : now };
  });
  const since = startOfDayInZone(days[0]!.date, formatter);
  const lastEnd = days[6]!.until;
  // The web and server use the same IANA midnights, including on 23-hour and 25-hour days.
  const bucket = sql<number>`case ${sql.join(days.map(({ until }, i) =>
    sql`when ${messages.createdAt} < ${until.toISOString()}::timestamptz then ${i}::int`), sql` `)} end`;
  const visible = and(gte(messages.createdAt, since), lt(messages.createdAt, lastEnd), visibleTo(reader.id));
  return db.transaction(async (tx) => {
    const events = await tx.select({
      room: conversations.id, by: actors.handle, at: messages.createdAt, content: messages.content,
      metadata: messages.metadata, index: bucket, prs: tasks.mergedPrs,
    }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .innerJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
      .leftJoin(actors, eq(actors.id, messages.senderId))
      .where(and(visible, eq(messages.kind, "event")))
      .orderBy(asc(messages.createdAt), asc(messages.convSeq));

    // Requests in messages (T-1027) are asks too: waited for until decided, or asked again, or the day's end.
    const askedInMessages = await tx.select({
      at: messages.createdAt, index: bucket,
      endedAt: sql<string | null>`(SELECT min("request_end"."created_at") FROM "messages" AS "request_end"
        WHERE "request_end"."conversation_id" = ${messages.conversationId} AND "request_end"."conv_seq" > ${messages.convSeq}
          AND (("request_end"."kind" = 'event' AND "request_end"."metadata" -> 'request_decision' ->> 'request_id' = ${messages.id}::text)
            OR ("request_end"."kind" = 'chat' AND "request_end"."sender_id" = ${messages.senderId} AND "request_end"."metadata" ? 'waiting_action')))`,
    }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(and(visible, isRequest, sql`${messages.metadata} ->> ${REQUEST_FOR_KEY} = ${reader.id}`));

    const daily = days.map(() => new Map<string, WorkroomEvent<null>[]>());
    const recorded = new Map<string, (typeof events)[number]["prs"]>();
    for (const { room, by, at, content, metadata, index, prs } of events) {
      recorded.set(room, prs);
      const rooms = daily[index]!;
      const list = rooms.get(room) ?? [];
      list.push({ by: isByServer(metadata) ? null : by, at, content, metadata, where: null });
      rooms.set(room, list);
    }
    const result = days.map(({ date, until }, index) => {
      const merged = new Set<string>();
      let done = 0;
      let asks = 0;
      let waited = 0;
      for (const [room, list] of daily[index]!) {
        const reading = readDay(list, undefined, until);
        if (reading.kind === "done") {
          done++;
          for (const pr of recorded.get(room) ?? []) {
            const key = `${pr.repo.toLowerCase()}#${pr.number}`;
            if (reading.merged.has(key)) merged.add(key);
          }
        }
        // Requests count across all visible rooms, just as on the collaboration map.
        for (const reach of eventReaches(list, until)) {
          if (reach.kind !== "ask" || reach.to !== reader.handle) continue;
          asks++;
          waited += reach.waitedMs ?? 0;
        }
      }
      for (const ask of askedInMessages) {
        if (ask.index !== index) continue;
        const end = ask.endedAt === null ? until : new Date(Math.min(new Date(ask.endedAt).getTime(), until.getTime()));
        asks++;
        waited += Math.max(0, end.getTime() - ask.at.getTime());
      }
      return { date, done, merged: merged.size, asks, waited_ms: waited };
    });
    return { days: result };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
