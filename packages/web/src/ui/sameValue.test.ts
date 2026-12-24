import { describe, expect, it } from "vitest";

import { sameValue } from "./sameValue.ts";

describe("sameValue", () => {
  it("compares what lists, maps and objects say", () => {
    expect(sameValue({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] })).toBe(true);
    expect(sameValue({ a: [1, 2] }, { a: [1] })).toBe(false);
    expect(sameValue({ a: undefined }, { b: undefined })).toBe(false);
    expect(sameValue(new Map([["a", { n: 1 }]]), new Map([["a", { n: 1 }]]))).toBe(true);
    expect(sameValue(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
    expect(sameValue(new Set(["a", "b"]), new Set(["a", "b"]))).toBe(true);
    expect(sameValue(new Set(["a"]), new Set(["b"]))).toBe(false);
    expect(sameValue(new Map(), {})).toBe(false);
    expect(sameValue([], {})).toBe(false);
    expect(sameValue(null, {})).toBe(false);
  });
});
