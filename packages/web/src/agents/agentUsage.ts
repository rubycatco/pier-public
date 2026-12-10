/**
 * How an agent's spending, grouped by Task or target conversation and broken down by Run and turn, is worded for
 * `ui/AgentUsage.tsx`. Every status (`complete`, `partial`, `unknown`) stays distinct: unreported counts and unpriced
 * costs show "—", never 0, and 0 appears only when the server reported 0.
 */

import {
  AGENT_USAGE_TURNS_LISTED,
  type AgentUsageResponse,
  type RunUsageDto,
  type UsageCost,
  type UsageGroupDto,
  type UsagePeriod,
  type UsageTokens,
  type UsageValue,
} from "@pier/shared/protocol";

import { compactCount, exactCount } from "./agentDetails.ts";

export const UNKNOWN_USAGE = "—";

export const PERIOD_LABEL: Readonly<Record<UsagePeriod, string>> = {
  "24h": "24 hours",
  "7d": "7 days",
  all: "All time",
};

export const USAGE_DIMENSIONS = ["task", "conversation"] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

export const DIMENSION_LABEL: Readonly<Record<UsageDimension, string>> = {
  task: "By Task",
  conversation: "By conversation",
};

const USD_STANDARD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const USD_SUBCENT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

const USD_EXACT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export interface FormattedUsageText {
  readonly main: string;
  readonly note: string | null;
}

/** A token count and whether some Runs in it did not report that count; "—" when none did. */
export function tokenParts(item: UsageValue): FormattedUsageText {
  if (item.status === "unknown" || item.value === null) return { main: UNKNOWN_USAGE, note: null };
  return { main: compactCount(item.value), note: item.status === "partial" ? "partial" : null };
}

/** A compact token count with its status: `12.3K`, `12.3K (partial)`, `0`, or `—`. */
export function formatTokenValue(item: UsageValue): string {
  const { main, note } = tokenParts(item);
  return note === null ? main : `${main} (${note})`;
}

/** The exact token count for a tooltip, saying when it is unreported or covers only some Runs. */
export function exactTokenValue(item: UsageValue): string {
  if (item.status === "unknown" || item.value === null) return "Not reported";
  const count = exactCount(item.value);
  return item.status === "partial" ? `${count} (partial: some Runs did not report it)` : count;
}

const partInFull = (item: UsageValue, name: string): string =>
  item.status === "unknown" || item.value === null
    ? `${name} not reported`
    : item.status === "partial"
      ? `${exactCount(item.value)} ${name} (partial)`
      : `${exactCount(item.value)} ${name}`;

/** All five token counts in full, for a Run's or a turn's tooltip. */
export function tokensInFull(tokens: UsageTokens): string {
  return `${partInFull(tokens.input, "input")} (${partInFull(tokens.input_new, "new")}, ${partInFull(tokens.cache_read, "cache read")}, ${partInFull(tokens.cache_write, "cache write")}), ${partInFull(tokens.output, "output")}`;
}

/** Formats a known US dollar amount without rounding a positive sub-cent cost down to `$0.00`. */
export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd > 0 && usd < 0.0001) return "<$0.0001";
  if (Math.abs(usd) < 0.01) return USD_SUBCENT.format(usd);
  return USD_STANDARD.format(usd);
}

/** An estimated cost and whether it is only a partial estimate; "—" when nothing could be priced. */
export function costParts(cost: UsageCost): FormattedUsageText {
  if (cost.status === "unknown" || cost.usd === null) return { main: UNKNOWN_USAGE, note: null };
  return { main: formatUsd(cost.usd), note: cost.status === "partial" ? "partial estimate" : null };
}

/** A cost to six decimal places for a tooltip, stating that it is an API list-price estimate. */
export function exactCost(cost: UsageCost): string {
  if (cost.status === "unknown" || cost.usd === null) return "Not priced (model or price list unavailable)";
  const amount = cost.usd > 0 && cost.usd < 0.000001 ? "<$0.000001" : USD_EXACT.format(cost.usd);
  return cost.status === "partial"
    ? `${amount} (partial estimate, lower bound at API list prices)`
    : `${amount} (estimated at API list prices)`;
}

/** Explains the basis of every cost shown, including the cache-write rate assumption from the server. */
export function estimateNote(estimate: AgentUsageResponse["estimate"]): string {
  const rate = estimate.cache_write_rate === "5m" ? "the 5-minute rate" : `the ${estimate.cache_write_rate} rate`;
  return `Estimated at API list prices (price list ${estimate.current_price_version}), whatever the account pays. Cache writes are priced at ${rate} as a lower bound.`;
}

export interface InputCompositionBreakdown {
  readonly cacheReadPct: number;
  readonly cacheWritePct: number;
  readonly inputNewPct: number;
  readonly partial: boolean;
  readonly cacheReadLabel: string;
}

/**
 * Computes percentage shares across `cache_read`, `cache_write`, and `input_new` when all three counts are reported
 * and sum above zero. Returns `null` when any component is unreported (`unknown`) or total input is zero, so unknown
 * values are never misread as 0%.
 */
export function describeInputComposition(tokens: UsageTokens): InputCompositionBreakdown | null {
  const { input_new: inputNew, cache_read: cacheRead, cache_write: cacheWrite } = tokens;
  if (
    inputNew.status === "unknown" ||
    inputNew.value === null ||
    cacheRead.status === "unknown" ||
    cacheRead.value === null ||
    cacheWrite.status === "unknown" ||
    cacheWrite.value === null
  ) {
    return null;
  }
  const sum = inputNew.value + cacheRead.value + cacheWrite.value;
  if (sum <= 0) return null;
  const cacheReadPct = (cacheRead.value / sum) * 100;
  const cacheWritePct = (cacheWrite.value / sum) * 100;
  const inputNewPct = Math.max(0, 100 - cacheReadPct - cacheWritePct);
  const partial =
    inputNew.status === "partial" || cacheRead.status === "partial" || cacheWrite.status === "partial";
  return {
    cacheReadPct,
    cacheWritePct,
    inputNewPct,
    partial,
    cacheReadLabel: `${Math.round(cacheReadPct)}% cache read${partial ? " (partial)" : ""}`,
  };
}

/**
 * Share (`0..1`) of a group's estimated USD cost relative to the highest-spend priced group in `groups`,
 * or `null` when `cost` is unpriced or zero.
 */
export function groupCostShare(
  cost: UsageCost,
  groups: readonly Pick<UsageGroupDto, "summary">[],
): number | null {
  if (cost.status === "unknown" || cost.usd === null || cost.usd <= 0) return null;
  let maxUsd = 0;
  for (const group of groups) {
    const candidate = group.summary.cost;
    if (candidate.status !== "unknown" && candidate.usd !== null && candidate.usd > maxUsd) {
      maxUsd = candidate.usd;
    }
  }
  if (maxUsd <= 0) return null;
  return Math.min(1, Math.max(0, cost.usd / maxUsd));
}

export type GroupDisplay =
  | { readonly kind: "task"; readonly ref: string; readonly title: string; readonly target: string }
  | { readonly kind: "no_task"; readonly label: "Without a Task" }
  | { readonly kind: "conversation"; readonly target: string }
  | { readonly kind: "other"; readonly label: "Other" };

/** Names a usage group; tasks and conversations the caller cannot see (`hidden_task`, `hidden_conversation`) show as "Other". */
export function describeGroup(group: Pick<UsageGroupDto, "key" | "task" | "conversation">): GroupDisplay {
  if (group.key === "hidden_task" || group.key === "hidden_conversation") return { kind: "other", label: "Other" };
  if (group.key === "no_task") return { kind: "no_task", label: "Without a Task" };
  if (group.task !== null) {
    return {
      kind: "task",
      ref: group.task.ref,
      title: group.task.title,
      target: group.conversation?.target ?? group.task.ref,
    };
  }
  if (group.conversation !== null) return { kind: "conversation", target: group.conversation.target };
  return { kind: "other", label: "Other" };
}

/** A group's plain-text name, for labels and headings. */
export function groupHeading(group: Pick<UsageGroupDto, "key" | "task" | "conversation">): string {
  const display = describeGroup(group);
  switch (display.kind) {
    case "task":
      return `${display.ref} · ${display.title}`;
    case "conversation":
      return display.target;
    case "no_task":
    case "other":
      return display.label;
  }
}

/** Fallback heading when a kept group filter has no Runs in a newly chosen period. */
export function fallbackGroupHeading(key: string): string {
  if (key === "hidden_task" || key === "hidden_conversation") return "Other";
  if (key === "no_task") return "Without a Task";
  return "Selected group";
}

/** Finds the chosen group in either grouping list, when `usage.group` filters the Runs. */
export function selectedGroupOf(
  usage: Pick<AgentUsageResponse, "group" | "by_task" | "by_conversation">,
): UsageGroupDto | undefined {
  if (usage.group === null) return undefined;
  return usage.by_task.find((group) => group.key === usage.group) ?? usage.by_conversation.find((group) => group.key === usage.group);
}

/** Total matching Runs in the period (and chosen group, if any) — taken from the server's summary, never the 50-Run slice. */
export function matchingRunCount(
  usage: Pick<AgentUsageResponse, "group" | "total" | "by_task" | "by_conversation">,
): number {
  if (usage.group === null) return usage.total.runs;
  return selectedGroupOf(usage)?.summary.runs ?? 0;
}

/** Says how many Runs match, or `Latest 50 of N` when `more_runs` holds back older ones. */
export function runsCountLabel(
  usage: Pick<AgentUsageResponse, "runs" | "more_runs" | "group" | "total" | "by_task" | "by_conversation">,
): string {
  const total = matchingRunCount(usage);
  if (usage.more_runs) return `Latest ${exactCount(usage.runs.length)} of ${exactCount(total)}`;
  return `${exactCount(total)} ${total === 1 ? "Run" : "Runs"}`;
}

export type RunUsageItem =
  | {
      readonly key: string;
      readonly kind: "turn";
      readonly label: string;
      readonly ended_at: string;
      readonly tokens: UsageTokens;
      readonly cost: UsageCost;
    }
  | {
      readonly key: string;
      readonly kind: "unattributed";
      readonly label: "Unattributed";
      readonly detail: string;
      readonly note: string;
      readonly tokens: UsageTokens;
      readonly cost: UsageCost;
    };

/** Highest turn number recorded on a Run, across individual turns and unattributed gaps. */
export function turnCount(run: Pick<RunUsageDto, "turns_recorded" | "turns" | "unattributed">): number {
  if (!run.turns_recorded) return 0;
  let highest = 0;
  for (const turn of run.turns) if (turn.seq > highest) highest = turn.seq;
  for (const part of run.unattributed) {
    const end = part.through_seq ?? part.after_seq;
    if (end > highest) highest = end;
  }
  return highest;
}

/** Label for the button that opens a Run's per-turn breakdown; null for older Runs with no recorded turns. */
export function turnsButtonLabel(run: Pick<RunUsageDto, "turns_recorded" | "turns" | "unattributed">): string | null {
  if (!run.turns_recorded) return null;
  const count = turnCount(run);
  return count > 0 ? `${exactCount(count)} ${count === 1 ? "turn" : "turns"}` : "Turns";
}

/**
 * A Run's recorded turns and unattributed deltas in chronological order. Empty when `turns_recorded` is false, as older
 * Runs only know their total. An opening gap on a Run longer than `AGENT_USAGE_TURNS_LISTED` folds earlier turns
 * together rather than implying lost reports.
 */
export function runUsageItems(run: Pick<RunUsageDto, "turns_recorded" | "turns" | "unattributed">): RunUsageItem[] {
  if (!run.turns_recorded) return [];
  const highest = turnCount(run);
  const ordered: { readonly after: number; readonly order: number; readonly item: RunUsageItem }[] = [];

  for (const turn of run.turns) {
    ordered.push({
      after: turn.seq - 1,
      order: 0,
      item: {
        key: `turn:${turn.seq}`,
        kind: "turn",
        label: `Turn ${turn.seq}`,
        ended_at: turn.ended_at,
        tokens: turn.tokens,
        cost: turn.cost,
      },
    });
  }

  for (const part of run.unattributed) {
    if (part.kind === "after_last_turn") {
      const detail = part.after_seq > 0 ? `after turn ${part.after_seq}` : "at Run end";
      const note =
        part.after_seq > 0
          ? `Reported only when the Run ended, after turn ${part.after_seq}.`
          : "Reported only when the Run ended.";
      ordered.push({
        after: part.after_seq,
        order: 1,
        item: {
          key: `after:${part.after_seq}`,
          kind: "unattributed",
          label: "Unattributed",
          detail,
          note,
          tokens: part.tokens,
          cost: part.cost,
        },
      });
    } else {
      const from = part.after_seq + 1;
      const to = part.through_seq ?? from;
      const span = from === to ? `turn ${from}` : `turns ${from}–${to}`;
      const earlierFolded = part.after_seq === 0 && highest > AGENT_USAGE_TURNS_LISTED;
      const detail = earlierFolded ? `earlier ${span}` : `${span}, combined`;
      const note = earlierFolded
        ? `Only the latest ${AGENT_USAGE_TURNS_LISTED} turns are listed individually; earlier turns are combined here.`
        : `Combined across ${span} because intermediate turn reports did not arrive.`;
      ordered.push({
        after: part.after_seq,
        order: 0,
        item: {
          key: `gap:${part.after_seq}:${part.through_seq ?? "end"}`,
          kind: "unattributed",
          label: "Unattributed",
          detail,
          note,
          tokens: part.tokens,
          cost: part.cost,
        },
      });
    }
  }

  return ordered
    .toSorted((a, b) => a.after - b.after || a.order - b.order)
    .map((entry) => entry.item);
}
