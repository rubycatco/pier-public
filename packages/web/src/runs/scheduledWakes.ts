/**
 * What the Scheduled page (`#/scheduled`, T-1904) shows of the wakes still to come (`GET /api/wakes`): a list with
 * each wake once, on the day it comes due next, and a calendar of seven days with every time its rule names. An interval
 * under 24 hours stands once above the days, or it would fill them all. Days are the reader's: a rule is kept in UTC, so
 * each time is worked out as an instant first and put on a day after that.
 */

import { nextEvery, parseEvery, type EveryRule, type WakeDto } from "@pier/shared/protocol";

import { calendarDayKey, dateKeyPlus, formatDateKeyDay, formatHourMinute } from "../time.ts";
import { sortWakesSoonestFirst } from "./wakesSummary.ts";

export const CALENDAR_DAYS = 7;

/** Its time has come and Pier has not brought the agent back yet, such as while the server was away. */
export const isDue = (wake: Pick<WakeDto, "due_at">, nowMs: number): boolean => Date.parse(wake.due_at) <= nowMs;

const dayOf = (iso: string, timeZone: string): string => calendarDayKey(iso, timeZone) ?? "";
export const todayKey = (nowMs: number, timeZone: string): string => dayOf(new Date(nowMs).toISOString(), timeZone);

/** The agents with a wake to come and how many each has, by handle. */
export function agentsWithWakes(wakes: readonly WakeDto[]): readonly { readonly handle: string; readonly count: number }[] {
  const counts = new Map<string, number>();
  for (const { agent_handle } of wakes) counts.set(agent_handle, (counts.get(agent_handle) ?? 0) + 1);
  return [...counts].map(([handle, count]) => ({ handle, count })).toSorted((a, b) => a.handle.localeCompare(b.handle));
}

export interface DayName {
  /** `Today`, `Tomorrow` or the date. */
  readonly title: string;
  /** The date, where the title does not say it. */
  readonly date: string | undefined;
}

export function dayName(day: string, today: string): DayName {
  const date = formatDateKeyDay(day);
  if (day === today) return { title: "Today", date };
  if (day === dateKeyPlus(today, 1)) return { title: "Tomorrow", date };
  return { title: date, date: undefined };
}

export interface WakeGroup extends DayName {
  readonly key: string;
  /** Soonest first. */
  readonly wakes: readonly WakeDto[];
}

/** The list: what is due now, then the days that have something, each wake on the day it comes due next. */
export function wakesByDay(wakes: readonly WakeDto[], nowMs: number, timeZone: string): readonly WakeGroup[] {
  const today = todayKey(nowMs, timeZone);
  const groups = new Map<string, WakeDto[]>();
  for (const wake of sortWakesSoonestFirst(wakes)) {
    const key = isDue(wake, nowMs) ? "due" : dayOf(wake.due_at, timeZone);
    groups.set(key, [...(groups.get(key) ?? []), wake]);
  }
  return [...groups].map(([key, inGroup]) => ({
    key,
    wakes: inGroup,
    ...(key === "due" ? { title: "Due now", date: undefined } : dayName(key, today)),
  }));
}

export interface CalendarItem {
  readonly wake: WakeDto;
  /** When it comes due that day. */
  readonly at: string;
  readonly due: boolean;
}

export interface CalendarDay {
  readonly key: string;
  readonly today: boolean;
  readonly items: readonly CalendarItem[];
}

/** The rule of a wake that repeats; undefined for one that comes once, or whose rule this version cannot read. */
function ruleOf(wake: WakeDto): EveryRule | undefined {
  if (wake.every === undefined || wake.every === null) return undefined;
  const parsed = parseEvery(wake.every);
  return "rule" in parsed ? parsed.rule : undefined;
}

/** Whether it comes back after less than a day, such as `6h`: it belongs to every day alike. */
export function isIntervalUnderADay(wake: WakeDto): boolean {
  const rule = ruleOf(wake);
  return rule?.kind === "interval" && rule.seconds < 86_400;
}

/** When it comes next, said above the days: `next 14:00`, with the date when that is not today. */
export function nextTime(wake: WakeDto, nowMs: number, timeZone: string): string {
  if (isDue(wake, nowMs)) return "due now";
  const day = dayOf(wake.due_at, timeZone);
  const clock = formatHourMinute(wake.due_at, timeZone);
  return day === todayKey(nowMs, timeZone) ? `next ${clock}` : `next ${formatDateKeyDay(day)}, ${clock}`;
}

/** The times a wake comes due from now on that lie in `[start, end)`. Times missed are skipped, as the server does. */
function timesBetween(wake: WakeDto, rule: EveryRule | undefined, start: number, end: number, nowMs: number): Date[] {
  const due = new Date(wake.due_at);
  const times: Date[] = [];
  let at: Date | undefined = due;
  if (rule !== undefined) {
    // The first one in reach, without counting through all before it: a page can lie months ahead.
    const after = Math.max(start - 1, isDue(wake, nowMs) ? nowMs : due.getTime() - 1);
    at = after < due.getTime() ? due : nextEvery(rule, due, new Date(after));
  } else if (isDue(wake, nowMs)) return times;
  while (at !== undefined && at.getTime() < end) {
    if (at.getTime() >= start) times.push(at);
    at = rule === undefined ? undefined : nextEvery(rule, due, at);
  }
  return times;
}

/**
 * The seven days from `from`, or from today when that is past, with every time a wake comes due on each, but for
 * intervals under 24 hours. What is due now comes first on today.
 */
export function calendarDays(wakes: readonly WakeDto[], from: string | undefined, nowMs: number, timeZone: string): readonly CalendarDay[] {
  const today = todayKey(nowMs, timeZone);
  const first = firstDay(from, today);
  const keys = Array.from({ length: CALENDAR_DAYS }, (_, index) => dateKeyPlus(first, index));
  const items = new Map<string, CalendarItem[]>(keys.map((key) => [key, []]));
  // No zone is further from UTC than 14 hours: look a day wider on both sides, and let each time's own day decide.
  const start = Date.parse(`${dateKeyPlus(first, -1)}T00:00:00Z`);
  const end = Date.parse(`${dateKeyPlus(first, CALENDAR_DAYS + 1)}T00:00:00Z`);
  for (const wake of wakes) {
    if (isIntervalUnderADay(wake)) continue;
    if (isDue(wake, nowMs)) items.get(today)?.push({ wake, at: wake.due_at, due: true });
    for (const time of timesBetween(wake, ruleOf(wake), start, end, nowMs)) {
      const at = time.toISOString();
      items.get(dayOf(at, timeZone))?.push({ wake, at, due: false });
    }
  }
  return keys.map((key) => ({
    key,
    today: key === today,
    // What is due is past, so its time puts it first.
    items: (items.get(key) ?? []).toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.wake.number - b.wake.number),
  }));
}

/** The calendar's first day: the one asked for, never one that is past. */
export const firstDay = (from: string | undefined, today: string): string => (from !== undefined && from > today ? from : today);

/** The `from` of the page `days` later, undefined for the one that begins today. */
export function movedFrom(from: string | undefined, today: string, days: number): string | undefined {
  const next = dateKeyPlus(firstDay(from, today), days);
  return next > today ? next : undefined;
}
