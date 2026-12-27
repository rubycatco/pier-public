/**
 * What the Day recap (`#/recap`, T-2175) works out from the server's numbers of one day: which day it shows, where in the
 * day a thing happened, the scales of its columns, its rankings, and what it says of a part that was not kept.
 */
import type { RecapDecision, RecapResponse } from "@pier/shared/protocol";

import { dateKeyPlus, formatHourMinute } from "../time.ts";

/** The day to show: yesterday unless the address names one, and none that has not begun. */
export function recapDay(asked: string | undefined, today: string): string {
  if (asked === undefined) return dateKeyPlus(today, -1);
  return asked > today ? today : asked;
}

/** Which of `hours` a time is in, by when they begin. */
export function hourOf(hours: readonly string[], at: string): number {
  const time = Date.parse(at);
  return Math.max(0, hours.findLastIndex((from) => Date.parse(from) <= time));
}

/** `18:00–19:00`: an hour of the day in the page's time zone. */
export function hourSpan(hours: readonly string[], index: number, timeZone: string): string {
  const from = hours[index]!;
  const to = hours[index + 1] ?? new Date(Date.parse(from) + 3_600_000).toISOString();
  return `${formatHourMinute(from, timeZone)}–${formatHourMinute(to, timeZone)}`;
}

/** The names under the hours, and the few of them a phone has room for. */
export function hourNames(hours: readonly string[], timeZone: string): { readonly all: string[]; readonly few: (string | null)[] } {
  const all = hours.map((from) => formatHourMinute(from, timeZone).slice(0, 2));
  return { all, few: all.map((name, index) => (index % 6 === 0 || index === all.length - 1 ? name : null)) };
}

/** A round top for columns that go up to `most`, with two to five lines on the way. */
export function columnScale(most: number): { readonly max: number; readonly ticks: readonly number[] } {
  if (most <= 1) return { max: 1, ticks: [0, 1] };
  const size = 10 ** Math.floor(Math.log10(most));
  const step = [0.2, 0.5, 1, 2].map((part) => part * size).find((each) => each >= 1 && most / each <= 5) ?? 2 * size;
  const ticks = Array.from({ length: Math.floor(most / step) + 1 }, (_, index) => index * step);
  // The tallest column does not touch the top.
  return { max: Math.max(most, ticks.at(-1)!) * 1.05, ticks };
}

/** How many of `rows` fall in each hour, by channel, with all the rest last. */
export function countedByHour(
  rows: readonly { readonly at: string; readonly channel: number | null }[],
  hours: readonly string[],
  channels: number,
): number[][] {
  const counts = hours.map(() => Array.from({ length: channels + 1 }, () => 0));
  for (const { at, channel } of rows) counts[hourOf(hours, at)]![channel ?? channels]! += 1;
  return counts;
}

/** The hour to tell of before one is picked: with the most jobs at once, or where those were not kept, the most done. */
export function busiestHour(recap: RecapResponse): number {
  const { jobs, hours, done, decisions, merged } = recap;
  if (jobs?.peak) return hourOf(hours, jobs.peak.at);
  const counts = countedByHour([...done, ...decisions, ...(merged ?? [])], hours, recap.channels.length).map((parts) => parts.reduce((sum, count) => sum + count, 0));
  return counts.indexOf(Math.max(...counts));
}

/** Names from the most to the least, those after the first `kept` as one count. */
export function ranked(names: readonly (string | null)[], kept: number): { readonly top: readonly (readonly [string, number])[]; readonly others: { readonly names: number; readonly count: number } | undefined } {
  const counts = new Map<string, number>();
  for (const name of names) if (name !== null) counts.set(name, (counts.get(name) ?? 0) + 1);
  const all = [...counts].toSorted(([one, most], [other, less]) => less - most || one.localeCompare(other));
  // One name alone needs no line for "others".
  const top = all.length <= kept + 1 ? all : all.slice(0, kept);
  const rest = all.slice(top.length);
  return { top, others: rest.length === 0 ? undefined : { names: rest.length, count: rest.reduce((sum, [, count]) => sum + count, 0) } };
}

export function decisionNote(decisions: readonly RecapDecision[]): string {
  const declined = decisions.filter(({ decision }) => decision === "declined").length;
  if (decisions.length === 0) return "None that day";
  return declined === 0 ? "None declined" : `${declined} declined`;
}

/** A share of a whole, `68%`; a small one is not said to be nothing. */
export function shareText(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return "0%";
  const percent = part / whole * 100;
  return percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

/** One sentence on what the page leaves out for this day, or nothing. Such a part is never drawn as zero. */
export function leftOut({ jobs, tokens, merged, calls, waits }: RecapResponse): string | undefined {
  const parts = [
    ...(jobs === null ? ["jobs and their running time"] : []),
    ...(tokens === null ? ["tokens"] : []),
    ...(merged === null ? ["merged pull requests"] : []),
    ...(calls === null || waits === null ? ["calls and waits (kept for seven days)"] : []),
  ];
  return parts.length === 0 ? undefined : `Not on record for this day: ${parts.join(", ")}.`;
}

/** True when an agent was called, or a message waited, woke nobody or met a run that failed. */
export const calledOrWaited = ({ calls, waits }: RecapResponse): boolean =>
  (calls !== null && calls.between_agents + calls.by_people > 0) ||
  (waits !== null && (waits.reasons.length > 0 || waits.hop_limited.messages > 0 || waits.failed.jobs > 0));

/** The most in any of the rankings of calls, for bars of one scale: an agent can call more in all than any two call each other. */
export const mostCalls = ({ pairs, callers, called, called_by_people: byPeople }: NonNullable<RecapResponse["calls"]>): number =>
  Math.max(1, ...pairs.map(({ a_to_b: there, b_to_a: back }) => there + back), ...[...callers, ...called, ...byPeople].map(({ calls }) => calls));

/** True when nothing at all is on record for the day. */
export const nothingHappened = (recap: RecapResponse): boolean => !calledOrWaited(recap) && nothingDone(recap);

const nothingDone = ({ jobs, tokens, decisions, done, merged }: RecapResponse): boolean =>
  (jobs?.turns ?? 0) === 0 && (tokens?.total ?? 0) === 0 && decisions.length === 0 && done.length === 0 && (merged?.length ?? 0) === 0;
