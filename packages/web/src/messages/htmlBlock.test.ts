import { describe, expect, it } from "vitest";

import { HTML_FRAME_POLICY, htmlFrameDocument } from "./htmlBlock.ts";
import { frameStyle, type FrameTheme } from "./htmlBlockTheme.ts";

const THEME: FrameTheme = { dark: false, tokens: [["--color-ink-900", "#192f44"]] };

describe("the frame's document", () => {
  it("states its own policy before anything of the writer's, and loads nothing by address", () => {
    const page = htmlFrameDocument({ start: "<html>", head: "<style>p{}</style>", body: "<body><p>writer</p></body>" }, THEME);
    const policy = page.indexOf(`<meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_POLICY}">`);
    expect(policy).toBeGreaterThan(0);
    expect(policy).toBeLessThan(page.indexOf("<p>writer</p>"));
    expect(policy).toBeLessThan(page.indexOf("<style>p{}</style>"));
    // The page's look comes after the policy and before the writer's styles, which come later and so win a tie.
    const look = page.indexOf(`<style>${frameStyle(THEME)}</style>`);
    expect(look).toBeGreaterThan(policy);
    expect(look).toBeLessThan(page.indexOf("<style>p{}</style>"));
    expect(page.indexOf("<style>p{}</style>")).toBeLessThan(page.indexOf("</head><body><p>writer</p></body></html>"));
    const directives = new Map(HTML_FRAME_POLICY.split("; ").map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1)]));
    expect(directives.get("default-src")).toEqual(["'none'"]);
    // Pictures only as data:, styles only as written; no fonts, no scripts, no frames from anywhere.
    expect(directives.get("img-src")).toEqual(["data:"]);
    expect(directives.get("style-src")).toEqual(["'unsafe-inline'"]);
    for (const name of ["font-src", "script-src", "frame-src", "connect-src", "media-src"]) expect(directives.has(name)).toBe(false);
  });
});
