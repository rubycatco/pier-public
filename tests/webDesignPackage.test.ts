/**
 * Pier's public design package (packages/design/scripts/pack.ts, T-1974) works in a project outside the repository, with
 * no more than what it says it needs. The project is made of the README's examples, so they work too.
 */
import type { Page } from "playwright";
import { expect } from "vitest";

import { installDesignPackage } from "./web/designPackage.ts";
import { describeWeb, webTest } from "./web/harness.ts";

// oxlint-disable-next-line no-empty-pattern
const it = webTest.extend("installed", { scope: "file" }, async ({}, { onCleanup }) => {
  const installed = await installDesignPackage();
  onCleanup(() => installed[Symbol.asyncDispose]());
  return installed;
});

const style = (page: Page, selector: string, property: string) => page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)}))[${JSON.stringify(property)}]`);
const loaded = (page: Page) => page.evaluate('[...document.fonts].filter((font) => font.status === "loaded").map((font) => font.family)');

/** What the page shows of the README's first example. */
const example = async (page: Page) => ({
  button: [await style(page, "button", "backgroundColor"), await style(page, "button", "color"), await style(page, "button", "cursor")],
  fonts: await loaded(page),
  ground: await style(page, "body", "backgroundColor"),
  portrait: [await style(page, "[data-portrait]", "width"), String(await style(page, "[data-portrait]", "backgroundImage")).slice(0, 24)],
});
const LIGHT = { button: ["rgb(23, 19, 15)", "rgb(255, 253, 246)", "pointer"], fonts: ["Pier Sans"], ground: "rgb(255, 253, 246)", portrait: ["36px", 'url("data:image/svg+xml,'] };

describeWeb("the public design package", () => {
  it("holds what it says and nothing private", async ({ installed }) => {
    expect(installed.files).toEqual([
      "LICENSE", "NOTICE", "README.md", "fonts.css",
      "fonts/OFL-IoskeleyMono.txt", "fonts/OFL-NotoSerifSC.txt", "fonts/OFL-PierSans.txt", "fonts/OFL-YoungSerif.txt",
      "fonts/ioskeley-mono-latin-400-normal.woff2", "fonts/ioskeley-mono-latin-500-normal.woff2", "fonts/noto-serif-sc-latin.woff2", "fonts/pier-sans-latin.woff2", "fonts/young-serif-latin.woff2",
      "index.d.ts", "index.js", "llms.txt", "package.json", "portraits.css", "styles.css", "tailwind.css", "tokens.css",
    ]);
    expect(JSON.parse(await installed.read("package.json"))).toMatchObject({ name: "@rubycatco/pier-design", version: "9.8.7" });
    expect(await installed.read("package.json"), "npm refuses a private package").not.toContain("private");
    const [script, types, guide, tokens] = await Promise.all(["index.js", "index.d.ts", "llms.txt", "tokens.css"].map(installed.read));
    for (const code of [script!, types!]) expect(code).not.toMatch(/@pier\/|Wordmark|PierMark/);
    // The bundler names the file each part came from. Of the rest of Pier it takes the list of portraits.
    expect([...script!.matchAll(/^\/\/ (\.\.\/.*)$/gm)].map((match) => match[1])).toEqual(["../shared/src/protocol/avatar.ts"]);

    const exported = new Set([...types!.matchAll(/^export declare (?:const|function) (\w+)/gm)].map((match) => match[1]!));
    const [look, controls] = guide!.split("\n## One look\n")[1]!.split("\n## Controls\n");
    const named = [...look!.matchAll(/`([A-Z]\w+)(?:\.\w+)?`/g)].map((match) => match[1]!);
    const shown = [...controls!.matchAll(/^#### (\w+)$/gm)].map((match) => match[1]!);
    expect(named.length).toBeGreaterThan(5);
    expect(shown.length).toBeGreaterThan(50);
    expect([...named, ...shown].filter((name) => !exported.has(name)), "llms.txt names what the package does not export").toEqual([]);
    // Variables alone: no reset and no class.
    expect(tokens!.match(/^\S.*\{$/gm)).toEqual([":root {", ":root {", ':root[data-scheme="dark"] {']);
  }, 60_000);

  it("works in each of the three ways", async ({ installed, web }) => {
    await installed.build();
    const page = await web.browser.newPage();
    try {
      await installed.open(page, "styles");
      await expect.poll(() => example(page)).toEqual(LIGHT);
      expect(await style(page, "p", "marginTop"), "a class to place a control with").toBe("20px");
      await page.evaluate('document.documentElement.dataset.scheme = "dark"');
      await expect.poll(() => example(page)).toMatchObject({ button: ["rgb(251, 243, 231)", "rgb(18, 16, 13)", "pointer"], ground: "rgb(26, 23, 19)" });

      await installed.open(page, "tailwind");
      await expect.poll(() => example(page)).toEqual(LIGHT);
      expect(await style(page, "p", "marginTop"), "a class of the project's own").toBe("37px");

      await installed.open(page, "tokens");
      await expect.poll(() => loaded(page)).toEqual(["Pier Sans"]);
      expect([await style(page, ".note", "borderTopColor"), await style(page, ".note", "backgroundColor")]).toEqual(["rgb(23, 19, 15)", "rgb(255, 253, 246)"]);
      expect([await style(page, "body", "margin"), await style(page, "h1", "fontWeight")], "the browser's own margin and heading").toEqual(["8px", "700"]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
