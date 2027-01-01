/**
 * Seven calendar days of Tasks done, pull requests merged and requests made of the owner, for the Board's figures
 * (T-422, T-1192). Read from the visible workrooms' events once, without loading any Task's details.
 */
import { and, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import type { TaskMergedPrDto, TaskTrendsResponse } from "@pier/shared/protocol";

import { requireOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, tasks } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { isRequest, REQUEST_FOR_KEY } from "../messages/requestStanding.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { parseUsageTimeZone, reportDay, shiftDateKey, startOfDayInZone } from "../usage/workspaceUsage.ts";
import { PR_RESULT_KEY } from "./prWatch.ts";
import { TASK_CHANGE_KEY, type EventChange } from "./taskChange.ts";
import { asksOf, readDay, type AskEvent } from "./taskDay.ts";

interface TrendEventRow {
  readonly room: string;
  readonly seq: number | string;
  readonly by: string | null;
  readonly at: Date | string;
  readonly content: string;
  readonly change: EventChange | string | null;
  readonly asks: string | null;
  readonly index: number;
  readonly by_server: boolean;
  readonly prs: TaskMergedPrDto[] | string | null;
}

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
  const bucketOf = (column: SQL): SQL => sql`case ${sql.join(days.map(({ until }, i) =>
    sql`when ${column} < ${until.toISOString()}::timestamptz then ${i}::int`), sql` `)} end`;
  const bucket = bucketOf(sql`${messages.createdAt}`);
  const visible = and(gte(messages.createdAt, since), lt(messages.createdAt, lastEnd), visibleTo(reader.id));
  return db.transaction(async (tx) => {
    // The page asks again every minute while the Board is open, so only what is counted is read (T-1721, T-1741):
    // materialize the seven-day non-PR events first so PostgreSQL uses `idx_messages_non_pr_event_created_at`
    // instead of scanning every visible workroom's message history, then apply visibility and pick each Task's
    // merged PRs once with its first event.
    const eventsResult = (await tx.execute(sql`
      WITH "recent_events" AS MATERIALIZED (
        SELECT
          ${messages.conversationId} AS "conversation_id",
          ${messages.convSeq} AS "conv_seq",
          ${messages.senderId} AS "sender_id",
          ${messages.createdAt} AS "created_at",
          CASE WHEN ${messages.metadata} ? ${sql.raw(`'${TASK_CHANGE_KEY}'`)} THEN '' ELSE ${messages.content} END AS "content",
          ${messages.metadata} -> ${sql.raw(`'${TASK_CHANGE_KEY}'`)} AS "change",
          CASE WHEN ${messages.metadata} ? ${sql.raw(`'${TASK_CHANGE_KEY}'`)} THEN ${messages.metadata} ->> ${sql.raw(`'${ASKS_KEY}'`)} END AS "asks_id",
          (${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb) AS "by_server"
        FROM ${messages}
        WHERE ${messages.kind} = 'event'
          AND NOT (${messages.metadata} ? ${sql.raw(`'${PR_RESULT_KEY}'`)})
          AND ${messages.createdAt} >= ${since.toISOString()}::timestamptz
          AND ${messages.createdAt} < ${lastEnd.toISOString()}::timestamptz
      )
      SELECT
        ${conversations.id} AS "room",
        "recent_events"."conv_seq" AS "seq",
        ${actors.handle} AS "by",
        "recent_events"."created_at" AS "at",
        "recent_events"."content" AS "content",
        "recent_events"."change" AS "change",
        (SELECT "asked"."handle" FROM ${actors} AS "asked" WHERE "asked"."id" = "recent_events"."asks_id"::uuid) AS "asks",
        ${bucketOf(sql`"recent_events"."created_at"`)} AS "index",
        "recent_events"."by_server" AS "by_server",
        CASE WHEN row_number() OVER (PARTITION BY ${conversations.id} ORDER BY "recent_events"."created_at", "recent_events"."conv_seq") = 1
          THEN ${tasks.mergedPrs} END AS "prs"
      FROM "recent_events"
      INNER JOIN ${conversations} ON ${conversations.id} = "recent_events"."conversation_id"
      INNER JOIN ${conversations} AS ${sql.identifier("root")} ON ${isRootOfConversation}
      INNER JOIN ${tasks} ON ${tasks.workroomConversationId} = ${conversations.id}
      LEFT JOIN ${actors} ON ${actors.id} = "recent_events"."sender_id"
      WHERE ${visibleTo(reader.id)}
      ORDER BY "recent_events"."created_at" ASC, "recent_events"."conv_seq" ASC
    `)) as { readonly rows: readonly TrendEventRow[] };
    const events = eventsResult.rows;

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
    for (const row of events) {
      const prs = typeof row.prs === "string" ? (JSON.parse(row.prs) as TaskMergedPrDto[]) : row.prs;
      if (prs !== null) recorded.set(row.room, prs);
      const rooms = daily[Number(row.index)]!;
      const list = rooms.get(row.room) ?? [];
      const change = typeof row.change === "string" ? (JSON.parse(row.change) as EventChange) : row.change;
      list.push({
        seq: Number(row.seq),
        by: row.by_server ? null : row.by,
        at: row.at instanceof Date ? row.at : new Date(row.at),
        content: row.content,
        metadata: change === null ? {} : { [TASK_CHANGE_KEY]: change },
        asks: row.asks,
      });
      rooms.set(row.room, list);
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
