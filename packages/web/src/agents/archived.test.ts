import { describe, expect, it } from "vitest";

import { isArchived, splitTaskRefs } from "./archived.ts";

describe("isArchived", () => {
  it("is true only when archived_at is set", () => {
    expect(isArchived({ archived_at: "2026-12-15T10:00:00.000Z" })).toBe(true);
    expect(isArchived({ archived_at: null })).toBe(false);
    expect(isArchived({})).toBe(false);
  });
});

describe("splitTaskRefs", () => {
  it("links each Task the refusal names and keeps the text around them", () => {
    const refusal = "@scout cannot be archived while it has work:\n  it has T-12 (in progress), T-340 (waiting)\n  T-7 waits for its answer";
    expect(splitTaskRefs(refusal)).toEqual([
      { text: "@scout cannot be archived while it has work:\n  it has " },
      { task: "T-12" },
      { text: " (in progress), " },
      { task: "T-340" },
      { text: " (waiting)\n  " },
      { task: "T-7" },
      { text: " waits for its answer" },
    ]);
  });

  it("leaves text without a Task as it is", () => {
    expect(splitTaskRefs("A Run of @scout is starting. Try again in a moment.")).toEqual([
      { text: "A Run of @scout is starting. Try again in a moment." },
    ]);
    expect(splitTaskRefs("")).toEqual([]);
  });

  it("does not take part of a longer word or a zero-numbered ref", () => {
    expect(splitTaskRefs("UT-12 and T-0 and T-5x")).toEqual([{ text: "UT-12 and T-0 and T-5x" }]);
  });
});
