/**
 * One calendar day of the workspace for the owner to look back on (`GET /api/recap?day=&tz=`, T-2175): shared
 * protocol/recap.ts says what each part means. Worked out anew each time from what is kept anyway; nothing is stored
 * for it. How far back a part goes is read from the records themselves, and one not whole for the day is null.
 */

import type { RecapResponse } from "@pier/shared/protocol";

import { requireOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { TRACE_RETENTION_MS } from "../runs/wakeTraces.ts";
import type { DayWindow } from "../usage/spentByDay.ts";
import { parseUsageTimeZone, reportDay, shiftDateKey, startOfDayInZone } from "../usage/workspaceUsage.ts";
import { atWork, longestOf, msWithin, type DaySpan, type Turn } from "./atWork.ts";
import { decisionsOfDay, doneOfDay, mergedOfDay, pullRequestOf } from "./lists.ts";
import { placesSeen, type Place } from "./places.ts";
import { anyMissing, gapsBetween, tokensOfDay, turnsOfDay } from "./turns.ts";
import { callsOfDay, MOST, waitsOfDay } from "./wakes.ts";

const HOUR_MS = 60 * 60_000;
/** How many channels are told apart. */
const CHANNELS = 3;
/** The days before, which a day's shares of the tokens are compared with. */
const DAYS_BEFORE = 6;
/** How many days have all their wake records, today the last. */
const TRACED_DAYS = TRACE_RETENTION_MS / (24 * HOUR_MS);

export async function getRecap(db: DbPool, reader: Actor, query: { readonly day: string; readonly tz?: string | undefined }, now: Date): Promise<RecapResponse> {
  requireOwnerWebSession(reader, "Only the signed-in owner can read a day's recap.");
  const { timeZone, formatter } = parseUsageTimeZone(query.tz);
  const day = reportDay(query.day, formatter, now);
  const starts = Array.from({ length: DAYS_BEFORE + 1 }, (_, index) => startOfDayInZone(shiftDateKey(day, index - DAYS_BEFORE), formatter));
  const since = starts[DAYS_BEFORE]!.getTime();
  const end = startOfDayInZone(shiftDateKey(day, 1), formatter).getTime();
  const hours = Array.from({ length: Math.ceil((end - since) / HOUR_MS) }, (_, index) => since + index * HOUR_MS);
  const span: DaySpan = { since, until: Math.min(end, now.getTime()), end, hours };
  // Wake records go after a week, counted in hours: after a day of 25, the sixth day before has lost some too.
  const traced = startOfDayInZone(shiftDateKey(day, TRACED_DAYS), formatter) > now && since >= now.getTime() - TRACE_RETENTION_MS;
  const recap = await db.transaction((tx) => readRecap(tx, reader.id, span, { days: starts, end: new Date(end), now }, traced), { isolationLevel: "repeatable read", accessMode: "read only" });
  return {
    day,
    time_zone: timeZone,
    since: new Date(since).toISOString(),
    until: new Date(span.until).toISOString(),
    hours: hours.map((at) => new Date(at).toISOString()),
    ...recap,
  };
}

async function readRecap(
  tx: DbTx,
  readerId: string,
  span: DaySpan,
  week: DayWindow,
  traced: boolean,
): Promise<Omit<RecapResponse, "day" | "time_zone" | "since" | "until" | "hours">> {
  const [since, until] = [new Date(span.since), new Date(span.until)];
  const recorded = await turnsOfDay(tx, span);
  // Turns that took no time, by a clock ahead or with no start on record, do not say when anyone was at work: then the
  // day's running time is not known, and it is not said that nobody was.
  const turns = recorded?.length && recorded.every((turn) => msWithin(turn, span) === 0) ? undefined : recorded;
  const gaps = await gapsBetween(tx, week.days[0]!, until);
  const tokens = await tokensOfDay(tx, week, gaps);
  const decisions = await decisionsOfDay(tx, since, until);
  const done = await doneOfDay(tx, since, until);
  const merged = await mergedOfDay(tx, since, until);
  const calls = traced ? await callsOfDay(tx, since, until) : null;
  const waits = traced ? await waitsOfDay(tx, since, until) : null;

  const places = await placesSeen(
    tx,
    readerId,
    new Set(
      [
        ...(turns ?? []),
        ...(tokens?.spent ?? []),
        ...decisions,
        ...done,
        ...(merged ?? []).flatMap((each) => each.records),
        ...(waits?.conversationIds ?? []).map((conversationId) => ({ conversationId })),
      ].flatMap(({ conversationId }) => (conversationId === null ? [] : [conversationId])),
    ),
  );
  const placeOf = (conversationId: string | null): Place | undefined => (conversationId === null ? undefined : places.get(conversationId));
  const targetOf = (conversationId: string | null): string | null => placeOf(conversationId)?.target ?? null;

  const channels = busiestChannels(turns ?? [], span, placeOf);
  const channelOf = (conversationId: string | null): number | null => {
    const channel = placeOf(conversationId)?.channel;
    const index = channels.findIndex((each) => each.id === channel?.id);
    return index === -1 ? null : index;
  };
  /** The most by Task, of those the reader sees. */
  const byTask = <T extends { readonly conversationId: string | null }>(rows: readonly T[], amountOf: (row: T) => number) => {
    const amounts = new Map<string, number>();
    for (const row of rows) {
      if (row.conversationId !== null && placeOf(row.conversationId)?.task != null) amounts.set(row.conversationId, (amounts.get(row.conversationId) ?? 0) + amountOf(row));
    }
    return [...amounts]
      .filter(([, amount]) => amount > 0)
      .map(([id, amount]) => ({ task: places.get(id)!.task!, amount }))
      .toSorted((a, b) => b.amount - a.amount || a.task.ref.localeCompare(b.task.ref, "en", { numeric: true }))
      .slice(0, MOST);
  };

  /** All that is said of when something not seen happened, for the counts by hour. */
  const hourOf = (at: Date): string => new Date(span.since + Math.floor((at.getTime() - span.since) / HOUR_MS) * HOUR_MS).toISOString();

  const longest = turns === undefined ? undefined : longestOf(turns, span);
  return {
    channels: channels.map((channel) => channel.name),
    jobs:
      turns === undefined
        ? null
        : {
            ...atWork(turns, span, channels.length, (turn) => channelOf(turn.conversationId) ?? channels.length, anyMissing(gaps, since, until)),
            tasks: byTask(turns, (turn) => msWithin(turn, span)).map(({ task, amount }) => ({ ...task, running_ms: amount })),
            longest:
              longest === undefined
                ? null
                : {
                    handle: longest.turn.handle,
                    target: targetOf(longest.turn.conversationId),
                    ms: longest.ms,
                    ended_at: longest.turn.end === null ? null : new Date(longest.turn.end).toISOString(),
                  },
          },
    tokens:
      tokens === undefined
        ? null
        : {
            total: tokens.total,
            cache_read: tokens.cache_read,
            agents: tokens.agents,
            tasks: byTask(tokens.spent, (row) => row.tokens).map(({ task, amount }) => ({ ...task, tokens: amount })),
            partial: tokens.partial,
          },
    decisions: oldestFirst(
      decisions.map(({ at, decision, asked_by, conversationId, title }) => {
        const place = placeOf(conversationId);
        if (place === undefined) return { at: hourOf(at), decision, asked_by: null, about: null, channel: null };
        return { at: at.toISOString(), decision, asked_by, about: { target: place.target, title: title ?? place.task?.title ?? "" }, channel: channelOf(conversationId) };
      }),
    ),
    done: oldestFirst(
      done.map(({ at, assignee, conversationId }) => {
        const task = placeOf(conversationId)?.task ?? null;
        if (task === null) return { at: hourOf(at), assignee: null, task, channel: null };
        return { at: at.toISOString(), assignee, task, channel: channelOf(conversationId) };
      }),
    ),
    merged:
      merged === undefined
        ? null
        : oldestFirst(
            merged.map((each) => {
              const { at } = each.records[0]!;
              const seen = each.records.filter((record) => places.has(record.conversationId));
              const first = seen.find((record) => placeOf(record.conversationId)?.task != null) ?? seen[0];
              if (first === undefined) return { at: hourOf(at), pr: null, task: null, channel: null };
              return { at: at.toISOString(), pr: pullRequestOf(each, seen), task: placeOf(first.conversationId)?.task ?? null, channel: channelOf(first.conversationId) };
            }),
          ),
    calls,
    waits: waits?.named(targetOf) ?? null,
  };
}

const oldestFirst = <T extends { readonly at: string }>(rows: readonly T[]): T[] => rows.toSorted((a, b) => a.at.localeCompare(b.at));

/** The channels with the most running time, of those the reader sees. */
function busiestChannels(turns: readonly Turn[], span: DaySpan, placeOf: (conversationId: string | null) => Place | undefined): { readonly id: string; readonly name: string }[] {
  const found = new Map<string, { readonly id: string; readonly name: string; ms: number }>();
  for (const turn of turns) {
    const channel = placeOf(turn.conversationId)?.channel;
    if (channel == null) continue;
    const each = found.get(channel.id) ?? { ...channel, ms: 0 };
    each.ms += msWithin(turn, span);
    found.set(channel.id, each);
  }
  return [...found.values()]
    .filter((channel) => channel.ms > 0)
    .toSorted((a, b) => b.ms - a.ms || a.name.localeCompare(b.name))
    .slice(0, CHANNELS);
}
