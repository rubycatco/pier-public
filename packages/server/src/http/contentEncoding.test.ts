import { describe, expect, it } from "vitest";

import { negotiateContentEncoding, type PrecompressedEncoding } from "./contentEncoding.ts";

const BOTH: readonly PrecompressedEncoding[] = ["br", "gzip"];

describe("RFC 9110 §12.5.3 Accept-Encoding negotiation", () => {
  it("returns identity when Accept-Encoding is absent, blank, or no variants exist", () => {
    expect(negotiateContentEncoding(undefined, BOTH)).toBe("identity");
    expect(negotiateContentEncoding(null, BOTH)).toBe("identity");
    expect(negotiateContentEncoding("", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("   ", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("br, gzip", [])).toBe("identity");
  });

  it("prefers br over gzip on equal q-values and respects explicit higher q-values", () => {
    expect(negotiateContentEncoding("gzip, deflate, br", BOTH)).toBe("br");
    expect(negotiateContentEncoding("br;q=0.8, gzip;q=0.8", BOTH)).toBe("br");
    expect(negotiateContentEncoding("gzip;q=1.0, br;q=0.5", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("gzip;q=0.5", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("gzip;q=0.001", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("BR;Q=0.9, GZIP;q=0.9", BOTH)).toBe("br");
    expect(negotiateContentEncoding("x-gzip", BOTH)).toBe("gzip");
  });

  it("honors q=0 exclusions, wildcards, and identity preference or fallback", () => {
    expect(negotiateContentEncoding("br;q=0, gzip", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("br;q=0, gzip;q=0", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("*", BOTH)).toBe("br");
    expect(negotiateContentEncoding("*", ["gzip"])).toBe("gzip");
    expect(negotiateContentEncoding("*;q=0.5, br;q=0", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("*;q=0.5, br;q=0, gzip;q=0", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("identity;q=1, gzip;q=0.5, br;q=0.5", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("identity;q=0.5, gzip;q=0.5", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("identity, *;q=0", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("gzip;q=0.5, *;q=0", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("br;q=0.5, *;q=0.8", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("br;q=0.5, *;q=0.8", ["br"])).toBe("identity");
    expect(negotiateContentEncoding("deflate", BOTH)).toBe("identity");
    // Explicit exclusion of identity (directly or via *;q=0) with no acceptable variant returns null (406).
    expect(negotiateContentEncoding("*;q=0", BOTH)).toBeNull();
    expect(negotiateContentEncoding("*;q=0", [])).toBeNull();
    expect(negotiateContentEncoding("identity;q=0, br;q=0, gzip;q=0", BOTH)).toBeNull();
    expect(negotiateContentEncoding("br, identity;q=0", [])).toBeNull();
    expect(negotiateContentEncoding("br;q=0.5, *;q=0", ["gzip"])).toBeNull();
    expect(negotiateContentEncoding("br, identity;q=0", BOTH)).toBe("br");
    expect(negotiateContentEncoding("br;q=0.5, *;q=0", BOTH)).toBe("br");
  });

  it("ignores malformed items and invalid q-values while using valid entries", () => {
    expect(negotiateContentEncoding("br;q=1.5, gzip;q=0.5", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("br;q=-0.1, gzip;q=0.4", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("br;q=0.1234, gzip;q=0.2", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding("br;foo=bar, gzip", BOTH)).toBe("gzip");
    expect(negotiateContentEncoding(", , br;q=abc , ", BOTH)).toBe("identity");
    expect(negotiateContentEncoding("br, br;q=0, gzip;q=0.3", BOTH)).toBe("gzip");
  });

  it("selects only among variants actually available on disk", () => {
    expect(negotiateContentEncoding("br", ["gzip"])).toBe("identity");
    expect(negotiateContentEncoding("br, gzip", ["gzip"])).toBe("gzip");
    expect(negotiateContentEncoding("gzip, br;q=0.5", ["br"])).toBe("br");
  });
});
