import { describe, expect, it } from "vitest";

import type { InboxRequest, TaskDto, TaskTrendsResponse, UsageSummaryDto, WorkspaceUsageResponse } from "@pier/shared/protocol";

import { countText, dayFigures, todayWords, usdText, waitingFigure, waitText } from "./boardMetrics.ts";

const NOW = Date.parse("2026-12-18T18:00:00Z");
const task = (ref: string, fields: Partial<TaskDto>) => ({ ref, status: "waiting", waiting_since: null, waiting_later_until: null, ...fields }) as TaskDto;
const request = (target: string, createdAt: string, laterUntil?: string, seq = 7) =>
  ({ target, message: { created_at: createdAt, conv_seq: seq }, ...(laterUntil && { later_until: laterUntil }) }) as unknown as InboxRequest;

describe("waitingFigure", () => {
  it("names the one that waited longest among the Tasks and requests that wait now", () => {
    const figure = waitingFigure(
      [task("T-1", { waiting_since: "2026-12-18T17:00:00Z" }), task("T-2", { waiting_since: "2026-12-18T15:30:00Z" })],
      [request("#general:4", "2026-12-18T16:00:00Z")],
      NOW,
    );
    expect(figure).toEqual({ oldestMs: 150 * 60_000, oldestTarget: "T-2", oldestHref: "#/t/T-2" });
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
    expect(figure).toEqual({ oldestMs: 30 * 60_000, oldestTarget: "T-3", oldestHref: "#/t/T-3" });
  });

  it("opens the oldest request at the message that asked, as the Board's request rows do", () => {
    const figure = waitingFigure([task("T-1", { waiting_since: "2026-12-18T17:00:00Z" })], [request("#general:3", "2026-12-18T12:00:00Z", undefined, 42)], NOW);
    expect(figure).toMatchObject({ oldestTarget: "#general:3", oldestHref: "#/c/general%3A3?m=42" });
  });

  it("never names a wait whose start is unknown as the oldest", () => {
    expect(waitingFigure([task("T-1", { waiting_since: null })], [], NOW)).toEqual({ oldestMs: null, oldestTarget: null, oldestHref: null });
    expect(waitingFigure([], [], NOW)).toEqual({ oldestMs: null, oldestTarget: null, oldestHref: null });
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

describe("todayWords", () => {
  const nothing = { today: null, before: null };
  const unread = { done: nothing, merged: nothing, asks: nothing, waitMs: nothing, usd: nothing, tokens: nothing, costPartial: false };

  it("shows no dash for what was not read", () => {
    expect(todayWords(unread)).toEqual({ short: [], full: [] });
    const { short, full } = todayWords({ ...unread, done: { today: 1, before: null }, merged: { today: 0, before: 2 }, asks: { today: 0, before: 3 }, tokens: { today: 700, before: null } });
    expect(short.map(({ value, label }) => `${value} ${label}`)).toEqual(["1 done", "0 PRs"]);
    expect(full.map(({ value, label, usually }) => `${value} ${label}, ${usually}`)).toEqual(["1 Task done, undefined", "0 PRs merged, 2", "0 asked of you, 3", "700 tokens, undefined"]);
    expect(JSON.stringify(full)).not.toContain("—");
  });

  it("puts every figure beside what is usual", () => {
    const { short, full } = todayWords({
      done: { today: 31, before: 24 }, merged: { today: 1, before: 14 }, asks: { today: 6, before: 9 }, waitMs: { today: 720_000, before: 2_460_000 },
      usd: { today: 120, before: 100 }, tokens: { today: 90_000_000, before: 80_000_000 }, costPartial: true,
    });
    expect(short.map(({ value, label }) => `${value} ${label}`)).toEqual(["31 done", "1 PR"]);
    expect(full.map(({ value, label, more, usually }) => [value, label, more, usually].filter(Boolean).join(" · "))).toEqual([
      "31 · Tasks done · 24", "1 · PR merged · 14", "6 · asked of you · 9", "12m · average wait · 41m", "$120+ · spent · 90M tokens · $100",
    ]);
  });
});

describe("texts", () => {
  it("writes waits, counts and dollars briefly", () => {
    expect([waitText(null), waitText(0), waitText(400), waitText(45_000), waitText(12 * 60_000), waitText(3 * 3_600_000)]).toEqual(["—", "0s", "<1s", "45s", "12m", "3h"]);
    expect([waitText(185 * 60_000), waitText(26 * 3_600_000), waitText(48 * 3_600_000)]).toEqual(["3h 5m", "1d 2h", "2d"]);
    expect([countText(null), countText(0), countText(2.46), countText(7), countText(12.6)]).toEqual(["—", "0", "2.5", "7", "13"]);
    expect([null, 0, 0.004, 4.25, 10, 999.8, 1292, 1457.29].map(usdText)).toEqual(["—", "$0.00", "$0.004", "$4.25", "$10", "$1,000", "$1,292", "$1,457"]);
  });
});
