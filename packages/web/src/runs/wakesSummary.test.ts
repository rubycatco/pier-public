import { describe, expect, it } from "vitest";

import type { WakeDto } from "@pier/shared/protocol";

import { repeatingWakes, sortWakesSoonestFirst, summarizeWakes, thenEvery } from "./wakesSummary.ts";

function makeWake(number: number, agentHandle: string, dueAt: string, reason: string): WakeDto {
  return {
    number,
    agent_handle: agentHandle,
    conversation: { id: "c-dev", kind: "channel", name: "dev", target: "#dev" },
    due_at: dueAt,
    reason,
    created_at: "2026-12-07T20:00:00.000Z",
  };
}

const formatIsoSlice = (iso: string): string => iso.slice(11, 16);

describe("summarizeWakes", () => {
  it("returns undefined when no wakes are pending", () => {
    expect(summarizeWakes([], formatIsoSlice)).toBeUndefined();
  });

  it("formats a single pending wake with collapsed single-line reason", () => {
    const summary = summarizeWakes(
      [makeWake(12, "max", "2026-12-07T21:05:00.000Z", "Check CI\n  and Codex review")],
      formatIsoSlice,
    );
    expect(summary).toMatchObject({
      count: 1,
      headline: "@max comes back at 21:05",
      detail: "Check CI and Codex review",
      title: "@max comes back at 21:05 — Check CI and Codex review",
    });
  });

  it("orders multiple wakes soonest-first and names distinct returning agents", () => {
    const later = makeWake(15, "pick", "2026-12-07T21:20:00.000Z", "Check deploy status");
    const sooner = makeWake(14, "max", "2026-12-07T21:05:00.000Z", "Check PR #101 review");
    const third = makeWake(16, "tibo", "2026-12-07T21:35:00.000Z", "Architecture follow-up");
    const fourth = makeWake(17, "scout", "2026-12-07T21:50:00.000Z", "Verify metrics");

    const summary = summarizeWakes([later, fourth, sooner, third], formatIsoSlice);
    expect(summary?.ordered.map((wake) => wake.number)).toEqual([14, 15, 16, 17]);
    expect(summary).toMatchObject({
      count: 4,
      headline: "4 scheduled returns · next @max at 21:05",
      detail: "also @pick, @tibo +1",
      title: "4 scheduled returns: @max at 21:05, @pick at 21:20, @tibo at 21:35, @scout at 21:50",
    });
  });

  it("falls back to the soonest wake's reason when the same agent has multiple wakes", () => {
    const summary = summarizeWakes(
      [
        makeWake(21, "max", "2026-12-07T21:30:00.000Z", "Second check"),
        makeWake(20, "max", "2026-12-07T21:10:00.000Z", "First CI check"),
      ],
      formatIsoSlice,
    );
    expect(summary).toMatchObject({
      count: 2,
      headline: "2 scheduled returns · next @max at 21:10",
      detail: "First CI check",
    });
  });

  it("orders wakes soonest first, breaking equal due_at ties by wake number and putting invalid timestamps last", () => {
    const tieHigh = makeWake(30, "max", "2026-12-07T21:10:00.000Z", "Later number");
    const tieLow = makeWake(25, "max", "2026-12-07T21:10:00.000Z", "Earlier number");
    const badDate = makeWake(1, "max", "not-a-date", "Malformed");

    expect(sortWakesSoonestFirst([badDate, tieHigh, tieLow]).map((wake) => wake.number)).toEqual([25, 30, 1]);
  });
});

describe("wakes that come back by a rule", () => {
  const daily = { ...makeWake(20, "pick", "2026-12-08T00:20:00.000Z", "Post the merge list"), every: "day@00:20" };
  const hourly = { ...makeWake(21, "max", "2026-12-07T21:00:00.000Z", "Look at the build"), every: "1h" };
  const once = makeWake(22, "max", "2026-12-07T20:30:00.000Z", "Check CI");

  it("say after the next time the rule they come back by", () => {
    expect(summarizeWakes([daily], formatIsoSlice)?.headline).toBe("@pick comes back at 00:20, then every day at 00:20 UTC");
    expect(thenEvery(once)).toBe("");
    expect(thenEvery({ every: null })).toBe("");
  });

  it("are listed for Manage by agent, then soonest first, without those that come due once", () => {
    const later = { ...hourly, number: 23, due_at: "2026-12-07T22:00:00.000Z" };
    expect(repeatingWakes([daily, once, later, hourly]).map((wake) => wake.number)).toEqual([21, 23, 20]);
  });
});
