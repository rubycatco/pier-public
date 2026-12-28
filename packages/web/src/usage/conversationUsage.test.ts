import { describe, expect, it } from "vitest";

import type { RunContextPartsDto, UsageSummaryDto } from "@pier/shared/protocol";

import { badgeParts, contextRows, laterLine, startedByLine, startLabel, startsLine, summarizeContext, topParts } from "./conversationUsage.ts";

const value = (count: number | null, status: "complete" | "partial" | "unknown" = "complete") => ({ value: count, status });
const summary = (runs: number, cost: UsageSummaryDto["cost"], input = 900_000, output = 100_000): UsageSummaryDto => ({
  runs,
  cost,
  tokens: { input: value(input), input_new: value(1), cache_read: value(1), cache_write: value(1), output: value(output) },
});
const parts = (values: Partial<RunContextPartsDto>): RunContextPartsDto => ({
  input: {},
  tool_output: [],
  text: 0,
  reasoning: 0,
  sub_agents: 0,
  compactions: 0,
  partial: false,
  ...values,
});

describe("the badge", () => {
  it("shows the cost where priced, else the tokens, and nothing where no Run was", () => {
    expect(badgeParts(summary(6, { usd: 3.2, status: "complete" }))).toEqual({ spent: "$3.20", runs: "6 runs" });
    expect(badgeParts(summary(1, { usd: 0.5, status: "partial" }))).toEqual({ spent: "≥$0.50", runs: "1 run" });
    expect(badgeParts(summary(2, { usd: null, status: "unknown" }))).toEqual({ spent: "1M tokens", runs: "2 runs" });
    expect(badgeParts(summary(0, { usd: 0, status: "complete" }, 0, 0))).toBeNull();
  });
});

describe("how Runs began", () => {
  it("counts both kinds of new session together, and says why some began anew and some are unknown", () => {
    expect(startsLine({ fresh: 2, fresh_cold: 1, resumed: 4, unknown: 0 })).toBe("3 new sessions (1 because the old one was too large to resume) · 4 resumed");
    expect(startsLine({ fresh: 1, fresh_cold: 0, resumed: 0, unknown: 2 })).toBe("1 new session · 0 resumed · 2 unknown");
    // There may be one: Pier leaves a session behind when turns keep failing in it.
    expect(startLabel({ session_start: "fresh" }).title).not.toContain("no earlier session");
    expect(startLabel({ session_start: "resumed" }).title).toContain("may still have begun anew");
    expect(startLabel({ session_start: null }).text).toBe("Unknown start");
  });

  it("names what started a Run, and says so when that is no longer recorded", () => {
    const messages = [1, 2, 3, 4, 5].map((seq) => ({ id: `${seq}`, conv_seq: seq, author_handle: "alice", created_at: "2026-12-14T08:00:00.000Z", kind: "chat" as const }));
    expect(startedByLine({ started_by: { messages: messages.slice(0, 1), from_human: true, retry: null } })).toBe("Started by #1 by alice");
    expect(startedByLine({ started_by: { messages, from_human: true, retry: "failed" } })).toBe(
      "Started by #1 by alice, #2 by alice, #3 by alice and 2 more (a failed turn done again)",
    );
    expect(startedByLine({ started_by: null })).toContain("no longer recorded");
    expect(laterLine({ turns: 3, later_deliveries: { woke: 1, joined: 2 } })).toBe("3 turns · later 1 wake of the idle Run, 2 deliveries into a working turn");
    expect(laterLine({ turns: null, later_deliveries: null })).toBe("turns not numbered");
  });
});

describe("what transcripts record", () => {
  it("adds the Runs' parts up, most first, with each one's share", () => {
    const rows = contextRows([
      parts({ input: { memory: 600, messages: 100 }, tool_output: [{ tool: "Bash", calls: 2, chars: 200 }], text: 100 }),
      parts({ input: { memory: 400 }, tool_output: [{ tool: "Bash", calls: 1, chars: 600 }] }),
    ]);
    expect(rows.map((row) => [row.label, row.chars, row.share])).toEqual([
      ["Memory (MEMORY.md)", 1_000, 0.5],
      ["Tool output: Bash", 800, 0.4],
      ["Messages", 100, 0.05],
      ["Agent's replies", 100, 0.05],
    ]);
    expect(topParts(rows, 2)).toBe("Memory (MEMORY.md) 50% · Tool output: Bash 40%");
  });

  it("says how many Runs it covers and why the rest are missing, without counting them as 0", () => {
    const context = summarizeContext({
      conversation_id: "c",
      runs_total: 25,
      runs: [
        { run_id: "a", parts: parts({ text: 10, partial: true, compactions: 1 }) },
        { run_id: "b", missing: "not_supported" },
        { run_id: "c", missing: "not_supported" },
        { run_id: "d", missing: "runner_offline" },
      ],
    });
    expect(context.coverage).toBe("1 of 25 runs");
    expect(context.missing).toEqual(["2 runs: its computer's daemon is too old", "1 run: its computer is offline", "21 older runs: not read (only the newest 4 are)"]);
    expect([context.partial, context.compactions]).toEqual([true, 1]);
  });
});
