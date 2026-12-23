/**
 * Seven calendar days of Tasks done, pull requests merged and requests made of the owner, for the Board's figures
 * (T-422, T-1192). Read from the visible workrooms' events once, without loading any Task's details.
 */
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { TaskMergedPrDto, TaskTrendsResponse } from "@pier/shared/protocol";

import { requireOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, tasks } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { isRequest, REQUEST_FOR_KEY } from "../messages/requestStanding.ts";
import { parseUsageTimeZone, reportDay, shiftDateKey, startOfDayInZone } from "../usage/workspaceUsage.ts";
import { PR_RESULT_KEY } from "./prWatch.ts";
import { asksOf, readDay, type AskEvent } from "./taskDay.ts";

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
    // The page asks again every minute while the Board is open, so only what is counted is read (T-1721): what became of
    // a pull request changes no Task's state, and a Task's merged ones come once, with its first event.
    const events = await tx.select({
      room: conversations.id, by: actors.handle, at: messages.createdAt, content: messages.content, index: bucket,
      byServer: sql<boolean>`${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb`,
      prs: sql<TaskMergedPrDto[] | null>`CASE WHEN row_number() OVER (PARTITION BY ${conversations.id} ORDER BY ${messages.createdAt}, ${messages.convSeq}) = 1
        THEN ${tasks.mergedPrs} END`,
    }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(root, isRootOfConversation)
      .innerJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
      .leftJoin(actors, eq(actors.id, messages.senderId))
      .where(and(visible, eq(messages.kind, "event"), sql`NOT ${messages.metadata} ? ${PR_RESULT_KEY}`))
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

    const daily = days.map(() => new Map<string, AskEvent[]>());
    const recorded = new Map<string, readonly TaskMergedPrDto[]>();
    for (const { room, by, at, content, byServer, index, prs } of events) {
      if (prs !== null) recorded.set(room, prs);
      const rooms = daily[index]!;
      const list = rooms.get(room) ?? [];
      list.push({ by: byServer ? null : by, at, content, metadata: {} });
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
        // Requests count across all visible rooms.
        for (const ask of asksOf(list, until)) {
          if (ask.to !== reader.handle) continue;
          asks++;
          waited += ask.waitedMs;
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
