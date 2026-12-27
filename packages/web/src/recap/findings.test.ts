import { describe, expect, it } from "vitest";

import { alsoCounted, looksWrong, standsOut, type Finding } from "./findings.ts";
import { at, jobs, QUIET_HOUR, recap, waits } from "./testing.ts";

/** A finding as it reads: its words, then the line under them. */
const said = (findings: readonly Finding[]) =>
  findings.map(({ text, detail }) => [text, detail].map((parts) => parts.map((part) => (typeof part === "string" ? part : "agent" in part ? part.agent : part.target)).join("")));

const slow = (handle: string, elsewhere: number, here: number) => ({ handle, elsewhere, here, longest_ms: 107 * 60_000, longest_target: "T-7" });
const busy = (hours: number) => Array.from({ length: 24 }, (_, hour) => (hour < hours ? { mean: 3, most: 5, agents: 2, by_channel: [2, 1] } : QUIET_HOUR));

const spent = (share: number, usual: number | null, partial = false) =>
  recap({ tokens: { total: 1_000, cache_read: null, partial, tasks: [], agents: [{ handle: "reef", tokens: share * 1_000, usual_share: usual }] } });

const pair = (there: number, back: number, all: number) =>
  recap({ calls: { between_agents: all, by_people: 0, callers: [], called: [], called_by_people: [], pairs: [{ a: "reef", b: "cove", a_to_b: there, b_to_a: back, places: 95 }] } });

const longest = (ms: number) => recap({ jobs: jobs({ longest: { handle: "reef", target: "T-7", ms, ended_at: at(4, 44) } }) });

const usual = (messages: number, failed: number) => recap({ waits: waits({ hop_limited: { messages, agents: [], example: null }, failed: { jobs: failed, agents: [] } }) });

describe("what looks wrong", () => {
  it("says nothing of a quiet day, nor of one whose waits were not kept", () => {
    expect(looksWrong(recap())).toEqual([]);
    expect(looksWrong(recap({ waits: null }))).toEqual([]);
  });

  it("counts both ways an agent was at work, and names the one with the most messages that waited", () => {
    expect(said(looksWrong(recap({ waits: waits({ over_ten_minutes: [slow("cove", 0, 22), slow("reef", 62, 23)] }) })))).toEqual([[
      "85 messages to reef waited over 10 minutes.",
      "At first, 62 because it was at work elsewhere and 23 because its last turn there was still running. The longest waited 1h 47m in T-7. 22 messages to cove also waited over 10 minutes.",
    ]]);
    expect(looksWrong(recap({ waits: waits({ over_ten_minutes: [slow("reef", 15, 4)] }) }))).toEqual([]);
  });

  it("names no place the reader cannot open", () => {
    const [[, detail]] = said(looksWrong(recap({ waits: waits({ over_ten_minutes: [{ ...slow("reef", 20, 0), longest_target: null }] }) }))) as [[string, string]];
    expect(detail).toBe("At first, 20 because it was at work elsewhere. The longest waited 1h 47m.");
  });

  it("tells of messages the hop limit held back and of runs that failed", () => {
    const many = recap({ waits: waits({
      hop_limited: { messages: 32, agents: [{ handle: "reef", messages: 13 }], example: "T-9" },
      failed: { jobs: 16, agents: [{ handle: "cove", jobs: 16 }] },
    }) });
    const found = looksWrong(many);
    expect(said(found).map(([text]) => text)).toEqual(["32 messages woke nobody, 13 of them to reef.", "16 runs failed, all of them by cove."]);
    expect(alsoCounted(many)).toBeUndefined();
  });

  it("leaves to the lists what happens every day", () => {
    expect(looksWrong(usual(22, 7))).toEqual([]);
    expect(alsoCounted(usual(22, 7))).toBe("22 messages woke nobody, as agents had passed the work along up to the limit. 7 runs failed.");
    expect(alsoCounted(usual(1, 0))).toBe("1 message woke nobody, as agents had passed the work along up to the limit.");
    expect(alsoCounted(usual(0, 0))).toBeUndefined();
    expect(alsoCounted(recap({ waits: null }))).toBeUndefined();
  });
});

describe("what stands out", () => {
  it("compares an agent's tokens with its six days before, not with the others", () => {
    expect(said(standsOut(spent(0.68, 0.44), "UTC"))).toEqual([["reef used 68% of all tokens, against 44% on the six days before.", ""]]);
    // As much as ever, or a large part of a usual day.
    expect(standsOut(spent(0.6, 0.55), "UTC")).toEqual([]);
    expect(standsOut(spent(0.39, 0.1), "UTC")).toEqual([]);
  });

  it("makes no comparison where a record is missing", () => {
    expect(standsOut(spent(0.68, null), "UTC")).toEqual([]);
    expect(standsOut(spent(0.68, 0.44, true), "UTC")).toEqual([]);
    expect(standsOut(recap({ tokens: null, jobs: null, calls: null }), "UTC")).toEqual([]);
  });

  it("adds an agent's share of the running time when every turn is on record", () => {
    const ran = { handle: "reef", turns: 9, running_ms: 74, by_hour: [] };
    const day = (partial: boolean) => ({ ...spent(0.68, 0.44), jobs: jobs({ running_ms: 100, agents: [ran], partial }) });
    expect(said(standsOut(day(false), "UTC"))[0]![1]).toBe("It had 74% of the running time.");
    expect(said(standsOut(day(true), "UTC"))[0]![1]).toBe("");
  });

  it("tells of two agents who called each other, not of one who called the other", () => {
    expect(said(standsOut(pair(279, 247, 763), "UTC"))).toEqual([["reef and cove called each other 526 times, 69% of all calls between agents.", "That was in 95 Tasks and conversations."]]);
    expect(standsOut(pair(80, 2, 200), "UTC")).toEqual([]);
    expect(standsOut(pair(150, 150, 763), "UTC")).toEqual([]);
  });

  it("tells of a turn of three hours or more, in the reader's time zone", () => {
    expect(said(standsOut(longest(4.25 * 3_600_000), "Asia/Tokyo"))).toEqual([
      ["One turn of reef ran for 4h 15m.", "In T-7, it ended at 13:44. The time a turn waits for a command or a test counts too."],
    ]);
    expect(standsOut(longest(2.9 * 3_600_000), "UTC")).toEqual([]);
    const going = recap({ jobs: jobs({ longest: { handle: "reef", target: null, ms: 3 * 3_600_000, ended_at: null } }) });
    expect(said(standsOut(going, "UTC"))[0]).toEqual(["One turn of reef has run for 3h.", "It is still going. The time a turn waits for a command or a test counts too."]);
  });

  it("tells of the longest pause only when it was short and every hour had a job, with every turn on record", () => {
    const quiet = [{ from: at(3), to: at(3, 11) }, { from: at(5, 13), to: at(5, 30) }];
    const day = (hours: number, partial = false, pauses = quiet) => recap({ jobs: jobs({ by_hour: busy(hours), quiet: pauses, partial }) });
    expect(said(standsOut(day(24), "UTC"))).toEqual([["The longest time without a recorded turn was 17m.", "That was from 05:13 to 05:30. Jobs ran in every hour."]]);
    expect(standsOut(day(23), "UTC")).toEqual([]);
    expect(standsOut(day(24, false, [{ from: at(5), to: at(5, 40) }]), "UTC")).toEqual([]);
    expect(standsOut(day(24, true), "UTC")).toEqual([]);
  });
});
