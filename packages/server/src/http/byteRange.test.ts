import { describe, expect, it } from "vitest";

import { resolveSingleByteRange } from "./byteRange.ts";

describe("single byte-range resolution (RFC 9110 §14.1.2)", () => {
  it("resolves bounded, open-ended, and suffix byte ranges against representation length", () => {
    expect(resolveSingleByteRange("bytes=4-7", 260)).toEqual({ kind: "satisfiable", start: 4, end: 7 });
    expect(resolveSingleByteRange("BYTES=0-0", 260)).toEqual({ kind: "satisfiable", start: 0, end: 0 });
    expect(resolveSingleByteRange("bytes=250-999", 260)).toEqual({ kind: "satisfiable", start: 250, end: 259 });
    expect(resolveSingleByteRange("bytes=250-", 260)).toEqual({ kind: "satisfiable", start: 250, end: 259 });
    expect(resolveSingleByteRange("bytes=-10", 260)).toEqual({ kind: "satisfiable", start: 250, end: 259 });
    expect(resolveSingleByteRange("bytes=-999", 260)).toEqual({ kind: "satisfiable", start: 0, end: 259 });
    // Values above Number.MAX_SAFE_INTEGER clamp to the representation length instead of becoming 416.
    expect(resolveSingleByteRange("bytes=4-9223372036854775807", 260)).toEqual({ kind: "satisfiable", start: 4, end: 259 });
    expect(resolveSingleByteRange("bytes=-9223372036854775807", 260)).toEqual({ kind: "satisfiable", start: 0, end: 259 });
  });

  it("marks out-of-bounds, inverted, zero-suffix, and empty-file ranges as unsatisfiable", () => {
    expect(resolveSingleByteRange("bytes=260-", 260)).toEqual({ kind: "unsatisfiable" });
    expect(resolveSingleByteRange("bytes=260-265", 260)).toEqual({ kind: "unsatisfiable" });
    expect(resolveSingleByteRange("bytes=9223372036854775807-", 260)).toEqual({ kind: "unsatisfiable" });
    expect(resolveSingleByteRange("bytes=10-5", 260)).toEqual({ kind: "unsatisfiable" });
    expect(resolveSingleByteRange("bytes=-0", 260)).toEqual({ kind: "unsatisfiable" });
    expect(resolveSingleByteRange("bytes=0-0", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("ignores absent, malformed, non-byte, and multi-range headers", () => {
    expect(resolveSingleByteRange(undefined, 260)).toEqual({ kind: "ignored" });
    expect(resolveSingleByteRange("", 260)).toEqual({ kind: "ignored" });
    expect(resolveSingleByteRange("bytes=0-3, 6-9", 260)).toEqual({ kind: "ignored" });
    expect(resolveSingleByteRange("items=0-5", 260)).toEqual({ kind: "ignored" });
    expect(resolveSingleByteRange("bytes=-", 260)).toEqual({ kind: "ignored" });
    expect(resolveSingleByteRange("bytes=abc", 260)).toEqual({ kind: "ignored" });
  });
});
