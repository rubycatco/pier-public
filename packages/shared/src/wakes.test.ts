// Beside `protocol/`, not in it: what is in there imports nothing from outside it, a test runner included.
import { describe, expect, it } from "vitest";

import { formatDuration, formatNotWoken, secondsIn } from "./protocol/wakes.ts";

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
