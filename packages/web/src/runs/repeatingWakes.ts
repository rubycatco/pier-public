/**
 * What Agent Details shows for each wake set with `pier wake --every` (T-1575):
 * its rule in words and in the reader's time zone, how long until it comes due next, and where it comes back to.
 * The rule is stored in UTC (`day@00:20`, `mon,fri@08:30`, `6h`); the next time a rule names (`due_at`) is an
 * instant, so the clock time and any shift of weekday in the reader's zone are read from it.
 */

import { formatDuration, parseEvery, WEEKDAYS, type ConversationDto, type WakeDto, type Weekday } from "@pier/shared/protocol";

import { calendarDateParts, formatHourMinute } from "../time.ts";
import { sortWakesSoonestFirst } from "./wakesSummary.ts";

/** Show just this agent's repeating wakes, soonest first. Older servers omit the rule. */
export function repeatingWakesFor(wakes: readonly WakeDto[], handle: string): WakeDto[] {
  return sortWakesSoonestFirst(wakes.filter((wake) => wake.agent_handle === handle && wake.every != null));
}

const UTC_ZONES = new Set(["UTC", "Etc/UTC", "Etc/GMT", "GMT", "Etc/UCT", "UCT", "Etc/Universal", "Universal", "Etc/Zulu", "Zulu"]);

const DAY_NAMES: Record<Weekday, string> = { sun: "Sun", mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat" };

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** Every so long, in words: `Every hour`, `Every 6 hours`, `Every 2 days`, `Every 1 hour 30 min`. */
function intervalWords(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0 && hours === 0 && minutes === 0) return days === 1 ? "Every day" : `Every ${plural(days, "day")}`;
  if (days === 0 && hours > 0 && minutes === 0) return hours === 1 ? "Every hour" : `Every ${plural(hours, "hour")}`;
  return `Every ${formatDuration(seconds)}`;
}

/** Day number of a calendar date, to tell how many days apart two dates are. */
const dayNumber = ({ year, month, day }: { year: number; month: number; day: number }): number => Date.UTC(year, month - 1, day) / 86_400_000;

/** The days a weekly rule names, `shift` days later (`-1`, `0` or `1`), in words: `Mon, Fri`. */
function shiftedDays(days: readonly Weekday[], shift: number): string {
  const indexes = days.map((day) => (WEEKDAYS.indexOf(day) + shift + 7) % 7).toSorted((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return indexes.map((index) => DAY_NAMES[WEEKDAYS[index] ?? "mon"]).join(", ");
}

export interface RuleWords {
  /** In the reader's time zone: `Every day at 08:20`, `Every Mon, Fri at 16:30`, `Every 6 hours`. */
  readonly text: string;
  /** The same rule in UTC, as the agent set it, when that reads differently: `Every day at 00:20 UTC`. */
  readonly utc: string | undefined;
}

/**
 * How often a wake comes back, in words, at the clock time it comes due in `timeZone`. `dueAt` is a time the rule
 * names, so it gives the clock time there and whether the day there differs from the day in UTC.
 */
export function ruleWords(every: string, dueAt: string, timeZone: string): RuleWords {
  const parsed = parseEvery(every);
  if (!("rule" in parsed)) return { text: `Every ${every}`, utc: undefined };
  const { rule } = parsed;
  if (rule.kind === "interval") return { text: intervalWords(rule.seconds), utc: undefined };
  const clockUtc = `${String(Math.floor(rule.minute / 60)).padStart(2, "0")}:${String(rule.minute % 60).padStart(2, "0")}`;
  const utc = rule.kind === "daily" ? `Every day at ${clockUtc} UTC` : `Every ${shiftedDays(rule.days, 0)} at ${clockUtc} UTC`;
  const due = new Date(dueAt);
  if (UTC_ZONES.has(timeZone) || Number.isNaN(due.getTime())) return { text: utc, utc: undefined };
  const clock = formatHourMinute(dueAt, timeZone);
  const shift = dayNumber(calendarDateParts(due, timeZone)) - dayNumber(calendarDateParts(due, "UTC"));
  const text = rule.kind === "daily" ? `Every day at ${clock}` : `Every ${shiftedDays(rule.days, shift)} at ${clock}`;
  return { text, utc: text === utc ? undefined : utc };
}

/** How long until `dueAt`, for the line under a wake: `in 42 min`, `in 2 h 58 min`, `in 3 d 4 h`, or `due now`. */
export function untilDue(dueAt: string, nowMs: number): string {
  const seconds = (Date.parse(dueAt) - nowMs) / 1_000;
  if (!Number.isFinite(seconds)) return dueAt;
  if (seconds < 60) return "due now";
  // Minutes are enough: a list that moves by the second only distracts.
  return `in ${formatDuration(Math.floor(seconds / 60) * 60)}`;
}

/** Where a wake comes back to, and what to read to name it by its title. */
export type WakePlace =
  | { readonly kind: "task"; readonly ref: string }
  | { readonly kind: "doc"; readonly ref: string }
  | { readonly kind: "thread"; readonly parent: string; readonly seq: number }
  | { readonly kind: "channel"; readonly label: string }
  | { readonly kind: "dm"; readonly label: string }
  | { readonly kind: "other" };

/** What a wake's conversation is, from its kind and how the reader addresses it (`ConversationDto.target`). */
export function wakePlace(conversation: Pick<ConversationDto, "kind" | "target">): WakePlace {
  const { kind, target } = conversation;
  if (kind === "task" && /^T-\d+$/.test(target)) return { kind: "task", ref: target };
  if (kind === "doc" && /^D-\d+$/.test(target)) return { kind: "doc", ref: target };
  if (kind === "thread") {
    const match = /^([#@][^:\s]+):(\d+)$/.exec(target);
    if (match !== null) return { kind: "thread", parent: match[1] ?? "", seq: Number(match[2]) };
  }
  if ((kind === "channel" || kind === "private") && target.startsWith("#")) return { kind: "channel", label: target };
  if (kind === "dm" && target.startsWith("@")) return { kind: "dm", label: target };
  // An archived channel, or one the owner only looks on at: its target is an id, which names nothing to a reader.
  return { kind: "other" };
}

/** How a reader addresses where a wake comes back to: `T-42`, `D-7`, `#dev:284`, `#dev`, `@bob`. */
export function placeLabel(place: WakePlace): string {
  if (place.kind === "task" || place.kind === "doc") return place.ref;
  if (place.kind === "thread") return `${place.parent}:${place.seq}`;
  if (place.kind === "other") return "Archived conversation";
  return place.label;
}

/** A reason this long or longer folds to two lines, with a button to read it all. */
export const LONG_REASON = 160;
