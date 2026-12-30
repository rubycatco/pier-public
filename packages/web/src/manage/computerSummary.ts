import {
  percentUsed, readAgo, span, usageLevel, usageRuntimes,
  type CachedRuntimeUsageDto, type ChangelogResponse, type ClaudeAccountProblem, type RunnerDto, type RuntimeUsageWindowDto,
} from "@pier/shared/protocol";
import { runtimeName } from "../agents/agentDetails.ts";
import { accountInLimits, accountName, CLAUDE, readableAccounts } from "../agents/claudeAccounts.ts";
import type { ComputerRuntimeSlotGroup } from "../runs/slots.ts";

/** The same evidence as the CLI needs. Two different hashes alone say nothing about order. */
export function agentChanges(build: string | null, server: string | undefined, log: ChangelogResponse | undefined) {
  return build && server && build !== server && log?.commit === server && log.continuous ? log.entries : [];
}

const WEEK = 7 * 86_400_000;
const weekLabel = /^(?:weekly|(?:codex · )?1 week|current week(?: \(all models\))?|7 days)$/i;

/** Older daemons did not always send scope or duration. Never use a model's window as the account's. */
function accountWeek(windows: readonly RuntimeUsageWindowDto[]) {
  const weeks = windows.filter((window) =>
    (window.scope === undefined || window.scope.kind === "account") &&
    (window.duration_ms === undefined ? weekLabel.test(window.label) : window.duration_ms === WEEK),
  );
  return weeks.find((window) => window.scope?.kind === "account") ??
    weeks.find((window) => window.id === "seven_day" || weekLabel.test(window.label));
}

export function weeklyQuota(record: CachedRuntimeUsageDto | undefined, nowMs: number) {
  if (!record) return undefined;
  const week = accountWeek(record.windows);
  if (!week) return undefined;
  const reset = week.resets_at ? Date.parse(week.resets_at) : undefined;
  // A passed reset is no evidence of what the next period has used.
  if ((reset !== undefined && !(reset > nowMs)) || nowMs - Date.parse(record.read_at) >= WEEK) return undefined;
  return {
    remaining: percentUsed(1 - week.used_ratio),
    level: usageLevel(week.used_ratio),
    reset: reset === undefined ? "—" : reset - nowMs < 60_000 ? "<1m" : compact(span(reset - nowMs)),
    resetAt: week.resets_at,
  };
}

/**
 * Why a runtime shows no weekly quota, in words rather than a dash: never read, read but with no account-wide
 * weekly window, or read before a reset (or over a week ago) so that what it said no longer holds.
 */
export function quotaGap(record: CachedRuntimeUsageDto | undefined, nowMs: number): string | undefined {
  if (!record) return "Not read yet";
  if (weeklyQuota(record, nowMs)) return undefined;
  return accountWeek(record.windows) ? "Reset since read" : "No weekly limit";
}

/** A reading older than this is marked as old: its value is shown dimmed, with how long ago it was read. */
export const QUOTA_STALE_MS = 3_600_000;

const compact = (text: string) => text.replace(/ min\b/g, "m").replace(/ ([dh])\b/g, "$1");

/** What an account has left, as last read. */
export interface AccountReading {
  /** What to call the account, where the computer has several for the runtime. */
  readonly account?: string | undefined;
  readonly quota: ReturnType<typeof weeklyQuota>;
  /** Why it has no `quota`. */
  readonly gap: string | undefined;
  readonly failed: boolean;
  readonly age: string | undefined;
  readonly stale: boolean;
}

export const CANNOT_READ: Readonly<Record<ClaudeAccountProblem, string>> = { signed_out: "Signed out", overridden: "Another sign-in comes first", unknown: "Not confirmed" };

function reading(record: CachedRuntimeUsageDto | undefined, nowMs: number, account?: string): AccountReading {
  const readMs = record ? nowMs - Date.parse(record.read_at) : 0;
  return {
    account,
    quota: weeklyQuota(record, nowMs),
    gap: quotaGap(record, nowMs),
    failed: record?.refresh_failed === true,
    age: record && compact(readAgo(record.read_at, new Date(nowMs))),
    stale: readMs >= QUOTA_STALE_MS,
  };
}

/** One for each account of the runtime: more than one only for Claude, on a computer signed in to several. */
function readingsOf(runner: RunnerDto, runtime: string, installed: boolean, usage: readonly CachedRuntimeUsageDto[], nowMs: number): AccountReading[] {
  const recordOf = (account?: string) => usage.find((item) => item.runner_id === runner.id && item.runtime === runtime && item.account === account);
  const accounts = runtime === CLAUDE && !runner.disabled_runtimes?.includes(CLAUDE) ? readableAccounts(runner) : [];
  if (accounts.length === 0) return installed ? [reading(recordOf(), nowMs)] : [];
  return accounts.map(({ name, problem }) =>
    problem === undefined
      ? reading(recordOf(accountInLimits(name)), nowMs, accountName(name))
      : { account: accountName(name), quota: undefined, gap: CANNOT_READ[problem], failed: false, age: undefined, stale: false },
  );
}

/** All busy, queued or limited runtimes stay in view, even without an account-wide weekly window. */
export function comparisonRows(
  runner: RunnerDto,
  groups: readonly ComputerRuntimeSlotGroup[] | undefined,
  usage: readonly CachedRuntimeUsageDto[],
  nowMs: number,
) {
  const installed = usageRuntimes(runner);
  const withAccounts = readableAccounts(runner).length > 0 && !runner.disabled_runtimes?.includes(CLAUDE) ? [CLAUDE] : [];
  const keys = new Set([...installed, ...withAccounts, ...(groups ?? []).flatMap(({ runtime }) => runtime ? [runtime] : [])]);
  const rows = Array.from(keys, (runtime) => {
    const group = groups?.find((entry) => entry.runtime === runtime);
    const readings = readingsOf(runner, runtime, installed.includes(runtime), usage, nowMs);
    const counts = group?.counts;
    const showSlots = groups !== undefined && ((runner.accepts_work && readings.length > 0) || Boolean(counts?.atWorkTotal));
    const used = counts?.atWorkTasks ?? 0;
    const cap = runner.task_slots;
    const primary = runtime === "claude" || runtime === "codex";
    return {
      runtime,
      label: runtime === "claude" ? "Claude" : runtimeName(runtime),
      primary,
      important: primary || readings.some(({ quota }) => quota) || Boolean(group?.atWork.length || group?.queued.length || group?.limits.length),
      readings,
      slots: showSlots ? {
        used, cap,
        ratio: cap ? Math.min(used / cap, 1) : 0,
        full: Boolean(counts?.totalFull || (cap > 0 && counts?.taskFull) || counts?.overTaskLimit),
      } : undefined,
    };
  });
  const visible = rows.some((row) => row.important) ? rows.filter((row) => row.important) : rows;
  return visible.toSorted((a, b) => Number(b.primary) - Number(a.primary) || a.label.localeCompare(b.label));
}

const resetsIn = (reset: string) => (reset === "—" ? undefined : `Resets in ${reset}`);

/** The key of a mark about a weekly quota. */
export const quotaKey = (runtime: string, account: string | undefined): string => `quota-${runtime}${account === undefined ? "" : `/${account}`}`;

export interface ComputerAttention {
  readonly key: string;
  /** The runtime whose quota it is about. */
  readonly runtime?: string | undefined;
  readonly text: string;
  /** `amber` when agents are held back or something runs low, `neutral` for an update to make. */
  readonly tone: "amber" | "neutral";
  readonly title?: string | undefined;
}

/**
 * What on one computer asks for the owner's hand, most pressing first, so the list can say it at the top of the
 * card: a weekly quota used up or running low, memory or disk running low, a daemon older than the server.
 * Readings from a computer that is offline are left out: its status says so already.
 */
export function computerAttention({
  online,
  rows,
  machine,
  daemonChanges,
}: {
  readonly online: boolean;
  readonly rows: readonly { readonly runtime: string; readonly label: string; readonly readings: readonly Pick<AccountReading, "account" | "quota">[] }[];
  readonly machine: readonly { readonly kind: "memory" | "disk"; readonly low: boolean; readonly usedRatio: number; readonly title: string }[];
  readonly daemonChanges: number;
}): ComputerAttention[] {
  if (!online) return [];
  const items: ComputerAttention[] = [];
  const quotas = rows.flatMap(({ runtime, label, readings }) =>
    readings.flatMap(({ account, quota }) => (quota === undefined ? [] : [{ key: quotaKey(runtime, account), runtime, name: account === undefined ? label : `${label} (${account})`, quota }])),
  );
  for (const { key, runtime, name, quota } of quotas) {
    if (quota.level === "full") items.push({ key, runtime, text: `${name} weekly quota used up`, tone: "amber", title: resetsIn(quota.reset) });
  }
  for (const { key, runtime, name, quota } of quotas) {
    if (quota.level === "high") items.push({ key, runtime, text: `${name} ${quota.remaining} left this week`, tone: "amber", title: resetsIn(quota.reset) });
  }
  for (const item of machine) {
    if (!item.low) continue;
    const used = `${Math.round(item.usedRatio * 100)}%`;
    items.push({ key: item.kind, text: item.kind === "disk" ? `Disk ${used} full` : `Memory ${used} used`, tone: "amber", title: item.title });
  }
  if (daemonChanges > 0) {
    items.push({
      key: "daemon",
      text: "Daemon out of date",
      tone: "neutral",
      title: `${daemonChanges} agent ${daemonChanges === 1 ? "change" : "changes"} since it was built: run pier daemon upgrade on it.`,
    });
  }
  return items;
}
