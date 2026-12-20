import { describe, expect, it } from "vitest";

import { createServerClock } from "./serverClock.ts";

const T = Date.parse("2026-12-19T12:00:00.000Z");
const header = (ms: number): string => new Date(ms).toUTCString();

describe("createServerClock (T-1186)", () => {
  it("is this page's clock until an answer tells the server's", () => {
    const clock = createServerClock();
    expect(clock.now(T)).toBe(T);
    clock.note(null, T, T + 10);
    clock.note("not a date", T, T + 10);
    expect(clock.now(T)).toBe(T);
  });

  it("narrows to well within a second of the server's clock, which runs 7.3 seconds ahead here", () => {
    const clock = createServerClock();
    const ahead = 7_300;
    // Each answer is stamped with the whole second the server answered in, 40 ms after sending.
    for (const sent of [T, T + 250, T + 600, T + 900, T + 1_450]) {
      const answered = sent + 20 + ahead;
      clock.note(header(answered - (answered % 1_000)), sent, sent + 40);
    }
    // A slow answer, 600 ms on the way, tells less and leaves the estimate where it was.
    clock.note(header(T + 9_000), T + 2_000, T + 2_600);
    expect(Math.abs(clock.now(T + 5_000) - (T + 5_000 + ahead))).toBeLessThan(150);
  });

  it("starts over when a clock jumps, rather than holding bounds that no longer meet", () => {
    const clock = createServerClock();
    clock.note(header(T), T, T + 40);
    // This page's clock went back an hour.
    const back = T - 3_600_000;
    clock.note(header(T + 2_000), back + 2_000, back + 2_040);
    expect(Math.abs(clock.now(back + 3_000) - (T + 3_000))).toBeLessThan(1_000);
    // And forward again: the server answered in the second after T, 0 to 40 ms after this page asked at T.
    clock.note(header(T + 1_000), T, T + 40);
    const ahead = clock.now(T) - T;
    expect(ahead).toBeGreaterThanOrEqual(960);
    expect(ahead).toBeLessThanOrEqual(2_000);
  });
});
