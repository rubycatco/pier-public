import type { UsageSummaryDto, WorkspaceUsageResponse, WorkspaceUsageSeriesDto } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { UsageError, type Client } from "./api.ts";
import { compactCount, usageCommand } from "./usage.ts";

const fail = (): never => {
  throw new Error("not used");
};

const summary = (runs: number, input: number, output: number, usd: number, status: "complete" | "partial" = "complete"): UsageSummaryDto => ({
  runs,
  tokens: {
    input: { value: input, status },
    input_new: { value: null, status: "unknown" },
    cache_read: { value: Math.round(input * 0.9), status },
    cache_write: { value: 0, status },
    output: { value: output, status },
  },
  cost: { usd, status },
});

const series = (key: string, values: Partial<WorkspaceUsageSeriesDto>, of: UsageSummaryDto): WorkspaceUsageSeriesDto => ({
  key,
  dimension: "runtime",
  model: null,
  agent_handle: null,
  agent_display_name: null,
  agent_avatar_seed: null,
  runtime: null,
  runner_name: null,
  summary: of,
  ...values,
});

const NONE = summary(0, 0, 0, 0);
const USAGE: WorkspaceUsageResponse = {
  period: "7d",
  time_zone: "UTC",
  since: "2026-12-06T00:00:00.000Z",
  until: "2026-12-13T00:00:00.000Z",
  estimate: {} as WorkspaceUsageResponse["estimate"],
  total: summary(12, 41_200_000, 310_000, 98.5, "partial"),
  days: [
    { date: "2026-12-10", total: NONE, by_model: [], by_agent: [], by_runtime: [], by_computer: [] },
    {
      date: "2026-12-11",
      total: summary(10, 40_000_000, 300_000, 95),
      by_model: [],
      by_agent: [],
      by_runtime: [
        { key: "runtime:claude", summary: summary(8, 38_000_000, 250_000, 90) },
        { key: "runtime:codex", summary: summary(2, 2_000_000, 50_000, 5) },
      ],
      by_computer: [],
    },
  ],
  by_model: [series("model:claude-opus-5-5", { dimension: "model", model: "claude-opus-5-5" }, summary(8, 38_000_000, 250_000, 90))],
  by_agent: [series("agent:scout", { dimension: "agent", agent_handle: "scout" }, summary(8, 38_000_000, 250_000, 90))],
  by_runtime: [
    series("runtime:claude", { runtime: "claude" }, summary(10, 39_000_000, 260_000, 93.5, "partial")),
    series("runtime:codex", { runtime: "codex" }, summary(2, 2_200_000, 50_000, 5)),
  ],
  by_computer: [series("computer:id-mini", { dimension: "computer", runner_name: "mini" }, summary(12, 41_200_000, 310_000, 98.5, "partial"))],
};

function server(answer: WorkspaceUsageResponse) {
  const asked: string[] = [];
  const shown: string[] = [];
  const client: Client = {
    get: <T>(path: string): Promise<T> => {
      asked.push(path);
      return Promise.resolve(answer as T);
    },
    post: fail,
    put: fail,
    delete: fail,
    upload: fail,
    download: fail,
    patch: fail,
  };
  const show = <T>(response: T, asText: (response: T) => string): void => {
    shown.push(asText(response));
  };
  return { asked, shown, context: { client, show } };
}

describe("pier usage (T-408)", () => {
  it("asks for the period and time zone given, and the server's defaults otherwise", async () => {
    const { asked, context } = server(USAGE);
    await usageCommand(context, []);
    await usageCommand(context, ["--period", "30d", "--tz", "Asia/Shanghai"]);
    expect(asked).toEqual(["/api/usage", "/api/usage?period=30d&tz=Asia%2FShanghai"]);
    await expect(usageCommand(context, ["--period", "1d"])).rejects.toThrow(UsageError);
    await expect(usageCommand(context, ["yesterday"])).rejects.toThrow(UsageError);
  });

  it("shows the totals by runtime, agent, machine and model, and each day with Runs by runtime", async () => {
    const { shown, context } = server(USAGE);
    await usageCommand(context, []);
    const text = shown[0] ?? "";
    expect(text).toContain("by the day they were used: 2026-12-10 to 2026-12-11 (7d, days in UTC).");
    expect(text).toContain(
      [
        "                   Runs   input  cache read  output     cost",
        "In all               12  41.2M+      37.1M+   310k+  $98.50+",
        "",
        "By runtime",
        "  claude             10    39M+      35.1M+   260k+  $93.50+",
        "  codex               2    2.2M          2M     50k    $5.00",
        "",
        "By agent",
        "  @scout              8     38M       34.2M    250k   $90.00",
        "",
        "By machine",
        "  mini               12  41.2M+      37.1M+   310k+  $98.50+",
        "",
        "By model",
        "  claude-opus-5-5     8     38M       34.2M    250k   $90.00",
      ].join("\n"),
    );
    expect(text).toContain("Each day by runtime, oldest first (input / output, cost):\n  2026-12-11  claude  38M / 250k  $90.00\n              codex     2M / 50k   $5.00");
    expect(text).not.toContain("2026-12-10  ");
  });

  it("writes counts short", () => {
    expect([950, 12_345, 4_500_000, 1_200_000_000, 2_000_000].map(compactCount)).toEqual(["950", "12.3k", "4.5M", "1.2B", "2M"]);
  });

  it("aligns columns by terminal width when a machine name contains CJK characters", async () => {
    const withCjk: WorkspaceUsageResponse = {
      ...USAGE,
      by_computer: [
        series("computer:id-mini", { dimension: "computer", runner_name: "mini" }, summary(8, 30_000_000, 200_000, 70)),
        series("computer:id-zh", { dimension: "computer", runner_name: "测试机" }, summary(4, 11_200_000, 110_000, 28.5)),
      ],
    };
    const { shown, context } = server(withCjk);
    await usageCommand(context, []);
    const text = shown[0] ?? "";
    expect(text).toContain(
      [
        "By machine",
        "  mini                8     30M         27M    200k   $70.00",
        "  测试机              4   11.2M       10.1M    110k   $28.50",
      ].join("\n"),
    );
  });
});
