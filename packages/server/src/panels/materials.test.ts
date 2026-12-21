import { describe, expect, it } from "vitest";

import { PANEL_LIMITS } from "@pier/shared/protocol";

import { extractExternalUrls } from "./materials.ts";

describe("the URLs a review lists as not fetched", () => {
  it("end where the sentence, a Markdown link, brackets or CJK punctuation end them", () => {
    expect(extractExternalUrls(["See https://github.com/a/b. And [docs](https://example.com/docs) or (https://example.com/x)."])).toEqual([
      "https://github.com/a/b",
      "https://example.com/docs",
      "https://example.com/x",
    ]);
    expect(extractExternalUrls(["看 https://example.com/a，以及（https://example.com/b）。"])).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
  });

  it("are each listed once, in order, without loopback hosts, and at most PANEL_LIMITS.maxUnfetchedUrls of them", () => {
    expect(extractExternalUrls(["http://localhost:3000/x https://example.com/a", "http://127.0.0.1/y https://example.com/a"])).toEqual([
      "https://example.com/a",
    ]);
    const many = Array.from({ length: PANEL_LIMITS.maxUnfetchedUrls + 5 }, (_, n) => `https://example.com/${n}`);
    expect(extractExternalUrls([many.join(" ")])).toEqual(many.slice(0, PANEL_LIMITS.maxUnfetchedUrls));
  });

  it("shorten one over 500 characters around a hash of the whole", () => {
    const long = `https://example.com/${"p".repeat(600)}/end`;
    const [shown] = extractExternalUrls([long]);
    expect(shown).toHaveLength(500);
    expect(shown).toMatch(/^https:\/\/example\.com\/p+\.\.\.\[[0-9a-f]{12}\]\.\.\.p+\/end$/);
    expect(extractExternalUrls([`${long}x`])[0]).not.toBe(shown);
  });
});
