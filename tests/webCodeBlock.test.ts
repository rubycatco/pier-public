/**
 * Blocks of code in messages, in WebKit (T-267): coloured once the grammars
 * arrive, with the author's language and a Copy button that takes the code as
 * written; and when the grammars cannot be fetched, the code is shown
 * uncoloured and the page is not reloaded for it.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

const SOURCE = ["export function twice(n: number): number {", "  return n * 2; // doubled", "}", "", "  indented"].join("\n");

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

  it("stays uncoloured, without reloading the page, when the grammars cannot be fetched", { timeout: 90_000 }, async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    let fetches = 0;
    await page.route("**/assets/highlight-*.js", (route) => {
      fetches += 1;
      return route.abort();
    });
    try {
      await signIn(page);
      const channel = `#/c/${encodeURIComponent(workspace.channelName)}`;
      await page.goto(`${server.url}/${channel}`, { waitUntil: "networkidle" });
      // A reload would forget this; the app reloads at most once per address after a failed chunk, so forget that too.
      await page.evaluate("sessionStorage.clear(); window.stayed = true;");
      // Showing the block again asks for the grammars again, and that fetch fails too.
      await page.evaluate('location.hash = "#/board"');
      await page.waitForURL("**/#/board");
      await page.evaluate(`location.hash = ${JSON.stringify(channel)}`);
      const block = page.locator(".code-block").first();
      await block.waitFor();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(1_500);
      expect(await page.evaluate("window.stayed")).toBe(true);
      expect(fetches).toBeGreaterThan(1);
      expect(await block.locator(".hljs-keyword").count()).toBe(0);
      expect(await block.locator("code").textContent()).toBe(`${SOURCE}\n`);
      expect(await block.locator(".code-block-tools").getAttribute("data-lang")).toBe("ts");
    } finally {
      await context.close();
    }
  });
});
