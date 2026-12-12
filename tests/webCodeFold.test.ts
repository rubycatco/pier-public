/**
 * Long blocks of code in messages, in WebKit (T-321): a block of more than 20 lines shows its first 12 until the
 * reader opens it. Opening the last message's block at the end of a channel shows all of it where the reader was
 * reading, without the message being clamped again for the height it adds or the list jumping to its end; closing it
 * folds it back. A Doc's body shows the same block whole.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

const lines = (count: number): string => Array.from({ length: count }, (_, n) => `const row${n + 1} = ${n + 1};`).join("\n");
const fenced = (count: number): string => ["The whole file:", "", "```ts", lines(count), "```"].join("\n");

const row = (page: Page, seq: number): Locator => page.locator(`li[data-conv-seq="${seq}"]`).first();

/** Where `locator` is on the screen, as a number, so that two readings can be compared. */
async function topOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box?.y ?? Number.NaN;
}

/** The block's code is all shown, not cut off at its fold. */
async function codeShownWhole(block: Locator): Promise<boolean> {
  return block.locator("pre").evaluate((pre) => pre.scrollHeight <= pre.clientHeight + 1);
}

async function frames(page: Page): Promise<void> {
  await page.evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await page.waitForTimeout(300);
}

describeWeb("long blocks of code in messages in WebKit (T-321)", () => {
  it("opens the last message's 200-line block in place and folds it back; a Doc shows it whole", { timeout: 90_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const send = async (content: string): Promise<number> =>
      (await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content })).message.conv_seq;

    for (let n = 1; n <= 8; n += 1) await send(`Earlier message ${n}, short.`);
    const short = await send(fenced(20));
    const long = await send(fenced(200));
    const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "A file", content: fenced(21), home: channel });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      const message = row(page, long);
      const block = message.locator(".code-block");
      await block.waitFor();
      const scroller = page.locator("[data-message-scroller]").first();

      // A block of 20 lines shows whole; one of 200 shows its first lines, and the message is not clamped as well.
      expect(await row(page, short).locator("[data-code-fold], [data-code-fold-toggle]").count()).toBe(0);
      expect(await block.getAttribute("data-code-fold")).toBe("folded");
      expect(await codeShownWhole(block)).toBe(false);
      const foldedHeight = await block.locator("pre").evaluate((pre) => pre.clientHeight);
      const lineHeight = await block.locator("pre").evaluate((pre) => Number.parseFloat(pre.ownerDocument.defaultView?.getComputedStyle(pre).lineHeight ?? ""));
      expect(foldedHeight).toBeLessThan(13 * lineHeight + 48);
      expect(await message.locator('[data-message-body-clamp="collapsed"], [data-long-message-toggle]').count()).toBe(0);
      const toggle = message.locator('[data-code-fold-toggle="expand"]');
      expect(await toggle.innerText()).toContain("Show all 200 lines");

      // Opened: all 200 lines, the block where it was, the message not clamped for the height it now has.
      await toggle.scrollIntoViewIfNeeded();
      await frames(page);
      const before = await topOf(block);
      await toggle.click();
      await expect.poll(() => block.getAttribute("data-code-fold")).toBe("expanded");
      await frames(page);
      expect(Math.abs((await topOf(block)) - before)).toBeLessThanOrEqual(2);
      expect(await codeShownWhole(block)).toBe(true);
      // Nor does it grow a second control of its own: the block's Show less is the one way back.
      expect(await message.locator('[data-message-body-clamp], [data-long-message-toggle]').count()).toBe(0);
      expect(await block.locator("pre").innerText()).toContain("const row200 = 200;");
      // The reader scrolls down to the last line and it is there to read.
      await scroller.evaluate((box) => {
        box.scrollTop = box.scrollHeight;
      });
      await frames(page);
      expect(await message.locator('[data-message-body-clamp], [data-long-message-toggle]').count()).toBe(0);
      expect(await codeShownWhole(block)).toBe(true);

      // Closed from the bottom of the block: back to its first lines, its top in view.
      await message.locator('[data-code-fold-toggle="collapse"]').click();
      await expect.poll(() => block.getAttribute("data-code-fold")).toBe("folded");
      await frames(page);
      expect(await block.locator("pre").evaluate((pre) => pre.clientHeight)).toBe(foldedHeight);
      const scrollerTop = (await scroller.boundingBox())?.y ?? 0;
      expect(await topOf(block)).toBeGreaterThanOrEqual(scrollerTop - 1);
      expect(await message.locator('[data-message-body-clamp="collapsed"], [data-long-message-toggle]').count()).toBe(0);

      // A Doc's body is a document to read: the same kind of block shows whole there.
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const inDoc = page.locator(".code-block").first();
      await inDoc.waitFor();
      expect(await inDoc.getAttribute("data-code-fold")).toBeNull();
      expect(await page.locator("[data-code-fold-toggle]").count()).toBe(0);
      expect(await codeShownWhole(inDoc)).toBe(true);
      expect(await inDoc.locator("pre").innerText()).toContain("const row21 = 21;");
    } finally {
      await context.close();
    }
  });
});
