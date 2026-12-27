import { describe, expect, it } from "vitest";

import { busiestHour, columnScale, countedByHour, hourNames, hourOf, hourSpan, leftOut, mostCalls, nothingHappened, ranked, recapDay, shareText } from "./recap.ts";
import { at, jobs, recap, waits } from "./testing.ts";

const NO_CALLS = { between_agents: 0, by_people: 0, pairs: [], callers: [], called: [], called_by_people: [] };

describe("the day shown", () => {
  it("is yesterday unless one is named, and never one still to come", () => {
    expect(recapDay(undefined, "2027-03-01")).toBe("2027-02-28");
    expect(recapDay("2026-12-26", "2027-03-01")).toBe("2026-12-26");
    expect(recapDay("2027-04-01", "2027-03-01")).toBe("2027-03-01");
  });
});

describe("the hours of a day", () => {
  it("puts a time in the hour it falls in, the first minute of one in that one", () => {
    const { hours } = recap();
    expect([at(0), at(5, 59), at(6), at(23, 59)].map((time) => hourOf(hours, time))).toEqual([0, 5, 6, 23]);
  });

  it("names the 25 hours of a day when the clocks go back", () => {
    // New York, 2026-11-01: from 04:00 UTC, with two hours called 01.
    const hours = Array.from({ length: 25 }, (_, hour) => new Date(Date.parse("2026-11-01T04:00:00Z") + hour * 3_600_000).toISOString());
    const { all, few } = hourNames(hours, "America/New_York");
    expect(all.slice(0, 4)).toEqual(["00", "01", "01", "02"]);
    expect(all.at(-1)).toBe("23");
    expect(few.filter((name) => name !== null)).toEqual(["00", "05", "11", "17", "23"]);
    expect(hourSpan(hours, 24, "America/New_York")).toBe("23:00–00:00");
    expect(countedByHour([{ at: "2026-11-01T06:10:00Z", channel: null }], hours, 0)[2]).toEqual([1]);
  });

  it("counts each hour by channel, with the rest last", () => {
    const counts = countedByHour([{ at: at(2), channel: 0 }, { at: at(2, 30), channel: null }, { at: at(2, 40), channel: null }], recap().hours, 1);
    expect(counts[2]).toEqual([1, 2]);
    expect(counts[3]).toEqual([0, 0]);
  });

  it("tells first of the hour with the most jobs, or where those were not kept, with the most done", () => {
    const done = [at(4), at(9), at(9, 5)].map((time) => ({ at: time, assignee: null, task: null, channel: null }));
    expect(busiestHour(recap({ done, jobs: jobs({ peak: { jobs: 34, at: at(18, 25) } }) }))).toBe(18);
    expect(busiestHour(recap({ done, jobs: null }))).toBe(9);
  });
});

describe("the numbers in words", () => {
  it("gives columns a round scale with whole steps", () => {
    expect(columnScale(34).ticks).toEqual([0, 10, 20, 30]);
    expect(columnScale(19).ticks).toEqual([0, 5, 10, 15]);
    expect(columnScale(3).ticks).toEqual([0, 1, 2, 3]);
    expect(columnScale(0)).toEqual({ max: 1, ticks: [0, 1] });
    for (const most of [1, 2, 7, 9, 12, 48, 99, 100, 501]) {
      const { max, ticks } = columnScale(most);
      expect(max).toBeGreaterThanOrEqual(most);
      expect(ticks.length).toBeLessThanOrEqual(6);
      expect(ticks.every(Number.isInteger)).toBe(true);
    }
  });

  it("ranks names and folds the rest, but never a single one", () => {
    expect(ranked(["b", "a", "b", null, "c"], 2)).toEqual({ top: [["b", 2], ["a", 1], ["c", 1]], others: undefined });
    expect(ranked(["b", "b", "a", "c", "d"], 2)).toEqual({ top: [["b", 2], ["a", 1]], others: { names: 2, count: 2 } });
  });

  it("does not call a small share nothing", () => {
    expect([shareText(1, 1_000), shareText(0, 10), shareText(526, 763), shareText(1, 0)]).toEqual(["<1%", "0%", "69%", "0%"]);
  });
});

describe("a day without a whole record", () => {
  it("says which parts it leaves out, and nothing of a whole one", () => {
    expect(leftOut(recap())).toBeUndefined();
    expect(leftOut(recap({ calls: null, waits: null }))).toBe("Not on record for this day: calls and waits (kept for seven days).");
    expect(leftOut(recap({ jobs: null, tokens: null, merged: null, calls: null, waits: null })))
      .toBe("Not on record for this day: jobs and their running time, tokens, merged pull requests, calls and waits (kept for seven days).");
  });

  it("draws every ranking of calls against the most in any of them", () => {
    // One agent calls three others 40 times each: more than any two call each other.
    const pairs = ["cove", "tide", "buoy"].map((b) => ({ a: "reef", b, a_to_b: 40, b_to_a: 2, places: 1 }));
    expect(mostCalls({ ...NO_CALLS, pairs, callers: [{ handle: "reef", calls: 120 }] })).toBe(120);
    expect(mostCalls({ ...NO_CALLS, pairs })).toBe(42);
    expect(mostCalls(NO_CALLS)).toBe(1);
  });

  it("is empty only when no kept part has anything", () => {
    expect(nothingHappened(recap())).toBe(true);
    expect(nothingHappened(recap({ jobs: null, tokens: null, merged: null }))).toBe(true);
    // A run can fail before any turn of it ends.
    expect(nothingHappened(recap({ waits: waits({ failed: { jobs: 1, agents: [] } }) }))).toBe(false);
    expect(nothingHappened(recap({ waits: waits({ hop_limited: { messages: 1, agents: [], example: null } }) }))).toBe(false);
    expect(nothingHappened(recap({ calls: { ...NO_CALLS, by_people: 1 } }))).toBe(false);
    expect(nothingHappened(recap({ merged: [{ at: at(1), pr: null, task: null, channel: null }] }))).toBe(false);
  });
});
