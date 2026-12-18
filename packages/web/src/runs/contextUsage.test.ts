import { describe, expect, it } from "vitest";

import { describeContext } from "./contextUsage.ts";

const AT = "2026-12-18T15:42:10.000Z";
const clock = (iso: string) => iso.slice(11, 16);

describe("describeContext", () => {
  it("gives the share of the window, and in which turn and when the runtime said it", () => {
    expect(describeContext({ tokens: 84_846, window: 1_048_576, at: AT, this_turn: true }, clock)).toEqual({
      text: "8% · 84.8K of 1.05M",
      ratio: 84_846 / 1_048_576,
      level: "normal",
      when: "This turn · 15:42",
      title: "84,846 of 1,048,576 tokens",
    });
    expect(describeContext({ tokens: 84_846, window: 1_048_576, at: AT, this_turn: false }, clock).when).toBe("Earlier turn · 15:42");
  });

  it("turns amber from 80% and red once full, as a runtime's quota does", () => {
    expect(describeContext({ tokens: 170_000, window: 200_000, at: AT, this_turn: true }, clock)).toMatchObject({ text: "85% · 170K of 200K", level: "high" });
    expect(describeContext({ tokens: 200_000, window: 200_000, at: AT, this_turn: true }, clock)).toMatchObject({ text: "100% · 200K of 200K", level: "full" });
  });

  it("says it is unknown after a compaction, and not reported when the machine gave nothing", () => {
    expect(describeContext({ tokens: null, window: 200_000, at: AT, this_turn: true }, clock)).toMatchObject({
      text: "unknown until its next model call",
      ratio: null,
      when: "This turn · 15:42",
    });
    expect(describeContext(undefined, clock)).toMatchObject({ text: "not reported", ratio: null, when: null });
  });
});
