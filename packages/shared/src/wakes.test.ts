// Beside `protocol/`, not in it: what is in there imports nothing from outside it, a test runner included.
import { describe, expect, it } from "vitest";

import { describeEvery, describeStoredEvery, everyText, formatDuration, formatNotWoken, nextEvery, parseEvery, parseWakeAt, secondsIn } from "./protocol/wakes.ts";

describe("a length of time as pier wake --in takes it", () => {
  it.each([
    ["90s", 90],
    ["10m", 600],
    ["2h", 7_200],
    ["1h30m", 5_400],
    ["1d", 86_400],
    ["1d2h3m4s", 93_784],
    [" 10M ", 600],
    ["0m", 0],
  ])("%s is %d seconds", (text, seconds) => {
    expect(secondsIn(text)).toBe(seconds);
  });

  it.each(["", "10", "ten minutes", "10 m", "m", "30m1h", "1.5h", "-5m", "10min", "5m5m"])("%j is not one", (text) => {
    expect(secondsIn(text)).toBeUndefined();
  });
});

describe("a time as pier wake --at takes it", () => {
  it.each([
    ["2027-01-12T06:30Z", "2027-01-12T06:30:00.000Z"],
    ["2027-01-12T06:30:15z", "2027-01-12T06:30:15.000Z"],
    ["2027-01-12T14:30+08:00", "2027-01-12T06:30:00.000Z"],
    ["2027-01-12T01:30-0500", "2027-01-12T06:30:00.000Z"],
    ["2027-01-12 06:30Z", "2027-01-12T06:30:00.000Z"],
    ["2027-01-12T06:30:00.123Z", "2027-01-12T06:30:00.123Z"],
    [" 2027-01-12 ", "2027-01-12T00:00:00.000Z"],
    ["2028-02-29", "2028-02-29T00:00:00.000Z"],
    ["2027-01-01T05:00+08:00", "2026-12-31T21:00:00.000Z"],
  ])("%j is %s", (text, iso) => {
    const parsed = parseWakeAt(text);
    expect("at" in parsed ? parsed.at.toISOString() : parsed.error).toBe(iso);
  });

  it("refuses a time without an offset from UTC rather than read it in some zone, and says how to write one", () => {
    expect(parseWakeAt("2027-01-12T06:30")).toEqual({
      error: '"2027-01-12T06:30" says no offset from UTC: add Z for UTC or one such as +08:00, as in 2027-01-12T06:30Z.',
    });
  });

  it.each(["2027-02-29", "2027-02-30", "2027-13-01", "2027-01-12T24:00Z", "2027-01-12T06:60Z", "2027-01-12T06:30+15:00", "2027-01-12T06:30+08:60"])(
    "%j is refused as a time that does not exist",
    (text) => {
      expect(parseWakeAt(text)).toMatchObject({ error: expect.stringMatching(/do(es)? not exist|is not an offset/) });
    },
  );

  it.each(["", "tomorrow", "12/01/2027", "2027-1-12", "2027-01-12T6:30Z", "2027-01-12Z", "1736663400", "2027-01-12T06:30 UTC"])("%j is not a time", (text) => {
    expect(parseWakeAt(text)).toMatchObject({ error: expect.stringContaining("is not a time. Write 2027-01-12T06:30Z") });
  });
});

describe("a length of time as it is said", () => {
  it.each([
    [0, "0 s"],
    [45, "45 s"],
    [600, "10 min"],
    [5_400, "1 h 30 min"],
    [3_600, "1 h"],
    [3_605, "1 h"],
    [86_400, "1 d"],
    [93_784, "1 d 2 h"],
    [599.6, "10 min"],
    [-3, "0 s"],
  ])("%d seconds is %s", (seconds, said) => {
    expect(formatDuration(seconds)).toBe(said);
  });
});

describe("what a receipt says of agents that were not woken", () => {
  it("names them, the hop and the limit, and what starts the count over", () => {
    expect(formatNotWoken({ handles: ["keel"], hop: 4, limit: 4 })).toBe(
      "@keel is not woken by it: this is hop 4 since a person's message, and from hop 4 on agents wake no agents. A person's message starts the count over.",
    );
    expect(formatNotWoken({ handles: ["keel", "mast"], hop: 5, limit: 4 })).toMatch(/^@keel, @mast are not woken by it: this is hop 5 /);
  });
});

const at = (iso: string) => new Date(iso);
const rule = (text: string) => {
  const parsed = parseEvery(text);
  if (!("rule" in parsed)) throw new Error(parsed.error);
  return parsed.rule;
};

describe("a rule a wake comes back by", () => {
  it.each([
    ["6h", "6h", "every 6 h"],
    ["1H30M", "1h30m", "every 1 h 30 min"],
    ["7d", "7d", "every 7 d"],
    ["day@0:20", "day@00:20", "every day at 00:20 UTC"],
    [" fri,MON@08:30 ", "mon,fri@08:30", "every Mon, Fri at 08:30 UTC"],
    ["sun,sun@23:59", "sun@23:59", "every Sun at 23:59 UTC"],
  ])("reads %j as %s, %s", (text, stored, said) => {
    const parsed = parseEvery(text);
    if (!("rule" in parsed)) throw new Error(parsed.error);
    expect(everyText(parsed.rule)).toBe(stored);
    expect(describeEvery(parsed.rule)).toBe(said);
    expect(describeStoredEvery(stored)).toBe(said);
  });

  it.each([
    ["", "is not a rule"],
    ["daily@08:30", '"daily" is not a day'],
    ["mon,funday@08:30", '"funday" is not a day'],
    [",@08:30", '"" is not a day'],
    ["day@24:00", "is not a time of day"],
    ["day@08:60", "is not a time of day"],
    ["59m", "every 1 h at the most often"],
    ["8d", "every 7 d at the least"],
    ["1h30s", "whole minutes"],
    ["0h", "is not a rule"],
    ["every:6h", "is not a rule"],
  ])("refuses %j and says why", (text, why) => {
    const parsed = parseEvery(text);
    expect("error" in parsed && parsed.error).toContain(why);
  });

  it("comes due next at the first time after now that it names, in UTC", () => {
    expect(nextEvery(rule("day@00:20"), at("2026-12-10T00:20:00Z"), at("2026-12-10T00:19:59Z"))).toEqual(at("2026-12-10T00:20:00Z"));
    // Strictly after: the time that is now is the one that just came due.
    expect(nextEvery(rule("day@00:20"), at("2026-12-10T00:20:00Z"), at("2026-12-10T00:20:00Z"))).toEqual(at("2026-12-11T00:20:00Z"));
    // 2026-12-10 is a Thursday.
    expect(nextEvery(rule("mon,fri@08:30"), at("2026-12-10T12:00:00Z"), at("2026-12-10T12:00:00Z"))).toEqual(at("2026-12-11T08:30:00Z"));
    expect(nextEvery(rule("mon,fri@08:30"), at("2026-12-11T08:30:00Z"), at("2026-12-11T08:30:00Z"))).toEqual(at("2026-12-14T08:30:00Z"));
    expect(nextEvery(rule("thu@08:30"), at("2026-12-10T08:30:00Z"), at("2026-12-10T08:30:00Z"))).toEqual(at("2026-12-17T08:30:00Z"));
    // Across the end of a month and a year.
    expect(nextEvery(rule("day@00:00"), at("2026-12-31T00:00:00Z"), at("2026-12-31T00:00:00Z"))).toEqual(at("2027-01-01T00:00:00Z"));
  });

  it("counts an interval on from when it was last due, and skips the times missed meanwhile", () => {
    const set = at("2026-12-10T12:00:00Z");
    expect(nextEvery(rule("6h"), set, set)).toEqual(at("2026-12-10T18:00:00Z"));
    // A pass that finds it a minute late keeps its place.
    expect(nextEvery(rule("6h"), at("2026-12-10T18:00:00Z"), at("2026-12-10T18:01:00Z"))).toEqual(at("2026-12-11T00:00:00Z"));
    // Two days down: the next one is the first still ahead, not each one missed.
    expect(nextEvery(rule("6h"), at("2026-12-10T18:00:00Z"), at("2026-12-12T19:00:00Z"))).toEqual(at("2026-12-13T00:00:00Z"));
  });
});
