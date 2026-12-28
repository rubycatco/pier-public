/** The two Task views `/` offers on an empty line of a Doc (T-1725), in WebKit. */

import { expect } from "vitest";

import type { DocContentResponse, DocResponse } from "../packages/shared/src/protocol/index.ts";
import { startWriting } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("`/` on an empty line of a Doc (T-1725)", () => {
  it("puts a Task view where `/` is typed on an empty line, never in code, nor with the Enter that ends a Chinese word", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { doc: { ref } } = await api<DocResponse>("POST", "/api/docs", { title: "Today", home: `#${workspace.channelName}`, content: "Today.\n\n```\ncode\n```" });
    const text = async () => (await api<DocContentResponse>("GET", `/api/docs/${ref}`)).content;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      await startWriting(page);
      const editor = page.locator(".cm-content");
      const offered = page.locator(".doc-completion li");
      await editor.waitFor();
      // In code it is a character like any other.
      await expect.poll(() => editor.innerText()).toContain("Today.");
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => editor.innerText()).toContain("```");
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      await page.waitForTimeout(300);
      expect(await editor.innerText()).toContain("```\n/\ncode");
      expect(await offered.count()).toBe(0);
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Backspace");

      await page.keyboard.press("ArrowUp");
      await expect.poll(() => editor.innerText()).toBe("Today.");
      // The end of the paragraph is not the end of the Doc, however often the key is pressed.
      await page.keyboard.press("End");
      await page.keyboard.press("End");
      expect(await editor.innerText()).toBe("Today.");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      // After the blocks to write in.
      await expect.poll(async () => (await offered.allTextContents()).slice(-2)).toEqual(["Waiting on youTasks", `Open in #${workspace.channelName}Tasks`]);
      await page.keyboard.type("api");
      await expect.poll(() => offered.count()).toBe(0);
      for (let at = 0; at < 4; at += 1) await page.keyboard.press("Backspace");
      await page.keyboard.insertText("、");
      await offered.first().waitFor();
      // The Enter that takes a word from a Chinese input method comes while it is put together, and in Safari just after.
      await editor.evaluate(async (element) => {
        const { KeyboardEvent, CompositionEvent } = element.ownerDocument.defaultView!;
        const enter = (init: { keyCode: number; isComposing?: boolean }) => element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...init }));
        element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        const word = [...element.querySelectorAll(".cm-line")].flatMap((line) => [...line.childNodes]).find((node) => node.nodeType === 3 && node.data === "、");
        word.appendData("w");
        await new Promise((resolve) => setTimeout(resolve, 100));
        enter({ keyCode: 229, isComposing: true });
        element.dispatchEvent(new CompositionEvent("compositionend", { data: "w", bubbles: true }));
        enter({ keyCode: 13 });
      });
      await page.waitForTimeout(200);
      expect((await editor.innerText()).trim()).toBe("、w");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Backspace");
      await page.keyboard.insertText("、");
      await page.keyboard.type("tasks");
      await expect.poll(() => offered.count()).toBe(2);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.locator(".doc-prose [data-task-view-block]").waitFor();
      await page.keyboard.type("rest.");
      for (const key of ["Home", "Home"]) await page.keyboard.press(key);
      await page.keyboard.type("Then ");
      await page.keyboard.press("ControlOrMeta+s");
      await expect.poll(text).toBe(`Today.\n\n\`\`\`pier-view\nfilter: home=#${workspace.channelName}\nlayout: list\nshow: assignee\n\`\`\`\n\nThen rest.\n\n\`\`\`\ncode\n\`\`\``);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("opens the list above the line where the Save bar of a phone would cover it", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const content = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}.`).join("\n\n");
    const { doc: { ref } } = await api<DocResponse>("POST", "/api/docs", { title: "Long", home: `#${workspace.channelName}`, content });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      const lines = page.locator(".doc-prose .markdown > p");
      await lines.first().waitFor();
      // Near the bottom, where the Save bar comes up as soon as the line is edited.
      const line = lines.nth(await lines.evaluateAll((all) => all.findLastIndex((one) => (one as unknown as { getBoundingClientRect(): { bottom: number } }).getBoundingClientRect().bottom < 740)));
      await line.tap({ position: { x: 15, y: 10 } });
      await page.locator("[data-block-actions]").getByRole("button", { name: "Edit block" }).tap();
      await page.locator(".cm-content").waitFor();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      const list = page.locator(".doc-completion");
      await list.locator("li").nth(1).waitFor();
      await expect.poll(async () => (await list.boundingBox())!.y >= 0).toBe(true);
      const { y, height } = (await list.boundingBox())!;
      expect(y + height).toBeLessThanOrEqual((await page.locator("[data-save-bar]").boundingBox())!.y + 1);
    } finally {
      await context.close();
    }
  }, 60_000);
});
