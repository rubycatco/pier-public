import type { ConversationBackgroundDto, InboxTaskSummary, TaskDto, WakeDto } from "@pier/shared/protocol";

import { formatDayDivider, formatHourMinute, sameCalendarDay } from "../time.ts";

/** Use the same short wait, local return time and PR names in both lists. */
export function waitLabel(task: InboxTaskSummary, me: boolean): string {
  if (me) return task.waiting_on === "approval" ? "Approval needed" : "Answer needed";
  if (task.waiting_for !== null) return `Waiting on @${task.waiting_for}`;
  return task.waiting_on === "external" ? "External" : "Waiting";
}

/**
 * The top line of a Task that asks an agent (D-166 ①, §6): to whom it is handed and whether that agent, or one of them, is at work on it
 * now. With the wait's age beside it, the card says who has it and for how long in either column.
 */
export function handoffLabel(agents: readonly string[], atWork: boolean): string {
  return `Handed to ${agents.map((agent) => `@${agent}`).join(", ") || "@an agent"} · ${atWork ? "working on it" : "not working on it now"}`;
}

export function waitAge(task: Pick<TaskDto, "waiting_since">, now: number): string | undefined {
  return elapsed(task.waiting_since, now);
}

/** How long ago `since` was, briefly: `<1m`, `12m`, `3h`, `2d`. */
export function elapsed(since: string | null | undefined, now: number): string | undefined {
  if (!since) return undefined;
  const minutes = Math.floor((now - Date.parse(since)) / 60_000);
  if (!Number.isFinite(minutes)) return undefined;
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

export function returnLabel(wake: WakeDto, now: number, zone?: string): string {
  return backAt(wake.due_at, now, zone);
}

/** When someone is due back, briefly: `Back 15:25`, `Back Tomorrow 09:00`, `Due now`. */
export function backAt(dueAt: string, now: number, zone?: string): string {
  const at = new Date(dueAt);
  if (!Number.isFinite(at.getTime())) return "Coming back";
  if (at.getTime() <= now) return "Due now";
  const today = new Date(now);
  const day = sameCalendarDay(at, today, zone) ? "" : `${formatDayDivider(dueAt, today, zone)} `;
  return `Back ${day}${formatHourMinute(dueAt, zone)}`;
}

/** The commands whose end brings a Task's agent back, by the one that has run longest: `command check`, `command check +1`. */
export function commandLabel([first, ...more]: readonly Pick<ConversationBackgroundDto, "name">[]): string {
  if (first === undefined) return "a command";
  return `command ${first.name}${more.length > 0 ? ` +${more.length}` : ""}`;
}

/** The last recorded state is evidence of an open PR, not of a daemon being online. */
export function prLabel(entries: TaskDto["watched_prs"], now: number) {
  if (!entries?.length) return undefined;
  const prs = entries.map(({ pr }) => pr);
  const numbers = prs.map((pr) => pr.slice(pr.lastIndexOf("#")));
  const names = new Set(numbers).size === prs.length ? numbers : prs;
  const latest = entries.reduce((a, b) => a.last_event_at > b.last_event_at ? a : b);
  const age = elapsed(latest.last_event_at, now);
  const name = `PR ${names.join(", ")}`;
  const detail = age && ` · Last event ${age} ago`;
  return {
    name,
    detail,
    label: name + (detail ?? ""),
    title: entries.map(({ pr, last_event_at }) => `${pr} · ${last_event_at}`).join("\n"),
  };
}

/** Drop a repeated Task prefix from a one-line preview, preserving references to messages or other Tasks. */
export function wakePreview(ref: string, reason: string | null): string | null {
  if (!reason?.startsWith(ref)) return reason;
  const suffix = reason.slice(ref.length);
  const match = /^(?:[:：](?!\d)|。|\s)\s*(.+)$/u.exec(suffix);
  return match?.[1] || reason;
}
