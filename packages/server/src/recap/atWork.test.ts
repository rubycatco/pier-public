import { describe, expect, it } from "vitest";

import { atWork, longestOf, msWithin, type DaySpan, type Turn } from "./atWork.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-26T00:00:00Z");
/** A day of `hours` hours, looked at when `passed` of them had passed. */
const dayOf = (hours: number, passed = hours): DaySpan => ({
  since: START,
  until: START + passed * HOUR,
  end: START + hours * HOUR,
  hours: Array.from({ length: Math.ceil(hours) }, (_, index) => START + index * HOUR),
});
/** A turn from one minute of the day to another. */
const turn = (handle: string, from: number | null, to: number | null, conversationId: string | null = null): Turn => ({
  handle,
  conversationId,
  start: from === null ? null : START + from * MINUTE,
  end: to === null ? null : START + to * MINUTE,
});
const at = (minute: number): string => new Date(START + minute * MINUTE).toISOString();
const inOne = (): number => 0;
const channelOf = ({ conversationId }: Turn): number => (conversationId === "dev" ? 0 : 1);

describe("a day's running time", () => {
  it("counts turns at once, by hour, agent and channel, and each agent's own overlap once in its hours", () => {
    const work = atWork([turn("ada", 0, 30, "dev"), turn("ada", 15, 75, "ops"), turn("bob", 15, 30, "dev")], dayOf(24), 1, channelOf);

    expect(work).toMatchObject({ turns: 3, running_ms: 105 * MINUTE, mean: 105 / (24 * 60), peak: { jobs: 3, at: at(15) }, peak_agents: 2, partial: false });
    expect(work.by_hour).toHaveLength(24);
    expect(work.by_hour[0]).toEqual({ mean: 1.5, most: 3, agents: 2, by_channel: [0.75, 0.75] });
    expect(work.by_hour[1]).toEqual({ mean: 0.25, most: 1, agents: 1, by_channel: [0, 0.25] });
    expect(work.by_hour[2]).toEqual({ mean: 0, most: 0, agents: 0, by_channel: [0, 0] });
    expect(work.agents.map(({ handle, turns, running_ms, by_hour }) => [handle, turns, running_ms / MINUTE, by_hour[0]! / MINUTE, by_hour[1]! / MINUTE])).toEqual([
      ["ada", 2, 90, 60, 15],
      ["bob", 1, 15, 15, 0],
    ]);
    expect(work.quiet).toEqual([{ from: at(75), to: at(24 * 60) }]);
  });

  it("takes one turn's end and the next one's start at the same moment for one at a time, and names no peak on an idle day", () => {
    expect(atWork([turn("ada", 0, 10), turn("ada", 10, 20)], dayOf(24), 0, inOne).peak).toEqual({ jobs: 1, at: at(0) });
    const idle = atWork([], dayOf(24), 0, inOne);
    expect(idle).toMatchObject({ turns: 0, running_ms: 0, mean: 0, peak: null, peak_agents: 0, agents: [], quiet: [{ from: at(0), to: at(24 * 60) }] });
  });

  it("splits a turn over midnight between its two days", () => {
    const over = turn("ada", 24 * 60 - 5, 24 * 60 + 5);
    const next: DaySpan = { ...dayOf(24), since: START + 24 * HOUR, until: START + 48 * HOUR, end: START + 48 * HOUR, hours: dayOf(24).hours.map((each) => each + 24 * HOUR) };
    expect([dayOf(24), next].map((day) => msWithin(over, day) / MINUTE)).toEqual([5, 5]);
    expect([dayOf(24), next].map((day) => atWork([over], day, 0, inOne).running_ms / MINUTE)).toEqual([5, 5]);
    // It is among the longest where it ended, whole.
    expect([dayOf(24), next].map((day) => longestOf([over], day)?.ms)).toEqual([undefined, 10 * MINUTE]);
  });

  it("counts a turn that took no time, and one with no start on record, for no time; then nothing is known to be quiet", () => {
    expect(atWork([turn("ada", 30, 30)], dayOf(24), 0, inOne)).toMatchObject({ turns: 1, running_ms: 0, peak: null, partial: false });
    expect(atWork([turn("ada", null, 30), turn("bob", 60, 90)], dayOf(24), 0, inOne)).toMatchObject({ turns: 2, running_ms: 30 * MINUTE, partial: true, quiet: [] });
  });

  it("measures today so far: the hour under way by its part, those to come not at all, a turn going on up to now", () => {
    const today = dayOf(24, 1.5);
    const work = atWork([turn("ada", 75, null)], today, 0, inOne);
    expect(work).toMatchObject({ running_ms: 15 * MINUTE, mean: 1 / 6, quiet: [{ from: at(0), to: at(75) }] });
    expect(work.by_hour.slice(0, 3)).toEqual([{ mean: 0, most: 0, agents: 0, by_channel: [0] }, { mean: 0.5, most: 1, agents: 1, by_channel: [0.5] }, null]);
    expect(work.agents[0]?.by_hour).toEqual([0, 15 * MINUTE, ...Array.from({ length: 22 }, () => 0)]);
    expect(longestOf([turn("ada", 75, null), turn("bob", 0, 10)], today)).toEqual({ turn: turn("ada", 75, null), ms: 15 * MINUTE });
    // Over, the day has no turn going on: it is another day's.
    expect(longestOf([turn("ada", 75, null)], dayOf(24))).toBeUndefined();
  });

  it("has the hours of a day the clocks change on", () => {
    for (const hours of [23, 25, 24.5]) {
      const day = dayOf(hours);
      const work = atWork([turn("ada", 0, hours * 60)], day, 0, inOne);
      expect(work.by_hour).toHaveLength(day.hours.length);
      expect(work.by_hour.every((hour) => hour?.mean === 1)).toBe(true);
      expect(work.agents[0]?.by_hour).toHaveLength(day.hours.length);
      expect(work.agents[0]?.by_hour.reduce((sum, ms) => sum + ms, 0)).toBe(hours * HOUR);
    }
  });
});
