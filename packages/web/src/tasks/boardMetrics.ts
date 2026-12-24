/**
 * The few numbers the Board shows the owner beside its work (T-1192, T-1336), each one a reason to act: what waits on
 * them and for how long (by the list of it), what they were asked today and how long it waited, what got done, and what
 * it cost. Every figure is read from what the page already asks the server for: the Board's own Tasks and requests, the
 * seven days of `GET /api/tasks/day/trends`, and the seven days of `GET /api/usage`. Days are calendar days in the page's
 * display time zone; "before" averages the six whole days before today, so a morning is not held against a day's full
 * count.
 */
import type { InboxRequest, TaskDto, TaskTrendsResponse, UsageSummaryDto, WorkspaceUsageResponse } from "@pier/shared/protocol";

import { formatUsd } from "../agents/agentUsage.ts";
import { hashForTarget, withMessage } from "../routeHash.ts";
import { formatCompactTokens, metricValue } from "../usage/workspaceUsage.ts";

/** Of what waits on the viewer now, put-off ones left out, the one that has waited longest. */
export interface WaitingFigure {
  /** How long it has waited, in milliseconds; null when nothing waits. */
  readonly oldestMs: number | null;
  /** Where that one is: a Task (`T-42`) or the conversation that asked (`#general:12`). */
  readonly oldestTarget: string | null;
  /** What opens it: the Task, or the asking message brought into view, as the Board's own request rows do. */
  readonly oldestHref: string | null;
}

export function waitingFigure(tasks: readonly TaskDto[], requests: readonly InboxRequest[], now: number): WaitingFigure {
  let oldest: { at: number; target: string; href: string } | undefined;
  const consider = (since: string | null | undefined, target: string, href: string) => {
    const at = since ? Date.parse(since) : Number.NaN;
    if (Number.isFinite(at) && (oldest === undefined || at < oldest.at)) oldest = { at, target, href };
  };
  for (const task of tasks) if (task.status === "waiting" && task.waiting_later_until == null) consider(task.waiting_since, task.ref, hashForTarget(task.ref));
  for (const { later_until, message, target } of requests) {
    if (later_until === undefined) consider(message.created_at, target, withMessage(hashForTarget(target), message.conv_seq));
  }
  return { oldestMs: oldest === undefined ? null : Math.max(0, now - oldest.at), oldestTarget: oldest?.target ?? null, oldestHref: oldest?.href ?? null };
}

/** One figure today and the daily average of the six days before; null where the server gave nothing to count. */
export interface Compared {
  readonly today: number | null;
  readonly before: number | null;
}

export interface DayFigures {
  /** Tasks done today. */
  readonly done: Compared;
  /** Pull requests the Tasks done today recorded as merged. */
  readonly merged: Compared;
  /** Requests made of the viewer today: answers and approvals asked in Tasks and in messages. */
  readonly asks: Compared;
  /** How long a request made today waited on average, until answered, asked again, or now. */
  readonly waitMs: Compared;
  /** The estimated cost of the Runs started today, in US dollars at API list prices. */
  readonly usd: Compared;
  /** Their tokens. */
  readonly tokens: Compared;
  /** Some usage is unpriced or priced at the lowest rate, so `usd.today` is a lower bound. */
  readonly costPartial: boolean;
}

const average = (values: readonly (number | null)[]): number | null => {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) / known.length;
};

const tokensOf = (summary: UsageSummaryDto | undefined): number | null => (summary ? metricValue(summary.tokens, "all").value ?? null : null);
const pick = <T,>(row: T | undefined, read: (row: T) => number | null): number | null => (row === undefined ? null : read(row));

/** Today's figures (`today` as `YYYY-MM-DD`) beside the six days before, from the two seven-day reads. */
export function dayFigures(today: string, trends: TaskTrendsResponse | undefined, usage: WorkspaceUsageResponse | undefined): DayFigures {
  const trendDays = trends?.days ?? [];
  const usageDays = usage?.days ?? [];
  const trendToday = trendDays.find((day) => day.date === today);
  const trendBefore = trendDays.filter((day) => day.date < today);
  const usageToday = usageDays.find((day) => day.date === today)?.total;
  const usageBefore = usageDays.filter((day) => day.date < today).map((day) => day.total);
  const asksBefore = trendBefore.reduce((sum, day) => sum + day.asks, 0);
  const waitedBefore = trendBefore.reduce((sum, day) => sum + day.waited_ms, 0);
  return {
    done: { today: pick(trendToday, (day) => day.done), before: average(trendBefore.map((day) => day.done)) },
    merged: { today: pick(trendToday, (day) => day.merged), before: average(trendBefore.map((day) => day.merged)) },
    asks: { today: pick(trendToday, (day) => day.asks), before: average(trendBefore.map((day) => day.asks)) },
    waitMs: {
      today: pick(trendToday, (day) => (day.asks > 0 ? day.waited_ms / day.asks : null)),
      before: asksBefore > 0 ? waitedBefore / asksBefore : null,
    },
    usd: { today: pick(usageToday, (total) => total.cost.usd ?? null), before: average(usageBefore.map((total) => total.cost.usd ?? null)) },
    tokens: { today: tokensOf(usageToday), before: average(usageBefore.map(tokensOf)) },
    costPartial: usageToday?.cost.status === "partial",
  };
}

/** A wait as people say it: `45s`, `12m`, `3h 5m`, `2d 4h`; `—` for none. */
export function waitText(ms: number | null): string {
  if (ms === null) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds === 0 && ms > 0 ? "<1s" : `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  return hours % 24 === 0 ? `${Math.floor(hours / 24)}d` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** A daily average as a count: whole numbers stay whole, small ones keep a decimal (`0.4`, `2.5`, `12`). */
export function countText(value: number | null): string {
  if (value === null) return "—";
  return value >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
}

/** Keep small amounts precise and round larger figures the same way for today and the previous days. */
export function usdText(usd: number | null): string {
  if (usd === null) return "—";
  return usd >= 10 ? `$${Math.round(usd).toLocaleString("en-US")}` : formatUsd(usd);
}

export function tokenText(tokens: number | null): string {
  return tokens === null ? "—" : formatCompactTokens(tokens);
}

export interface TodayFigure {
  readonly value: string;
  readonly label: string;
  readonly more?: string | undefined;
  /** The daily average of the six days before. */
  readonly usually?: string | undefined;
  /** It has a page of its own: Usage. */
  readonly usage?: boolean;
}

const usually = ({ before }: Compared, say: (value: number) => string) => before === null ? undefined : say(before);

/**
 * Today's figures for a narrow screen (T-1774): the few its one line has room for, and all of them. A figure that was
 * not read, or that this reader may not read, is left out rather than shown as a dash.
 */
export function todayWords({ done, merged, asks, waitMs, usd, tokens, costPartial }: DayFigures): { readonly short: readonly TodayFigure[]; readonly full: readonly TodayFigure[] } {
  const prs = merged.today === 1 ? "PR" : "PRs";
  const finished = done.today === null ? [] : [{ value: countText(done.today), label: "done" }];
  const pulls = merged.today === null ? [] : [{ value: countText(merged.today), label: prs }];
  const full: TodayFigure[] = [];
  if (done.today !== null) full.push({ value: countText(done.today), label: done.today === 1 ? "Task done" : "Tasks done", usually: usually(done, countText) });
  if (merged.today !== null) full.push({ value: countText(merged.today), label: `${prs} merged`, usually: usually(merged, countText) });
  if (asks.today !== null) {
    full.push({ value: countText(asks.today), label: "asked of you", usually: usually(asks, countText) });
    if (waitMs.today !== null) full.push({ value: waitText(waitMs.today), label: "average wait", usually: usually(waitMs, waitText) });
  }
  const used = tokens.today === null ? undefined : `${tokenText(tokens.today)} tokens`;
  if (usd.today !== null) full.push({ value: usdText(usd.today) + (costPartial ? "+" : ""), label: "spent", more: used, usually: usually(usd, usdText), usage: true });
  else if (tokens.today !== null) full.push({ value: tokenText(tokens.today), label: "tokens", usually: usually(tokens, tokenText), usage: true });
  return { short: [...finished, ...pulls], full };
}
