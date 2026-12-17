/**
 * An agent's own wake at a later time, and what is said when a wake is stopped
 * by the limit on agents waking agents (docs/DESIGN.md §4.5).
 *
 * `pier wake --in 10m "look at the review"`: once, at that time, the agent is
 * woken in the conversation it set the wake in, and given its reason back.
 * `pier wake --at 2027-01-12T06:30Z "start on the brief"`: the same, at that time.
 * `pier wake --every day@00:20 "post the merge list"`: the same, at every time
 * the rule names, until it is called off.
 */

import type { ConversationDto } from "./index.ts";

/** A reason is quoted in three lines of the conversation and given back to the agent, so it is kept short. */
export const MAX_WAKE_REASON_LENGTH = 500;

/** A wake that has neither come due nor been called off. */
export interface WakeDto {
  /** What it is called: `pier wake cancel 12`. */
  readonly number: number;
  readonly agent_handle: string;
  /** Where the agent comes back to. */
  readonly conversation: ConversationDto;
  /** When it comes due next. */
  readonly due_at: string;
  readonly reason: string;
  readonly created_at: string;
  /**
   * Set for a wake that comes back again and again: its rule as `parseEvery` writes it, such as `day@00:20`.
   * Null for a wake that comes due once; absent from an older server.
   */
  readonly every?: string | null;
}

/**
 * `POST /api/wakes`: an agent, from a Run, plans to come back to the conversation that Run is in, once
 * (after `in_seconds`, or at `due_at`, a time `parseWakeAt` reads) or at every time a rule names (`every`, see
 * `parseEvery`). Exactly one of the three.
 */
export interface SetWakeBody {
  readonly in_seconds?: number | undefined;
  /** Absent from an older CLI. */
  readonly due_at?: string | undefined;
  readonly every?: string | undefined;
  readonly reason: string;
}

/** `POST /api/wakes` and `POST /api/wakes/:number/cancel` */
export interface WakeResponse {
  readonly wake: WakeDto;
  /**
   * `POST /api/wakes` only: the agent's other wakes still to come in the same conversation, soonest first, so
   * that it sees what it may no longer need. Absent from an older server.
   */
  readonly others?: readonly WakeDto[];
}

/**
 * `GET /api/wakes[?conversation=<target>]`: the wakes still to come, soonest first. An agent is shown its
 * own; a person, those of every agent in the conversations the person sees.
 */
export interface WakesResponse {
  readonly wakes: readonly WakeDto[];
}

/**
 * Agents that a message, or what happened to a Task, would have woken and did not: it is `hop` hops of agents
 * waking agents away from a person's message, and the count has reached `limit`.
 */
export interface NotWoken {
  readonly handles: readonly string[];
  readonly hop: number;
  /**
   * The limit that kept them from waking. Below `task_limit` it is the one for what agents say, and changes to
   * Tasks still wake; at `task_limit` nothing does.
   */
  readonly limit: number;
  /**
   * From this hop on, changes to Tasks (giving one, asking, answering, reopening) wake no agents either. Absent
   * from an older server, where one limit held for everything.
   */
  readonly task_limit?: number;
}

const UNITS = { d: 86_400, h: 3_600, m: 60, s: 1 } as const;

/** Seconds in a length of time written as `90s`, `10m`, `2h`, `1h30m` or `1d`; undefined for anything else. */
export function secondsIn(text: string): number | undefined {
  const parts = /^(?:(\d{1,6})d)?(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6})s)?$/.exec(text.trim().toLowerCase());
  if (parts === null || parts[0] === "") return undefined;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = parts;
  return Number(days) * UNITS.d + Number(hours) * UNITS.h + Number(minutes) * UNITS.m + Number(seconds) * UNITS.s;
}

/** The forms `pier wake --at` takes, as said when one is not understood. */
export const AT_FORMS = "2027-01-12T06:30Z, 2027-01-12T14:30+08:00, or a date alone, 2027-01-12, which is 00:00 UTC that day";

/**
 * The moment a time written for `pier wake --at` names: an ISO 8601 date and time with its offset from UTC (`Z`
 * or `+08:00`), or a date alone, which is 00:00 UTC that day. A time without an offset is refused rather than
 * read in some zone, and so is a date that does not exist, such as 2027-02-30.
 */
export function parseWakeAt(text: string): { readonly at: Date } | { readonly error: string } {
  const written = text.trim();
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:?\d{2})?)?$/.exec(written);
  if (parts === null) return { error: `"${written}" is not a time. Write ${AT_FORMS}.` };
  const [, year, month, day, hour, minute, second = "0", fraction = "", zone] = parts;
  if (hour !== undefined && zone === undefined) {
    return { error: `"${written}" says no offset from UTC: add Z for UTC or one such as +08:00, as in ${written}Z.` };
  }
  const [y, mo, d, h, mi, s] = [year, month, day, hour ?? "0", minute ?? "0", second].map(Number) as [number, number, number, number, number, number];
  const utc = new Date(Date.UTC(y, mo - 1, d, h, mi, s, Number(fraction.padEnd(3, "0").slice(0, 3))));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    return { error: `"${written}" does not exist as a day and time.` };
  }
  let offsetMinutes = 0;
  if (zone !== undefined && zone.toUpperCase() !== "Z") {
    const [, sign, zh, zm] = /^([+-])(\d{2}):?(\d{2})$/.exec(zone) ?? [];
    if (Number(zh) > 14 || Number(zm) > 59) return { error: `"${zone}" is not an offset from UTC.` };
    offsetMinutes = (sign === "-" ? -1 : 1) * (Number(zh) * 60 + Number(zm));
  }
  return { at: new Date(utc.getTime() - offsetMinutes * 60_000) };
}

/** A length of time in its two largest units, such as `1 h 30 min`, `10 min` or `45 s`. */
export function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const parts = [
    [Math.floor(whole / UNITS.d), "d"],
    [Math.floor((whole % UNITS.d) / UNITS.h), "h"],
    [Math.floor((whole % UNITS.h) / UNITS.m), "min"],
    [whole % UNITS.m, "s"],
  ] as const;
  const first = parts.findIndex(([count]) => count > 0);
  if (first === -1) return "0 s";
  return parts
    .slice(first, first + 2)
    .filter(([count]) => count > 0)
    .map(([count, unit]) => `${count} ${unit}`)
    .join(" ");
}

/**
 * Why a message or change this many hops from a person's message wakes no agent, after "this is hop n since a
 * person's message, and": the limit that held, and what still wakes beyond it.
 */
export function hopLimitReason(limit: number, taskLimit: number | undefined): string {
  if (taskLimit === undefined) return `from hop ${limit} on agents wake no agents`;
  if (limit >= taskLimit) return `from hop ${taskLimit} on nothing agents do wakes an agent, changes to Tasks included`;
  return `from hop ${limit} on what agents say wakes no agents; changes to Tasks (giving one, asking, answering, reopening) still do below hop ${taskLimit}`;
}

/** What a receipt says when what was sent or done did not wake the agents it would have. */
export function formatNotWoken({ handles, hop, limit, task_limit }: NotWoken): string {
  const names = handles.map((handle) => `@${handle}`).join(", ");
  return `${names} ${handles.length === 1 ? "is" : "are"} not woken by it: this is hop ${hop} since a person's message, and ${hopLimitReason(limit, task_limit)}. A person's message starts the count over.`;
}

/** What a receipt says of archived agents that what was sent or done would have woken. */
export function formatNotWokenArchived(handles: readonly string[]): string {
  const names = handles.map((handle) => `@${handle}`).join(", ");
  return `${names} ${handles.length === 1 ? "is" : "are"} archived, so not woken by it: an owner archived ${handles.length === 1 ? "it" : "them"}. Ask someone else.`;
}

/** What a receipt says of agents that follow the thread an agent replied in, and that the reply does not name (T-952). */
export function formatNotWokenFollowers(handles: readonly string[]): string {
  const names = handles.map((handle) => `@${handle}`).join(", ");
  return `${names} ${handles.length === 1 ? "follows" : "follow"} this thread and ${handles.length === 1 ? "is" : "are"} not woken by it: an agent's reply wakes only the agents it names. Name one to have it go on.`;
}

// --- Wakes that come back again and again ---

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** The shortest and the longest time between two returns of a wake that is set `--every <length of time>`. */
export const MIN_EVERY_SECONDS = 3_600;
export const MAX_EVERY_SECONDS = 7 * 86_400;

/**
 * When a wake comes back, always in UTC: every so long (`6h`), every day at a time (`day@00:20`), or on some
 * days of the week at a time (`mon,fri@08:30`).
 */
export type EveryRule =
  | { readonly kind: "interval"; readonly seconds: number }
  | { readonly kind: "daily"; readonly minute: number }
  | { readonly kind: "weekly"; readonly days: readonly Weekday[]; readonly minute: number };

/** What `pier wake --every` takes, for a message that says what went wrong. */
export const EVERY_FORMS = "6h (every so long, 1h to 7d), day@00:20 (every day at that time, UTC) or mon,fri@08:30 (those days at that time, UTC)";

const pad = (n: number): string => String(n).padStart(2, "0");
const clock = (minute: number): string => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;

/** The rule a `--every` value names, or what is wrong with it. Write it back with `everyText` to store it. */
export function parseEvery(text: string): { readonly rule: EveryRule } | { readonly error: string } {
  const value = text.trim().toLowerCase();
  const at = /^([a-z,]+)@(\d{1,2}):(\d{2})$/.exec(value);
  if (at !== null) {
    const [, days = "", hours = "", minutes = ""] = at;
    if (Number(hours) > 23 || Number(minutes) > 59) return { error: `${hours}:${minutes} is not a time of day: write it as 00:00 to 23:59, in UTC.` };
    const minute = Number(hours) * 60 + Number(minutes);
    if (days === "day") return { rule: { kind: "daily", minute } };
    const named = days.split(",");
    const unknown = named.find((day) => !(WEEKDAYS as readonly string[]).includes(day));
    if (unknown !== undefined) return { error: `"${unknown}" is not a day: name days as ${WEEKDAYS.join(",")}, or write day@HH:MM for every day.` };
    return { rule: { kind: "weekly", days: WEEKDAYS.filter((day) => named.includes(day)), minute } };
  }
  const seconds = secondsIn(value);
  if (seconds === undefined || seconds === 0) return { error: `"${text.trim()}" is not a rule. Write ${EVERY_FORMS}.` };
  if (seconds % 60 !== 0) return { error: "Write the time between returns in whole minutes." };
  if (seconds < MIN_EVERY_SECONDS || seconds > MAX_EVERY_SECONDS) {
    return { error: `A wake comes back every ${formatDuration(MIN_EVERY_SECONDS)} at the most often and every ${formatDuration(MAX_EVERY_SECONDS)} at the least.` };
  }
  return { rule: { kind: "interval", seconds } };
}

/** The rule as it is stored and shown to agents: `6h`, `1h30m`, `day@00:20`, `mon,fri@08:30`. */
export function everyText(rule: EveryRule): string {
  if (rule.kind === "daily") return `day@${clock(rule.minute)}`;
  if (rule.kind === "weekly") return `${rule.days.join(",")}@${clock(rule.minute)}`;
  const days = Math.floor(rule.seconds / UNITS.d);
  const hours = Math.floor((rule.seconds % UNITS.d) / UNITS.h);
  const minutes = Math.floor((rule.seconds % UNITS.h) / UNITS.m);
  return `${days > 0 ? `${days}d` : ""}${hours > 0 ? `${hours}h` : ""}${minutes > 0 ? `${minutes}m` : ""}`;
}

const DAY_NAMES: Record<Weekday, string> = { sun: "Sun", mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat" };

/** The rule in words, after "comes back": `every day at 00:20 UTC`, `every Mon, Fri at 08:30 UTC`, `every 6 h`. */
export function describeEvery(rule: EveryRule): string {
  if (rule.kind === "daily") return `every day at ${clock(rule.minute)} UTC`;
  if (rule.kind === "weekly") return `every ${rule.days.map((day) => DAY_NAMES[day]).join(", ")} at ${clock(rule.minute)} UTC`;
  return `every ${formatDuration(rule.seconds)}`;
}

/** `describeEvery` of a stored rule, or the rule as stored when this version cannot read it. */
export function describeStoredEvery(text: string): string {
  const parsed = parseEvery(text);
  return "rule" in parsed ? describeEvery(parsed.rule) : `every ${text}`;
}

/**
 * The first time after `now` that the rule names. An interval counts on past the time the wake was last due
 * (or set), the second argument, so its returns keep their place however late a pass finds them; times missed
 * meanwhile are skipped, not made up for.
 */
export function nextEvery(rule: EveryRule, from: Date, now: Date): Date {
  if (rule.kind === "interval") {
    const step = rule.seconds * 1_000;
    const passed = Math.max(0, Math.floor((now.getTime() - from.getTime()) / step) + 1);
    return new Date(from.getTime() + passed * step);
  }
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let day = 0; day <= 7; day += 1) {
    const at = new Date(midnight + day * UNITS.d * 1_000 + rule.minute * 60_000);
    const weekday = WEEKDAYS[at.getUTCDay()];
    if (at > now && (rule.kind === "daily" || (weekday !== undefined && rule.days.includes(weekday)))) return at;
  }
  throw new Error("A weekly rule names no day");
}
