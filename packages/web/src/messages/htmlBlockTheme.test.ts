import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { FRAME_ROLES, FRAME_TOKENS, frameStyle, frameTheme } from "./htmlBlockTheme.ts";

const INDEX_CSS = readFileSync(new URL("../index.css", import.meta.url), "utf8");
const TOKENS_CSS = readFileSync(new URL("../../../design/src/tokens.css", import.meta.url), "utf8");
const THEME_CSS = readFileSync(new URL("../../../design/src/theme.css", import.meta.url), "utf8");

/** A page root that has every token, each named after itself, as `getPropertyValue` gives them. */
const page = (name: string): string => ` value-of${name}`;

describe("an html block's frame in the page's look (T-1268)", () => {
  it("is given every token Pixel Pier always declares, by the page's names, as the page has them", () => {
    const declared = /@theme static \{([\s\S]*?)\n\}/.exec(TOKENS_CSS)?.[1] ?? "";
    for (const name of FRAME_TOKENS) expect(declared, name).toMatch(new RegExp(`^\\s*${name}:`, "m"));
    const { tokens } = frameTheme(page, false);
    expect(tokens).toEqual(FRAME_TOKENS.map((name) => [name, `value-of${name}`]));
    expect(frameStyle({ dark: false, tokens })).toContain("--color-ink-900: value-of--color-ink-900;");
  });

  it("follows the reader's scheme: its own, and each role's step in it", () => {
    const light = frameStyle(frameTheme(page, false));
    const dark = frameStyle(frameTheme(page, true));
    expect(light).toMatch(/^:root \{ color-scheme: light; /);
    expect(dark).toMatch(/^:root \{ color-scheme: dark; /);
    expect(light).toContain("--pier-text: var(--color-ink-900);");
    expect(dark).toContain("--pier-text: var(--color-ink-100);");
    expect(light).toContain("--pier-bg: white;");
    expect(dark).toContain("--pier-bg: var(--color-ink-950);");
    // Every role stands on a token the frame is given, so nothing in it is a color of its own.
    for (const [name, pair] of Object.entries(FRAME_ROLES)) {
      for (const value of pair) expect(value === "white" || FRAME_TOKENS.includes(/^var\((--[\w-]+)\)$/.exec(value)?.[1] ?? ""), `${name}: ${value}`).toBe(true);
    }
  });

  it("has the ground the frame's outline in the page draws, in light and in dark", () => {
    const outline = /\.html-block-frame \{\s*@apply ([^;]+);/.exec(INDEX_CSS)?.[1]?.split(/\s+/) ?? [];
    expect(outline).toContain("bg-white");
    expect(outline).toContain("dark:bg-ink-950");
    // The frame and its outline both use the page's resolved scheme.
    expect(THEME_CSS).toContain('[data-scheme="dark"]');
    expect(TOKENS_CSS).toMatch(/@custom-variant\s+dark.*data-scheme/);
  });

  it("leaves out what the page does not have, and anything that could end a declaration or the frame's style", () => {
    const values: Readonly<Record<string, string>> = {
      "--color-ink-50": "",
      "--color-ink-100": "red; } body { display: none",
      "--color-ink-200": "</style><script>alert(1)</script>",
      "--color-ink-300": "a\\3c /style",
      "--font-mono": ' "Ioskeley Mono", ui-monospace, monospace ',
    };
    const { tokens } = frameTheme((name) => values[name] ?? "", true);
    expect(tokens).toEqual([["--font-mono", '"Ioskeley Mono", ui-monospace, monospace']]);
    expect(frameStyle({ dark: true, tokens })).not.toMatch(/<|\\/);
  });

  it("leaves a picture the height its HTML gives it, and a field big enough on a phone not to zoom the page", () => {
    const style = frameStyle(frameTheme(page, false));
    expect(style).not.toMatch(/:where\([^)]*\b(?:img|video|svg)\b[^{]*\{[^}]*\bheight\b/);
    expect(style).toContain(":where(input, select, textarea) { font-size: 16px; }");
    expect(style).toContain("@media (min-width: 640px) { :where(input, select, textarea) { font-size: 14px; } }");
  });

  it("gives way to whatever the writer says: every default weighs nothing", () => {
    const rules = frameStyle(frameTheme(page, false)).split("\n").slice(1);
    expect(rules.length).toBeGreaterThan(10);
    for (const line of rules) {
      // A rule for some widths only is the same kind of rule inside its media query.
      const rule = line.replace(/^@media \([^)]*\) \{ (.*) \}$/, "$1");
      const selector = rule.slice(0, rule.indexOf(" {"));
      expect(selector, rule).toMatch(/^:where\(.*\)$/);
      // One `:where(...)` around the whole selector: its first parenthesis closes at the end, so nothing outside adds weight.
      let depth = 0;
      const closes = [...selector].findIndex((character, index) => {
        depth += character === "(" ? 1 : character === ")" ? -1 : 0;
        return index > 0 && depth === 0 && character === ")";
      });
      expect(closes, rule).toBe(selector.length - 1);
    }
  });
});
