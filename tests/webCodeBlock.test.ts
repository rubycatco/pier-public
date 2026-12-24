/**
 * Blocks of code in messages, in WebKit (T-267): coloured once the grammars
 * arrive, with the author's language and a Copy button that takes the code as
 * written; and when the grammars cannot be fetched, the code is shown
 * uncoloured and the page is not reloaded for it. On a phone, Copy sits in the
 * corner instead of a strip of its own, and no code stays hidden under it (T-405).
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

const SOURCE = ["export function twice(n: number): number {", "  return n * 2; // doubled", "}", "", "  indented"].join("\n");

/** A long command, then enough lines that the block folds in a message. */
const COMMAND_BLOCK = [
  'rsync --archive --compress --delete ./build/ deploy@example.com:/srv/www/pier/releases/current && echo built-end',
  ...Array.from({ length: 24 }, (_, index) => `echo step-${index + 1}`),
].join("\n");

async function installClipboardSpy(page: Page): Promise<void> {
  await page.addInitScript(`(() => {
    const copied = [];
    window.__copied = copied;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
  })()`);
}

describeWeb("blocks of code in WebKit (T-267)", () => {
  it.beforeAll(async ({ web: { api, workspace } }) => {
    await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
      content: ["Here it is:", "", "```ts", SOURCE, "```"].join("\n"),
    });
    await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
      content: ["And the script:", "", "```sh", COMMAND_BLOCK, "```"].join("\n"),
    });
  });

  it("is coloured, labelled, and copied as written", { timeout: 90_000 }, async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    await installClipboardSpy(page);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      const block = page.locator(".code-block").first();
      await block.locator(".hljs-keyword").first().waitFor();
      expect(await block.locator(".code-block-tools").getAttribute("data-lang")).toBe("ts");
      await block.hover();
      await block.getByRole("button", { name: "Copy code" }).click();
      await block.getByRole("button", { name: "Copied code" }).waitFor();
      expect(await page.evaluate("Array.from(window.__copied)")).toEqual([SOURCE]);
    } finally {
      await context.close();
    }
  });

  it("on a phone, wraps the command clear of Copy and keeps the folded source selectable", { timeout: 90_000 }, async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    await installClipboardSpy(page);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      const block = page.locator(".code-block").last();
      await block.locator(".hljs-built_in, .hljs-string, .hljs-keyword").first().waitFor();
      expect(await block.getAttribute("data-code-fold")).toBe("folded");
      // Run in the page as a string: the tests have no DOM types. Where the first line of the last block starts and
      // ends, and where Copy starts.
      const measure = `(() => {
        const block = Array.from(document.querySelectorAll(".code-block")).at(-1);
        const pre = block.querySelector("pre");
        const code = pre.querySelector("code");
        const range = document.createRange();
        range.selectNodeContents(code);
        const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
        const top = Math.min(...rects.map((rect) => rect.top));
        const first = rects.filter((rect) => rect.top < top + 4);
        const tools = block.querySelector(".code-block-tools");
        const box = pre.getBoundingClientRect();
        return {
          lineTop: top - box.top,
          lineLeft: Math.min(...first.map((rect) => rect.left)) - box.left,
          lineRight: Math.max(...first.map((rect) => rect.right)),
          toolsLeft: tools.getBoundingClientRect().left,
          overflows: pre.scrollWidth > pre.clientWidth,
          language: getComputedStyle(tools, "::before").content,
          selectable: getComputedStyle(code).webkitUserSelect !== "none" && getComputedStyle(code).userSelect !== "none",
        };
      })()`;
      type Measure = { lineTop: number; lineLeft: number; lineRight: number; toolsLeft: number; overflows: boolean; language: string; selectable: boolean };
      const before = (await page.evaluate(measure)) as Measure;
      // The command starts beside Copy, without a horizontal scroller or language strip.
      expect(before.overflows).toBe(false);
      expect(before.lineRight).toBeLessThanOrEqual(before.toolsLeft);
      expect(before.lineLeft).toBeGreaterThan(0);
      expect(before.lineTop).toBeLessThan(16);
      expect(before.language).toBe("none");
      expect(before.selectable).toBe(true);
      expect(await block.locator("code").evaluate((code) => {
        const selection = code.ownerDocument.getSelection()!;
        selection.selectAllChildren(code);
        return selection.toString();
      })).toBe(COMMAND_BLOCK);
      // Copy, while folded, takes the whole block; showing the tick, the button does not grow over the last character.
      await block.getByRole("button", { name: "Copy code" }).tap();
      await block.getByRole("button", { name: "Copied code" }).waitFor();
      expect(await page.evaluate("Array.from(window.__copied)")).toEqual([COMMAND_BLOCK]);
      const copied = (await page.evaluate(measure)) as Measure;
      expect(copied.toolsLeft).toBe(before.toolsLeft);
      expect(copied.lineRight).toBeLessThanOrEqual(copied.toolsLeft);
    } finally {
      await context.close();
    }
  });

  it("wraps a diff across the full row and keeps a wide drawing scrollable until print", { timeout: 90_000 }, async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const drawing = ["┌" + "─".repeat(90) + "┐", "│" + " ".repeat(90) + "│", "└" + "─".repeat(90) + "┘"].join("\n");
    const diff = ["@@ -1 +1 @@", "-Old route", "+https://example.org/" + "abc".repeat(40)].join("\n");
    const content = ["```", drawing, "```", "", "```diff", diff, "```"].join("\n");
    const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "Directions", content });
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      const blocks = page.locator(".doc-prose .code-block");
      const art = blocks.first().locator("code");
      const changes = blocks.last().locator("code");
      await changes.locator(".hljs-addition").waitFor();
      expect(await changes.evaluate((code) => {
        const addition = code.querySelector(".hljs-addition")!.getBoundingClientRect();
        const deletion = code.querySelector(".hljs-deletion")!.getBoundingClientRect();
        return addition.height > deletion.height && addition.width === code.clientWidth && deletion.width === code.clientWidth;
      })).toBe(true);
      expect(await art.evaluate((code) => {
        const pre = code.parentElement!;
        const copy = pre.parentElement!.querySelector("button")!;
        return code.scrollWidth > code.clientWidth && pre.scrollWidth <= pre.clientWidth &&
          code.getBoundingClientRect().right <= copy.getBoundingClientRect().left;
      })).toBe(true);
      await page.emulateMedia({ media: "print" });
      expect(await art.evaluate((code) => code.scrollWidth <= code.clientWidth)).toBe(true);
      expect(await blocks.first().getByRole("button", { name: "Copy code" }).isVisible()).toBe(false);
      expect(await art.textContent()).toBe(drawing);
    } finally {
      await context.close();
    }
  });

  it("stays uncoloured, without reloading the page, when the grammars cannot be fetched", { timeout: 90_000 }, async ({ web: { browser, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    // A fetch counts once the page has its failure: until then, a block shown again joins it instead of starting another.
    let failed = 0;
    page.on("requestfailed", (request) => {
      if (/\/assets\/highlight-[^/]*\.js$/.test(request.url())) failed += 1;
    });
    await page.route("**/assets/highlight-*.js", (route) => route.abort());
    try {
      await signIn(page);
      const channel = `#/c/${encodeURIComponent(workspace.channelName)}`;
      const block = page.locator(".code-block").first();
      // Each step waits for what it needs. A quiet network does not say that a busy page has drawn the block (T-1788).
      await page.evaluate(`location.hash = ${JSON.stringify(channel)}`);
      await block.waitFor();
      await expect.poll(() => failed).toBeGreaterThan(0);
      // A reload would forget this; the app reloads at most once per address after a failed chunk, so forget that too.
      await page.evaluate("sessionStorage.clear(); window.stayed = true;");
      // Showing the block again asks for the grammars again, and that fetch fails too.
      // Wait for the Board itself: while a page's code is on its way, the app does not reload for any failed chunk.
      await page.evaluate('location.hash = "#/board"');
      await page.locator("[data-board-desk]").waitFor();
      const before = failed;
      await page.evaluate(`location.hash = ${JSON.stringify(channel)}`);
      await block.waitFor();
      await expect.poll(() => failed).toBeGreaterThan(before);
      // Nothing marks a reload that does not come, so give it the time to.
      await page.waitForTimeout(1_500);
      expect(await page.evaluate("window.stayed")).toBe(true);
      expect(await block.locator(".hljs-keyword").count()).toBe(0);
      expect(await block.locator("code").textContent()).toBe(SOURCE);
      expect(await block.locator(".code-block-tools").getAttribute("data-lang")).toBe("ts");
    } finally {
      await context.close();
    }
  });
});
