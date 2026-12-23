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
      const previewRows = await block.locator("pre").evaluate((pre) => {
        const view = pre.ownerDocument.defaultView!;
        const style = view.getComputedStyle(pre);
        const height = pre.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
        return height / Number.parseFloat(view.getComputedStyle(pre.querySelector("code")!).lineHeight);
      });
      expect(previewRows).toBeCloseTo(12, 1);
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

  it("folds by wrapped height as the pane changes width, with the same source available for a Doc comment", { timeout: 90_000 }, async ({ web }) => {
    const { api, workspace, browser, signIn, server } = web;
    const source = [
      "https://example.com/" + "long-path".repeat(15),
      "sha256:" + "abcd".repeat(16),
      ...Array.from({ length: 7 }, (_, i) => `- Row ${i}. Please bring everything you need for your first day in the garden.`),
    ].join("\n");
    const content = ["```", source, "```"].join("\n");
    const { message } = await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/%23${workspace.channelName}/messages`, { content });
    const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "Garden", content });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const block = row(page, message.conv_seq).locator(".code-block");
      await block.waitFor();
      expect(await block.getAttribute("data-code-fold")).toBeNull();
      await page.setViewportSize({ width: 375, height: 812 });
      await expect.poll(() => block.getAttribute("data-code-fold")).toBe("folded");
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      const rows = await block.locator("code").evaluate((code) => {
        const range = code.ownerDocument.createRange();
        range.selectNodeContents(code);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
        return new Set(rects.map((rect) => rect.top)).size;
      });
      expect(rows).toBeGreaterThan(20);
      await expect.poll(() => block.locator("[data-code-fold-toggle]").innerText()).toContain(`Show all ${rows} lines`);
      expect(await block.locator("pre").evaluate((pre) => pre.scrollWidth <= pre.clientWidth)).toBe(true);
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(() => block.getAttribute("data-code-fold")).toBeNull();

      await page.goto(`${server.url}/#/d/${doc.ref}`);
      const inDoc = page.locator(".doc-prose .code-block");
      await inDoc.waitFor();
      expect(await inDoc.locator("pre").evaluate((pre) => {
        const style = pre.ownerDocument.defaultView!.getComputedStyle(pre);
        return style.paddingTop === style.paddingBottom && pre.scrollWidth <= pre.clientWidth;
      })).toBe(true);
      const selected = await inDoc.locator("code").evaluate((code) => {
        const range = code.ownerDocument.createRange();
        range.setStart(code.firstChild!, 0);
        range.setEnd(code.firstChild!, code.textContent!.indexOf("\n"));
        const selection = code.ownerDocument.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
      });
      expect(selected).toBe(source.split("\n")[0]);
      await page.getByRole("region", { name: "Selection actions" }).getByRole("button", { name: "Comment", exact: true }).click();
      const popup = page.getByRole("dialog", { name: "Comment on the passage" });
      expect(await popup.locator("[data-doc-attached-quote] p").textContent()).toBe(selected);
    } finally {
      await context.close();
    }
  });
});
