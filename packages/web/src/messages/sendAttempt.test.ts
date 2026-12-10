import { describe, expect, it } from "vitest";

import { nextAttempt, randomKey } from "./sendAttempt.ts";

describe("the key a send carries", () => {
  it("is the failed attempt's when the same text is sent again", () => {
    const failed = { content: "hello", idempotencyKey: "k1" };

    expect(nextAttempt(failed, "hello", () => "k2")).toBe(failed);
  });

  it("is new for a changed text, and for a first attempt", () => {
    expect(nextAttempt({ content: "hello", idempotencyKey: "k1" }, "hello!", () => "k2")).toEqual({
      content: "hello!",
      idempotencyKey: "k2",
    });
    expect(nextAttempt(undefined, "hello", () => "k2")).toEqual({ content: "hello", idempotencyKey: "k2" });
  });

  it("does not repeat", () => {
    const keys = new Set(Array.from({ length: 50 }, randomKey));

    expect([keys.size, [...keys].every((key) => /^[0-9a-f]{32}$/.test(key))]).toEqual([50, true]);
  });
});
