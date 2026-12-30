/**
 * `pier usage`: the tokens every Run in the workspace used, by the day they were used, as the Usage page shows them
 * (`GET /api/usage`), for the owner and every agent (T-408): totals by runtime, agent, machine and model, and each
 * day by runtime. Not an account's limits: those are `pier runners --usage` (T-407).
 */


import {
  textWidth,
  WORKSPACE_USAGE_PERIODS,
  type UsageCost,
  type UsageSummaryDto,
  type UsageValue,
  type WorkspaceUsageResponse,
  type WorkspaceUsageSeriesDto,
} from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { parseArgs } from "./arguments.ts";

export const USAGE_HELP = `Usage: pier usage [--period 7d|14d|30d|90d] [--tz <time zone>]

The tokens every Run in the workspace used, counted on the day they were used: in all, by runtime, agent, machine
and model, and each day by runtime. A Run counts on each day it used tokens and once in the period total. Costs are
estimates at the API's list prices, whatever the account pays; a + marks a lower bound, where some Runs did not report
a count or a model could not be priced. For how much of an account's limits is left and when they reset, see
pier runners --usage.

      --period <days>              7d, 14d (the default), 30d or 90d, today included
      --tz <time zone>             where a day starts, such as Asia/Shanghai (default: UTC)`;

interface UsageContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

export async function usageCommand({ client, show }: UsageContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { period: { type: "string" }, tz: { type: "string" } } });
  if (positionals.length > 0) throw new UsageError(`pier usage takes no ${positionals[0]}.\n\n${USAGE_HELP}`);
  if (values.period !== undefined && !(WORKSPACE_USAGE_PERIODS as readonly string[]).includes(values.period)) {
    throw new UsageError(`--period takes ${WORKSPACE_USAGE_PERIODS.join(", ")}, not ${values.period}.`);
  }
  const query = new URLSearchParams({ ...(values.period === undefined ? {} : { period: values.period }), ...(values.tz === undefined ? {} : { tz: values.tz }) });
  const path = query.size === 0 ? "/api/usage" : `/api/usage?${query}`;
  show(await client.get<WorkspaceUsageResponse>(path), formatWorkspaceUsage);
  return 0;
}

/** A count of tokens in a few characters: 950, 12.3k, 4.5M, 1.2B. */
export function compactCount(count: number): string {
  const units: [number, string][] = [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "k"],
  ];
  for (const [size, unit] of units) {
    if (count >= size) return `${(count / size).toFixed(1).replace(/\.0$/u, "")}${unit}`;
  }
  return String(count);
}

const partly = (status: UsageValue["status"]): string => (status === "partial" ? "+" : "");
export const tokensText = ({ value, status }: UsageValue): string => (value === null ? "—" : `${compactCount(value)}${partly(status)}`);
export const costText = ({ usd, status }: UsageCost): string => (usd === null ? "—" : `$${usd.toFixed(2)}${partly(status)}`);

const summaryCells = ({ runs, tokens, cost }: UsageSummaryDto): string[] => [
  String(runs),
  tokensText(tokens.input),
  tokensText(tokens.cache_read),
  tokensText(tokens.output),
  costText(cost),
];

function nameOf(series: WorkspaceUsageSeriesDto): string {
  switch (series.dimension) {
    case "agent":
      return series.agent_handle === null ? series.key : `@${series.agent_handle}`;
    case "runtime":
      return series.runtime ?? "no runtime";
    case "computer":
      return series.runner_name ?? series.key;
    case "model":
      return series.model ?? "no model";
  }
}

/**
 * Rows of cells as columns, each as wide as its widest cell; the first `left` columns left-aligned, the others right.
 * A row of one cell, such as a heading, is written as it is and sets no width.
 */
function columns(rows: readonly (readonly string[])[], left = 1): string[] {
  const table = rows.filter((row) => row.length > 1);
  const widths = (table[0] ?? []).map((_, index) => Math.max(...table.map((row) => textWidth(row[index] ?? ""))));
  return rows.map((row) =>
    row.length === 1
      ? (row[0] ?? "")
      : row
          .map((cell, index) => {
            const pad = " ".repeat(Math.max(0, (widths[index] ?? 0) - textWidth(cell)));
            return index < left ? `${cell}${pad}` : `${pad}${cell}`;
          })
          .join("  ")
          .trimEnd(),
  );
}

export function formatWorkspaceUsage(usage: WorkspaceUsageResponse): string {
  const first = usage.days[0]?.date ?? usage.since.slice(0, 10);
  const last = usage.days.at(-1)?.date ?? usage.until.slice(0, 10);
  const rows: string[][] = [
    ["", "Runs", "input", "cache read", "output", "cost"],
    ["In all", ...summaryCells(usage.total)],
  ];
  const groups: [string, readonly WorkspaceUsageSeriesDto[]][] = [
    ["By runtime", usage.by_runtime],
    ["By agent", usage.by_agent],
    ["By machine", usage.by_computer],
    ["By model", usage.by_model],
  ];
  for (const [title, series] of groups) {
    if (series.length === 0) continue;
    rows.push([""], [title], ...series.map((one) => [`  ${nameOf(one)}`, ...summaryCells(one.summary)]));
  }
  const lines = [`Tokens used by the workspace's Runs, by the day they were used: ${first} to ${last} (${usage.period}, days in ${usage.time_zone}).`, "", ...columns(rows)];
  const runtimeNames = new Map(usage.by_runtime.map((series) => [series.key, nameOf(series)]));
  const days = usage.days.filter((day) => day.total.runs > 0);
  if (days.length > 0) {
    lines.push("", "Each day by runtime, oldest first (input / output, cost):");
    const perDay = days.flatMap((day) =>
      day.by_runtime.map((slice, index) => [
        `  ${index === 0 ? day.date : ""}`,
        runtimeNames.get(slice.key) ?? slice.key,
        `${tokensText(slice.summary.tokens.input)} / ${tokensText(slice.summary.tokens.output)}`,
        costText(slice.summary.cost),
      ]),
    );
    lines.push(...columns(perDay, 2));
  }
  lines.push("", "Costs are estimates at the API's list prices; + marks a lower bound.");
  return lines.join("\n");
}
