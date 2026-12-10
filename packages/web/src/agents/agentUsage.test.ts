import { describe, expect, it } from "vitest";

import {
  AGENT_USAGE_RUNS_LISTED,
  AGENT_USAGE_TURNS_LISTED,
  type AgentUsageResponse,
  type RunUsageDto,
  type UsageSummaryDto,
  type UsageTokens,
} from "@pier/shared/protocol";

import {
  costParts,
  describeGroup,
  describeInputComposition,
  estimateNote,
  exactCost,
  exactTokenValue,
  formatTokenValue,
  formatUsd,
  groupCostShare,
  groupHeading,
  matchingRunCount,
  runsCountLabel,
  runUsageItems,
  selectedGroupOf,
  tokensInFull,
  turnCount,
  turnsButtonLabel,
} from "./agentUsage.ts";

const completeTokens = (input = 100, output = 10): UsageTokens => ({
  input: { value: input, status: "complete" },
  input_new: { value: input, status: "complete" },
  cache_read: { value: 0, status: "complete" },
  cache_write: { value: 0, status: "complete" },
  output: { value: output, status: "complete" },
});

const summary = (runs: number, usd: number | null = 0.5): UsageSummaryDto => ({
  runs,
  tokens: completeTokens(runs * 100, runs * 10),
  cost: usd === null ? { usd: null, status: "unknown" } : { usd, status: "complete" },
});

describe("token and cost status wording", () => {
  it("tells unknown apart from 0, and marks partial counts", () => {
    expect(formatTokenValue({ value: null, status: "unknown" })).toBe("—");
    expect(formatTokenValue({ value: 0, status: "complete" })).toBe("0");
    expect(formatTokenValue({ value: 0, status: "partial" })).toBe("0 (partial)");
    expect(formatTokenValue({ value: 12_345, status: "complete" })).toBe("12.3K");
    expect(formatTokenValue({ value: 12_345, status: "partial" })).toBe("12.3K (partial)");

    expect(exactTokenValue({ value: null, status: "unknown" })).toBe("Not reported");
    expect(exactTokenValue({ value: 12_345, status: "partial" })).toBe("12,345 (partial: some Runs did not report it)");
  });

  it("writes all five token counts in full without turning unreported ones into 0", () => {
    expect(
      tokensInFull({
        input: { value: 100, status: "complete" },
        input_new: { value: null, status: "unknown" },
        cache_read: { value: 40, status: "complete" },
        cache_write: { value: null, status: "unknown" },
        output: { value: 0, status: "complete" },
      }),
    ).toBe("100 input (new not reported, 40 cache read, cache write not reported), 0 output");
  });

  it("formats USD estimates without rounding positive sub-cent costs to 0, and marks partial estimates", () => {
    expect(costParts({ usd: null, status: "unknown" })).toEqual({ main: "—", note: null });
    expect(costParts({ usd: 0, status: "complete" })).toEqual({ main: "$0.00", note: null });
    expect(costParts({ usd: 0, status: "partial" })).toEqual({ main: "$0.00", note: "partial estimate" });
    expect(costParts({ usd: 0.42, status: "complete" })).toEqual({ main: "$0.42", note: null });
    expect(costParts({ usd: 0.42, status: "partial" })).toEqual({ main: "$0.42", note: "partial estimate" });

    expect(formatUsd(0.00002)).toBe("<$0.0001");
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(12.5)).toBe("$12.50");

    expect(exactCost({ usd: null, status: "unknown" })).toContain("Not priced");
    expect(exactCost({ usd: 0.004215, status: "partial" })).toBe(
      "$0.004215 (partial estimate, lower bound at API list prices)",
    );
  });

  it("states that costs use API list prices and names the cache-write lower-bound rate", () => {
    const note = estimateNote({ basis: "api_list_price", current_price_version: "2026-12-07", cache_write_rate: "5m" });
    expect(note).toContain("API list prices");
    expect(note).toContain("2026-12-07");
    expect(note).toContain("5-minute rate");
    expect(note).toContain("lower bound");
  });

  it("computes input cache composition shares only when all three input components are reported and positive", () => {
    expect(describeInputComposition(completeTokens(0, 0))).toBeNull();
    expect(
      describeInputComposition({
        input: { value: 1_000, status: "complete" },
        input_new: { value: null, status: "unknown" },
        cache_read: { value: 900, status: "complete" },
        cache_write: { value: 100, status: "complete" },
        output: { value: 50, status: "complete" },
      }),
    ).toBeNull();

    const full = describeInputComposition({
      input: { value: 1_000, status: "complete" },
      input_new: { value: 50, status: "complete" },
      cache_read: { value: 850, status: "complete" },
      cache_write: { value: 100, status: "complete" },
      output: { value: 40, status: "complete" },
    });
    expect(full).toMatchObject({
      cacheReadPct: 85,
      cacheWritePct: 10,
      inputNewPct: 5,
      partial: false,
      cacheReadLabel: "85% cache read",
    });

    const partial = describeInputComposition({
      input: { value: 1_000, status: "partial" },
      input_new: { value: 100, status: "partial" },
      cache_read: { value: 900, status: "complete" },
      cache_write: { value: 0, status: "complete" },
      output: { value: 40, status: "complete" },
    });
    expect(partial?.partial).toBe(true);
    expect(partial?.cacheReadLabel).toBe("90% cache read (partial)");
  });

  it("computes relative spend share across priced groups without fabricating bars for unknown or zero costs", () => {
    const groups = [{ summary: summary(4, 2.0) }, { summary: summary(2, 0.5) }, { summary: summary(1, null) }];
    expect(groupCostShare({ usd: 2.0, status: "complete" }, groups)).toBe(1);
    expect(groupCostShare({ usd: 0.5, status: "partial" }, groups)).toBe(0.25);
    expect(groupCostShare({ usd: 0, status: "complete" }, groups)).toBeNull();
    expect(groupCostShare({ usd: null, status: "unknown" }, groups)).toBeNull();
  });
});

describe("usage groups and the 50-Run slice", () => {
  it("shows both hidden group keys as Other, no_task as Without a Task, and visible Tasks and conversations by name", () => {
    expect(describeGroup({ key: "hidden_task", task: null, conversation: null })).toEqual({ kind: "other", label: "Other" });
    expect(describeGroup({ key: "hidden_conversation", task: null, conversation: null })).toEqual({
      kind: "other",
      label: "Other",
    });
    expect(describeGroup({ key: "no_task", task: null, conversation: null })).toEqual({
      kind: "no_task",
      label: "Without a Task",
    });
    expect(
      describeGroup({
        key: "task:1",
        task: { ref: "T-17", title: "Usage breakdown" },
        conversation: { id: "c1", kind: "task", name: null, target: "T-17" },
      }),
    ).toEqual({ kind: "task", ref: "T-17", title: "Usage breakdown", target: "T-17" });
    expect(
      groupHeading({
        key: "conversation:2",
        task: null,
        conversation: { id: "c2", kind: "channel", name: "dev", target: "#dev" },
      }),
    ).toBe("#dev");
  });

  it("counts matching Runs from the chosen group's summary or total, showing Latest 50 of N when capped", () => {
    const stubRuns = Array.from({ length: AGENT_USAGE_RUNS_LISTED }, (_, index) => ({ id: `r-${index}` })) as unknown as readonly RunUsageDto[];
    const response: Pick<AgentUsageResponse, "runs" | "more_runs" | "group" | "total" | "by_task" | "by_conversation"> = {
      total: summary(73),
      by_task: [
        { key: "task:1", task: { ref: "T-17", title: "Usage" }, conversation: null, summary: summary(51) },
        { key: "hidden_task", task: null, conversation: null, summary: summary(22) },
      ],
      by_conversation: [],
      group: null,
      runs: stubRuns,
      more_runs: true,
    };

    expect(matchingRunCount(response)).toBe(73);
    expect(runsCountLabel(response)).toBe("Latest 50 of 73");

    const grouped = { ...response, group: "task:1" };
    expect(selectedGroupOf(grouped)?.key).toBe("task:1");
    expect(matchingRunCount(grouped)).toBe(51);
    expect(runsCountLabel(grouped)).toBe("Latest 50 of 51");

    const allShown = { ...response, group: "hidden_task", runs: stubRuns.slice(0, 22), more_runs: false };
    expect(runsCountLabel(allShown)).toBe("22 Runs");
  });
});

describe("a Run's per-turn and unattributed breakdown", () => {
  it("hides per-turn rows on older Runs whose turns were not numbered", () => {
    const legacy = { turns_recorded: false, turns: [], unattributed: [] };
    expect(turnCount(legacy)).toBe(0);
    expect(turnsButtonLabel(legacy)).toBeNull();
    expect(runUsageItems(legacy)).toEqual([]);
  });

  it("interleaves numbered turns, missed-report gaps, and stop-time deltas in chronological order", () => {
    const run = {
      turns_recorded: true,
      turns: [
        { seq: 1, ended_at: "2026-12-07T08:00:00.000Z", tokens: completeTokens(100, 10), cost: { usd: 0.01, status: "complete" as const } },
        { seq: 4, ended_at: "2026-12-07T08:04:00.000Z", tokens: completeTokens(80, 8), cost: { usd: 0.01, status: "complete" as const } },
      ],
      unattributed: [
        { kind: "gap" as const, after_seq: 1, through_seq: 3, tokens: completeTokens(160, 20), cost: { usd: 0.02, status: "complete" as const } },
        { kind: "after_last_turn" as const, after_seq: 4, through_seq: null, tokens: completeTokens(40, 2), cost: { usd: 0.005, status: "partial" as const } },
      ],
    };

    expect(turnCount(run)).toBe(4);
    expect(turnsButtonLabel(run)).toBe("4 turns");
    expect(runUsageItems(run).map((item) => (item.kind === "turn" ? item.label : `${item.label}: ${item.detail}`))).toEqual([
      "Turn 1",
      "Unattributed: turns 2–3, combined",
      "Turn 4",
      "Unattributed: after turn 4",
    ]);
  });

  it("describes the opening gap on a Run past the 100-turn cap as earlier turns rather than lost reports", () => {
    const latest = AGENT_USAGE_TURNS_LISTED + 20;
    const run = {
      turns_recorded: true,
      turns: [{ seq: latest, ended_at: "2026-12-07T09:00:00.000Z", tokens: completeTokens(50, 5), cost: { usd: 0.01, status: "complete" as const } }],
      unattributed: [
        {
          kind: "gap" as const,
          after_seq: 0,
          through_seq: latest - 1,
          tokens: completeTokens(5_000, 500),
          cost: { usd: 0.5, status: "partial" as const },
        },
      ],
    };

    const [first, second] = runUsageItems(run);
    expect(first).toMatchObject({
      kind: "unattributed",
      label: "Unattributed",
      detail: `earlier turns 1–${latest - 1}`,
    });
    if (first?.kind === "unattributed") {
      expect(first.note).toContain(`latest ${AGENT_USAGE_TURNS_LISTED} turns`);
    }
    expect(second).toMatchObject({ kind: "turn", label: `Turn ${latest}` });
  });
});
