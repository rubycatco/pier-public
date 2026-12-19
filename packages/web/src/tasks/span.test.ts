import { describe, expect, it } from "vitest";

import { formatSpan } from "./span.ts";

const MIN = 60_000;

describe("formatSpan", () => {
  it("says a span in two units at most", () => {
    expect([0, 30_000, 4 * MIN, 60 * MIN, 301 * MIN, 24 * 60 * MIN, (2 * 24 * 60 + 190) * MIN, -5].map(formatSpan)).toEqual([
      "<1m",
      "<1m",
      "4m",
      "1h",
      "5h 1m",
      "1d",
      "2d 3h",
      "<1m",
    ]);
  });
});
