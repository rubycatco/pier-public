/**
 * `pier runners --usage`: how much of its account's limits each runtime on each machine has used, and when each
 * window resets, as the Computers page shows it (T-407), for an owner or an admin agent to plan work by. The server
 * answers with the last read, however old, and reads the runtime again only the first time or on `--refresh`.
 */

import {
  balanceText,
  formatMinute,
  OWN_CLAUDE_ACCOUNT,
  percentUsed,
  readAgo,
  resetCount,
  resetNote,
  usageRuntimes,
  type RunnerDto,
  type RunnersResponse,
  type RuntimeUsageResponse,
} from "@pier/shared/protocol";

import type { Client } from "./api.ts";

/** One runtime on one machine: what the server answered, or why it could not. */
export type RuntimeUsageEntry =
  | { readonly runtime: string; readonly account?: string; readonly usage: RuntimeUsageResponse }
  | { readonly runtime: string; readonly account?: string; readonly error: string };

export interface RunnerUsage {
  readonly runner: RunnerDto;
  readonly usage: readonly RuntimeUsageEntry[];
}

export interface RunnersUsageResponse {
  readonly runners: readonly RunnerUsage[];
}

/** What is read of a machine: each runtime the page shows a card for, and each of its other Claude accounts that is signed in. */
function toRead(runner: RunnerDto): readonly { readonly runtime: string; readonly account?: string }[] {
  const others = runner.disabled_runtimes?.includes("claude") === true ? [] : (runner.claude_accounts?.accounts ?? []);
  return [
    ...usageRuntimes(runner).map((runtime) => ({ runtime })),
    ...others.filter(({ name, problem }) => name !== OWN_CLAUDE_ACCOUNT && problem === undefined).map(({ name }) => ({ runtime: "claude", account: name })),
  ];
}

/**
 * Reads each machine's runtimes, those the page shows a card for, one after another: the server reads a machine's
 * runtimes one at a time anyway. A runtime that cannot be read says why on its own line; the others are still shown.
 */
export async function readRunnersUsage(client: Client, { runners }: RunnersResponse, refresh: boolean): Promise<RunnersUsageResponse> {
  const read: RunnerUsage[] = [];
  for (const runner of runners) {
    const usage: RuntimeUsageEntry[] = [];
    for (const each of toRead(runner)) {
      try {
        const query = new URLSearchParams({ ...(refresh ? { refresh: "true" } : {}), ...(each.account === undefined ? {} : { account: each.account }) }).toString();
        const path = `/api/runners/${encodeURIComponent(runner.id)}/runtime-usage/${encodeURIComponent(each.runtime)}${query === "" ? "" : `?${query}`}`;
        usage.push({ ...each, usage: await client.get<RuntimeUsageResponse>(path) });
      } catch (error) {
        // Refused for the caller as a whole: say so once, not on every line.
        if (isForbidden(error)) throw error;
        usage.push({ ...each, error: error instanceof Error ? error.message : String(error) });
      }
    }
    read.push({ runner, usage });
  }
  return { runners: read };
}

const isForbidden = (error: unknown): boolean => typeof error === "object" && error !== null && (error as { readonly status?: unknown }).status === 403;

/** Each machine as `pier runners` lists it, and under it each runtime's account. */
export function formatRunnersUsage({ runners }: RunnersUsageResponse, formatRunner: (runner: RunnerDto) => string, now: Date = new Date()): string {
  if (runners.length === 0) return "No machines yet.";
  return runners
    .map(({ runner, usage }) => {
      const lines = [formatRunner(runner)];
      if (usage.length === 0) lines.push("  No enabled runtime on this machine has reported being installed and signed in.");
      for (const entry of usage) lines.push(...formatEntry(entry, now));
      return lines.join("\n");
    })
    .join("\n");
}

function formatEntry(entry: RuntimeUsageEntry, now: Date): string[] {
  const runtime = entry.account === undefined ? entry.runtime : `${entry.runtime}, account "${entry.account}"`;
  if ("error" in entry) return [`  ${runtime}: not read: ${entry.error}`];
  const { usage: response } = entry;
  const { usage } = response;
  const read = `read ${readAgo(response.read_at, now)} (${formatMinute(response.read_at)})`;
  const lines: string[] = [];
  if (usage.status !== "available") {
    const what = usage.status === "reauth_required" ? "must be logged in again" : usage.status === "unsupported" ? "cannot say" : "not read";
    lines.push(`  ${runtime}: ${what}, ${read}: ${usage.reason}`);
  } else {
    const about = [usage.plan === undefined ? undefined : `plan ${usage.plan}`, usage.account, usage.rate_limited ? "rate limited now" : undefined].filter(
      (part): part is string => part !== undefined,
    );
    lines.push(`  ${runtime}: ${[...about, read].join(", ")}`);
    if (usage.windows.length === 0) lines.push(`    no usage limits reported`);
    for (const window of usage.windows) {
      const note = resetNote(window, now, formatMinute);
      lines.push(`    ${window.label}: ${percentUsed(window.used_ratio)} used${note === undefined ? "" : `; ${note.charAt(0).toLowerCase()}${note.slice(1)}`}`);
    }
    if (usage.credits !== undefined) {
      const { credits } = usage;
      const balance = credits.unlimited === true ? "unlimited" : credits.balance !== undefined ? balanceText(credits.balance) : credits.available ? "available" : "none";
      lines.push(`    credits: ${balance}`);
    }
    const held = usage.limit_resets?.available ?? 0;
    if (held > 0) lines.push(`    holds ${resetCount(held)}${response.can_redeem ? "" : "; only an owner spends one, on the Computers page"}`);
    if (response.redeem_note !== undefined) lines.push(`    ${response.redeem_note}`);
  }
  if (response.refresh_failed !== undefined) {
    lines.push(`    the last refresh, ${readAgo(response.refresh_failed.at, now)}, read nothing new: ${response.refresh_failed.reason}`);
  }
  const { limit } = response;
  if (limit !== undefined && Date.parse(limit.until) > now.getTime()) {
    const kind = limit.failure === "rate_limited" ? "is rate limited" : `reached a usage limit${limit.limit_type === null ? "" : ` (${limit.limit_type})`}`;
    const until = limit.reset_reported ? `it resets at ${formatMinute(limit.until)}` : `Pier tries again after ${formatMinute(limit.until)}`;
    lines.push(`    Pier's agents wait: the account ${kind}; ${until}`);
  }
  return lines;
}
