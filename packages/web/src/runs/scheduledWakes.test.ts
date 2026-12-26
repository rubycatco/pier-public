import { describe, expect, it } from "vitest";

import type { WakeDto } from "@pier/shared/protocol";

import { formatHourMinute } from "../time.ts";
import { agentsWithWakes, calendarDays, isIntervalUnderADay, movedFrom, nextTime, wakesByDay } from "./scheduledWakes.ts";

function wake(number: number, dueAt: string, every: string | null = null, agent = "scout"): WakeDto {
  return {
    number,
    agent_handle: agent,
    conversation: { id: "c-dev", kind: "channel", name: "dev", target: "#dev" },
    due_at: dueAt,
    reason: "Look again",
    created_at: "2026-12-07T20:00:00.000Z",
    every,
  };
}

/** Each day that has something, as `2026-12-26: 1 00:30, 2 01:00`. */
const lines = (wakes: readonly WakeDto[], from: string | undefined, now: string, zone: string): string[] =>
  calendarDays(wakes, from, Date.parse(now), zone).flatMap(({ key, items }) =>
    items.length === 0
      ? []
      : [`${key}: ${items.map((item) => `${item.wake.number} ${item.due ? "due" : formatHourMinute(item.at, zone)}`).join(", ")}`],
  );

describe("wakesByDay", () => {
  it("puts each wake once, on the reader's day it comes due next, after what is due now", () => {
    const groups = wakesByDay(
      [
        wake(1, "2026-12-26T16:30:00.000Z", "day@16:30"),
        wake(2, "2026-12-25T15:00:00.000Z"),
        wake(3, "2026-12-25T16:30:00.000Z", "day@16:30"),
        wake(4, "2026-12-25T09:59:00.000Z"),
        wake(5, "2027-01-09T01:00:00.000Z"),
        wake(6, "2026-12-25T12:00:00.000Z", "6h"),
      ],
      Date.parse("2026-12-25T10:00:00.000Z"),
      "Asia/Shanghai",
    );
    expect(groups.map(({ title, date, wakes }) => [title, date, wakes.map(({ number }) => number)])).toEqual([
      ["Due now", undefined, [4]],
      ["Today", "Fri, Dec 25", [6, 2]],
      // 16:30 UTC is half past midnight of the next day in Shanghai.
      ["Tomorrow", "Sat, Dec 26", [3]],
      ["Sun, Dec 27", undefined, [1]],
      ["Sat, Jan 9", undefined, [5]],
    ]);
  });
});

describe("calendarDays", () => {
  const now = "2026-12-25T10:00:00.000Z";

  it("shows seven days from today, a daily rule on the reader's days and not again today once it is past", () => {
    const daily = [wake(1, "2026-12-25T16:30:00.000Z", "day@16:30")];
    expect(calendarDays(daily, undefined, Date.parse(now), "Asia/Shanghai").map(({ key }) => key)).toEqual([
      "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31",
    ]);
    expect(lines(daily, undefined, now, "Asia/Shanghai")).toEqual(["2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"].map((day) => `${day}: 1 00:30`));
    expect(lines(daily, undefined, now, "UTC")).toHaveLength(7);
  });

  it("moves a weekly rule to the reader's days of the week", () => {
    // Monday and Friday at 23:30 UTC are Tuesday and Saturday in Shanghai.
    const weekly = [wake(1, "2026-12-25T23:30:00.000Z", "mon,fri@23:30")];
    expect(lines(weekly, undefined, now, "Asia/Shanghai")).toEqual(["2026-12-26: 1 07:30", "2026-12-29: 1 07:30"]);
    expect(lines(weekly, undefined, now, "America/Los_Angeles")).toEqual(["2026-12-25: 1 15:30", "2026-12-28: 1 15:30"]);
  });

  it("leaves out intervals under 24 hours, which stand above the days, and keeps those of a day or more", () => {
    const often = [wake(1, "2026-12-25T12:00:00.000Z", "6h"), wake(2, "2026-12-25T11:00:00.000Z", "2d"), wake(3, "2026-12-26T01:00:00.000Z"), wake(4, "2026-12-26T02:00:00.000Z", "1d"), wake(5, "2026-12-26T03:00:00.000Z", "23h")];
    expect(often.map(isIntervalUnderADay)).toEqual([true, false, false, false, true]);
    expect(lines(often, undefined, now, "UTC").slice(0, 3)).toEqual(["2026-12-25: 2 11:00", "2026-12-26: 3 01:00, 4 02:00", "2026-12-27: 4 02:00, 2 11:00"]);
  });

  it("puts what is due now on today, and goes on from now as the server does, without the times missed", () => {
    const late = [wake(1, "2026-12-24T00:20:00.000Z", "day@00:20"), wake(2, "2026-12-25T09:00:00.000Z"), wake(3, "2026-12-20T13:00:00.000Z", "2d")];
    expect(lines(late, undefined, now, "UTC").slice(0, 3)).toEqual(["2026-12-25: 3 due, 1 due, 2 due", "2026-12-26: 1 00:20, 3 13:00", "2026-12-27: 1 00:20"]);
    // On a later page nothing is due now.
    expect(lines(late, "2027-01-01", now, "UTC")[0]).toBe("2027-01-01: 1 00:20, 3 13:00");
  });

  it("reaches a page months ahead, and never begins before today", () => {
    const wakes = [wake(1, "2026-12-25T11:00:00.000Z", "7d"), wake(2, "2027-03-20T08:00:00.000Z")];
    expect(lines(wakes, "2027-03-15", now, "UTC")).toEqual(["2027-03-19: 1 11:00", "2027-03-20: 2 08:00"]);
    expect(calendarDays(wakes, "2026-12-01", Date.parse(now), "UTC")[0]?.key).toBe("2026-12-25");
  });

  it("keeps a rule at its time in UTC when the reader's clocks change", () => {
    // New York goes from UTC-4 to UTC-5 on 2026-11-01.
    const before = "2026-10-30T12:00:00.000Z";
    expect(lines([wake(1, "2026-10-30T16:30:00.000Z", "day@16:30")], undefined, before, "America/New_York").slice(0, 4)).toEqual([
      "2026-10-30: 1 12:30", "2026-10-31: 1 12:30", "2026-11-01: 1 11:30", "2026-11-02: 1 11:30",
    ]);
    // 04:30 UTC is 00:30 on November 1 and 23:30 that same evening: both are shown, and no day is left out.
    expect(lines([wake(1, "2026-10-31T04:30:00.000Z", "day@04:30")], undefined, before, "America/New_York").slice(0, 3)).toEqual([
      "2026-10-31: 1 00:30", "2026-11-01: 1 00:30, 1 23:30", "2026-11-02: 1 23:30",
    ]);
    // In spring the day of 23 hours is still one day of seven.
    expect(calendarDays([], "2027-03-13", Date.parse(before), "America/New_York").map(({ key }) => key).slice(0, 3)).toEqual(["2027-03-13", "2027-03-14", "2027-03-15"]);
  });

  it("shows only the next time of a rule this version cannot read", () => {
    expect(lines([wake(1, "2026-12-25T12:00:00.000Z", "fortnightly")], undefined, now, "UTC")).toEqual(["2026-12-25: 1 12:00"]);
  });
});

describe("nextTime", () => {
  it("names the day when the next time is not on the reader's today", () => {
    const now = Date.parse("2026-12-25T10:00:00.000Z");
    const next = wake(1, "2026-12-25T18:00:00.000Z", "12h");
    expect(nextTime(next, now, "UTC")).toBe("next 18:00");
    expect(nextTime(next, now, "Asia/Shanghai")).toBe("next Sat, Dec 26, 02:00");
    expect(nextTime(wake(2, "2026-12-25T09:59:00.000Z", "12h"), now, "UTC")).toBe("due now");
  });
});

describe("movedFrom", () => {
  it("steps a page on and back, and leaves today out of the address", () => {
    expect(movedFrom(undefined, "2026-12-25", 7)).toBe("2027-01-01");
    expect(movedFrom("2027-01-01", "2026-12-25", 7)).toBe("2027-01-08");
    expect(movedFrom("2027-01-01", "2026-12-25", -7)).toBeUndefined();
    expect(movedFrom("2026-12-28", "2026-12-25", -7)).toBeUndefined();
  });
});

describe("agentsWithWakes", () => {
  it("counts each agent's wakes, by handle", () => {
    const at = "2026-12-25T12:00:00.000Z";
    expect(agentsWithWakes([wake(1, at), wake(2, at, null, "keel"), wake(3, at, "6h")])).toEqual([{ handle: "keel", count: 1 }, { handle: "scout", count: 2 }]);
  });
});
