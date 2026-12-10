import { describe, expect, it } from "vitest";

import { formatViewSourceBanner, injectViewSourceBanner, sanitizeBuildCommit } from "./viewSourceBanner.ts";

describe("View-Source ASCII lighthouse banner", () => {
  it("sanitizes commit SHAs and labels so HTML comments can never break", () => {
    expect(sanitizeBuildCommit("60374289e8abcdef0123456789abcdef01234567")).toBe("6037428");
    expect(sanitizeBuildCommit("  ABCDEF12  ")).toBe("abcdef1");
    expect(sanitizeBuildCommit("v0.4.2--><script>")).toBe("v0.4.2-script");
    expect(sanitizeBuildCommit("   ")).toBeUndefined();
    expect(sanitizeBuildCommit("----")).toBeUndefined();
  });

  it("formats a compact HTML comment with no double hyphens inside the comment body", () => {
    const withCommit = formatViewSourceBanner("60374289e8");
    expect(withCommit.startsWith("<!--\n")).toBe(true);
    expect(withCommit.endsWith("\n-->")).toBe(true);
    const body = withCommit.slice(4, -3);
    expect(body).not.toContain("--");
    expect(body).toContain("Pier - harbour workspace");
    expect(body).toContain("commit: 6037428");

    const fallback = formatViewSourceBanner(undefined);
    expect(fallback).toContain("build: source");
    expect(fallback.slice(4, -3)).not.toContain("--");
  });

  it("injects the banner directly after <!doctype html> without duplicating it", () => {
    const input = '<!doctype html>\n<html lang="en">\n  <head><title>Pier</title></head>\n</html>';
    const injected = injectViewSourceBanner(input, "60374289e8");
    expect(injected.startsWith("<!doctype html>\n<!--\n")).toBe(true);
    expect(injected).toContain("commit: 6037428");
    expect(injected).toContain('\n-->\n<html lang="en">');

    // Idempotent when called a second time.
    expect(injectViewSourceBanner(injected, "60374289e8")).toBe(injected);
  });
});
