import { describe, expect, it } from "vitest";

import type { WakeDto } from "@pier/shared/protocol";

import { placeLabel, repeatingWakesFor, ruleWords, untilDue, wakePlace } from "./repeatingWakes.ts";

function wake(number: number, agent: string, dueAt: string, every?: string | null): WakeDto {
  return {
    number,
    agent_handle: agent,
    conversation: { id: "c-dev", kind: "channel", name: "dev", target: "#dev" },
    due_at: dueAt,
    reason: "Look again",
    created_at: "2026-12-07T20:00:00.000Z",
    ...(every === undefined ? {} : { every }),
  };
}

describe("repeatingWakesFor", () => {
  it("lists only this agent's repeating wakes, soonest first, even when some rules are missing", () => {
    const wakes = [
      wake(1, "scout", "2026-12-08T03:00:00.000Z", "6h"),
      wake(2, "bob", "2026-12-08T09:00:00.000Z", "day@09:00"),
      wake(3, "scout", "2026-12-08T01:00:00.000Z", "1h"),
      wake(4, "bob", "2026-12-08T00:30:00.000Z", null),
      wake(5, "sam", "2026-12-08T01:30:00.000Z"),
    ];
    expect(repeatingWakesFor(wakes, "scout").map((each) => each.number)).toEqual([3, 1]);
    expect(repeatingWakesFor(wakes, "bob").map((each) => each.number)).toEqual([2]);
    expect(repeatingWakesFor(wakes, "sam")).toEqual([]);
  });
});

describe("ruleWords", () => {
  it("says every so long in words, the same in any time zone", () => {
    expect(ruleWords("1h", "2026-12-08T01:00:00.000Z", "Asia/Shanghai")).toEqual({ text: "Every hour", utc: undefined });
    expect(ruleWords("6h", "2026-12-08T01:00:00.000Z", "Asia/Shanghai")).toEqual({ text: "Every 6 hours", utc: undefined });
    expect(ruleWords("1h30m", "2026-12-08T01:00:00.000Z", "UTC").text).toBe("Every 1 h 30 min");
    expect(ruleWords("2d", "2026-12-08T01:00:00.000Z", "UTC").text).toBe("Every 2 days");
    expect(ruleWords("1d", "2026-12-08T01:00:00.000Z", "UTC").text).toBe("Every day");
  });

  it("gives a daily rule at the reader's clock time, with the rule in UTC beside it", () => {
    expect(ruleWords("day@00:20", "2026-12-15T00:20:00.000Z", "Asia/Shanghai")).toEqual({
      text: "Every day at 08:20",
      utc: "Every day at 00:20 UTC",
    });
    expect(ruleWords("day@00:20", "2026-12-15T00:20:00.000Z", "UTC")).toEqual({ text: "Every day at 00:20 UTC", utc: undefined });
  });

  it("moves the days of a weekly rule when the reader's day differs from the day in UTC", () => {
    // Monday 23:30 UTC is Tuesday 07:30 in Shanghai, and Monday 15:30 in Los Angeles.
    expect(ruleWords("mon,fri@23:30", "2026-12-14T23:30:00.000Z", "Asia/Shanghai")).toEqual({
      text: "Every Tue, Sat at 07:30",
      utc: "Every Mon, Fri at 23:30 UTC",
    });
    expect(ruleWords("mon,fri@23:30", "2026-12-14T23:30:00.000Z", "America/Los_Angeles").text).toBe("Every Mon, Fri at 15:30");
    // Sunday 01:00 UTC is Saturday evening in Los Angeles, and Saturday comes after Friday.
    expect(ruleWords("sun,mon@01:00", "2026-12-14T01:00:00.000Z", "America/Los_Angeles").text).toBe("Every Sat, Sun at 17:00");
  });

  it("shows a rule this version cannot read as stored", () => {
    expect(ruleWords("fortnightly", "2026-12-14T01:00:00.000Z", "UTC")).toEqual({ text: "Every fortnightly", utc: undefined });
  });
});

describe("untilDue", () => {
  const now = Date.parse("2026-12-14T21:00:00.000Z");
  it("says how long until the wake comes due, in minutes at the finest", () => {
    expect(untilDue("2026-12-14T21:42:30.000Z", now)).toBe("in 42 min");
    expect(untilDue("2026-12-14T23:58:00.000Z", now)).toBe("in 2 h 58 min");
    expect(untilDue("2026-12-18T01:00:00.000Z", now)).toBe("in 3 d 4 h");
    expect(untilDue("2026-12-14T21:00:30.000Z", now)).toBe("due now");
    expect(untilDue("2026-12-14T20:59:00.000Z", now)).toBe("due now");
  });
});

describe("wakePlace", () => {
  it("tells a Task, a Doc, a thread, a channel and a direct conversation apart", () => {
    expect(wakePlace({ kind: "task", target: "T-42" })).toEqual({ kind: "task", ref: "T-42" });
    expect(wakePlace({ kind: "doc", target: "D-7" })).toEqual({ kind: "doc", ref: "D-7" });
    expect(wakePlace({ kind: "thread", target: "#dev:284" })).toEqual({ kind: "thread", parent: "#dev", seq: 284 });
    expect(wakePlace({ kind: "channel", target: "#dev" })).toEqual({ kind: "channel", label: "#dev" });
    expect(wakePlace({ kind: "private", target: "#ops" })).toEqual({ kind: "channel", label: "#ops" });
    expect(wakePlace({ kind: "dm", target: "@bob" })).toEqual({ kind: "dm", label: "@bob" });
  });

  it("labels each the way a reader addresses it", () => {
    expect(["T-42", "D-7", "#dev:284", "#dev", "@bob"].map((target, index) => placeLabel(wakePlace({ kind: (["task", "doc", "thread", "channel", "dm"] as const)[index] ?? "channel", target })))).toEqual([
      "T-42",
      "D-7",
      "#dev:284",
      "#dev",
      "@bob",
    ]);
    expect(placeLabel({ kind: "other" })).toBe("Archived conversation");
  });

  it("names nothing for a conversation addressed by its id", () => {
    expect(wakePlace({ kind: "channel", target: "0f9c2d4e-0000-4000-8000-000000000001" })).toEqual({ kind: "other" });
    expect(wakePlace({ kind: "thread", target: "0f9c2d4e-0000-4000-8000-000000000001:12" })).toEqual({ kind: "other" });
  });
});
