import { describe, expect, it } from "vitest";

import type { InboxRequest, TaskDto, TaskTrendsResponse, UsageSummaryDto, WorkspaceUsageResponse } from "@pier/shared/protocol";

import { countText, dayFigures, usdText, waitingFigure, waitText } from "./boardMetrics.ts";

const NOW = Date.parse("2026-12-18T18:00:00Z");
const task = (ref: string, fields: Partial<TaskDto>) => ({ ref, status: "waiting", waiting_since: null, waiting_later_until: null, ...fields }) as TaskDto;
const request = (target: string, createdAt: string, laterUntil?: string, seq = 7) =>
  ({ target, message: { created_at: createdAt, conv_seq: seq }, counted_unread: false, ...(laterUntil && { later_until: laterUntil }) }) as unknown as InboxRequest;

describe("waitingFigure", () => {
  it("counts Tasks and requests that wait now, and names the one that waited longest", () => {
    const figure = waitingFigure(
      [task("T-1", { waiting_since: "2026-12-18T17:00:00Z" }), task("T-2", { waiting_since: "2026-12-18T15:30:00Z" })],
      [request("#general:4", "2026-12-18T16:00:00Z")],
      NOW,
    );
    expect(figure).toEqual({ count: 3, oldestMs: 150 * 60_000, oldestTarget: "T-2", oldestHref: "#/t/T-2" });
  });

  it("leaves out what the viewer put off for later, and what no longer waits", () => {
    const figure = waitingFigure(
      [
        task("T-1", { waiting_since: "2026-12-18T10:00:00Z", waiting_later_until: "2026-12-19T09:00:00Z" }),
        task("T-2", { status: "in_progress", waiting_since: null }),
        task("T-3", { waiting_since: "2026-12-18T17:30:00Z" }),
      ],
      [request("#general:4", "2026-12-18T09:00:00Z", "2026-12-19T09:00:00Z")],
      NOW,
    );
    expect(figure).toEqual({ count: 1, oldestMs: 30 * 60_000, oldestTarget: "T-3", oldestHref: "#/t/T-3" });
  });

  it("opens the oldest request at the message that asked, as the Board's request rows do", () => {
    const figure = waitingFigure([task("T-1", { waiting_since: "2026-12-18T17:00:00Z" })], [request("#general:3", "2026-12-18T12:00:00Z", undefined, 42)], NOW);
    expect(figure).toMatchObject({ oldestTarget: "#general:3", oldestHref: "#/c/general%3A3?m=42" });
  });

  it("still counts a wait whose start is unknown, without making it the oldest", () => {
    expect(waitingFigure([task("T-1", { waiting_since: null })], [], NOW)).toEqual({ count: 1, oldestMs: null, oldestTarget: null, oldestHref: null });
    expect(waitingFigure([], [], NOW)).toEqual({ count: 0, oldestMs: null, oldestTarget: null, oldestHref: null });
  });
});

const summary = (usd: number | null, tokens: number | null, status: "complete" | "partial" = "complete"): UsageSummaryDto => {
  const value = { value: tokens, status: tokens === null ? "unknown" : "complete" } as const;
  return {
    runs: 1,
    tokens: { input: value, input_new: value, cache_read: { value: 0, status: "complete" }, cache_write: { value: 0, status: "complete" }, output: tokens === null ? value : { value: 0, status: "complete" } },
    cost: { usd, status: usd === null ? "unknown" : status },
  };
};

const DATES = ["2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];

function trends(rows: readonly [done: number, merged: number, asks: number, waitedMs: number][]): TaskTrendsResponse {
  return { days: rows.map(([done, merged, asks, waited_ms], index) => ({ date: DATES[index]!, done, merged, asks, waited_ms })) };
}

const usage = (days: readonly UsageSummaryDto[]) => ({ days: days.map((total, index) => ({ date: DATES[index]!, total })) }) as unknown as WorkspaceUsageResponse;

describe("dayFigures", () => {
  it("sets today beside the daily average of the six days before", () => {
    const figures = dayFigures(
      "2026-12-18",
      trends([[10, 8, 20, 20 * 600_000], [12, 9, 30, 30 * 300_000], [8, 6, 10, 0], [10, 7, 20, 0], [14, 10, 10, 0], [6, 2, 10, 0], [4, 2, 5, 5 * 60_000]]),
      usage([summary(30, 1_000), summary(20, 2_000), summary(10, 3_000), summary(40, 4_000), summary(30, 5_000), summary(20, 6_000), summary(12.5, 700, "partial")]),
    );
    expect(figures.done).toEqual({ today: 4, before: 10 });
    expect(figures.merged).toEqual({ today: 2, before: 7 });
    expect(figures.asks).toEqual({ today: 5, before: 100 / 6 });
    // Waits are averaged over the requests, not over the days: 20 × 10 min and 30 × 5 min over 100 requests.
    expect(figures.waitMs).toEqual({ today: 60_000, before: 210_000 });
    expect(figures.usd).toEqual({ today: 12.5, before: 25 });
    expect(figures.tokens).toEqual({ today: 700, before: 3_500 });
    expect(figures.costPartial).toBe(true);
  });

  it("says nothing rather than zero for what was not read or not priced", () => {
    const figures = dayFigures("2026-12-18", undefined, usage([summary(null, null), summary(null, null), summary(null, null), summary(null, null), summary(null, null), summary(null, null), summary(null, null)]));
    expect(figures.done).toEqual({ today: null, before: null });
    expect(figures.waitMs).toEqual({ today: null, before: null });
    expect(figures.usd).toEqual({ today: null, before: null });
    expect(figures.tokens).toEqual({ today: null, before: null });
  });

  it("gives no average wait for days nobody asked anything", () => {
    const figures = dayFigures("2026-12-18", trends(DATES.map(() => [1, 0, 0, 0])), undefined);
    expect(figures.waitMs).toEqual({ today: null, before: null });
    expect(figures.asks).toEqual({ today: 0, before: 0 });
    expect(figures.done).toEqual({ today: 1, before: 1 });
  });
});

describe("texts", () => {
  it("writes waits, counts and dollars briefly", () => {
    expect([waitText(null), waitText(0), waitText(400), waitText(45_000), waitText(12 * 60_000), waitText(3 * 3_600_000)]).toEqual(["—", "0s", "<1s", "45s", "12m", "3h"]);
    expect([waitText(185 * 60_000), waitText(26 * 3_600_000), waitText(48 * 3_600_000)]).toEqual(["3h 5m", "1d 2h", "2d"]);
    expect([countText(null), countText(0), countText(2.46), countText(7), countText(12.6)]).toEqual(["—", "0", "2.5", "7", "13"]);
    expect([usdText(null), usdText(41.2), usdText(31.48, true), usdText(4.25, true)]).toEqual(["—", "$41.20", "$31", "$4.25"]);
  });
});
