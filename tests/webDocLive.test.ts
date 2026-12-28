import { expect } from "vitest";

import type { DocCommentResponse, DocContentResponse } from "../packages/shared/src/protocol/index.ts";
import { PHONE, source as written, writing } from "./web/docSaving.ts";
import { asGuide, leaveSaved } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const body = "# Notes\n\n## Intro\n\n第一段的文字。\n\n第二段的文字。\n\n- First\n- Second\n\n| Item | Who |\n| --- | --- |\n| A | @ada |\n| B | @ada |\n";

describeWeb("Editing passages and quoting Doc blocks", () => {
  it("keeps one undo stack and saves only the changed paragraph", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content: body }, workspace.agent.token);
    const context = await browser.newContext({ viewport: { width: 1320, height: 860 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      const paragraphs = page.locator(".doc-prose > .markdown > p");
      const source = page.locator(".cm-content");
      const click = { position: { x: 24, y: 12 } };
      await paragraphs.first().click(click);
      await source.waitFor();
      expect(await source.innerText()).toBe("第一段的文字。");
      expect(await page.locator(".doc-prose table").isVisible()).toBe(true);
      await page.keyboard.insertText("甲");
      await page.locator("[data-save-state=saving]").waitFor();
      await paragraphs.nth(1).click(click);
      await expect.poll(() => source.innerText()).toBe("第二段的文字。");
      await page.keyboard.insertText("乙");
      await expect.poll(() => source.innerText()).toContain("乙");
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => source.innerText()).toBe("第二段的文字。");
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => source.innerText()).toBe("第一段的文字。");
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => source.innerText()).toBe("第二段的文字。");
      await page.keyboard.press("ArrowUp");
      await expect.poll(() => source.innerText()).toBe("第一段的文字。");
      await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      await expect.poll(() => source.innerText()).toBe("一段的文字。");
      expect(await paragraphs.first().innerText()).toBe("第");
      await page.keyboard.press("Backspace");
      await expect.poll(() => source.innerText()).toBe("第一段的文字。");
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => source.innerText()).toBe("一段的文字。");
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => source.innerText()).toBe("第一段的文字。");
      await page.keyboard.insertText("甲");
      await leaveSaved(page);
      const after = await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`);
      expect(after.content.replace("甲", "")).toBe(body);
      expect(after.blocks.filter((b) => b.version === 2)).toEqual([
        expect.objectContaining({ start: body.indexOf("第一段"), author: workspace.owner.handle }),
      ]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("puts an entire row and its column names in the adjacent conversation draft", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content: body });
    const context = await browser.newContext({ viewport: { width: 1500, height: 850 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}?pane=%2Fd%2F${doc.ref}`);
      const composer = page.locator("textarea[data-quote-draft]");
      await composer.fill("Keep my draft");
      await page.locator(".doc-prose tbody tr").last().locator("td").last().hover();
      await page.locator("[data-block-actions]").getByText("Quote in chat").click();
      expect(await composer.inputValue()).toBe(
        `Keep my draft\n\n> From ${doc.ref} §1「Intro」:\n>\n> | Item | Who |\n> | --- | --- |\n> | B | @ada |\n\n`,
      );
      expect(await page.locator(".cm-editor").count()).toBe(0);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const link = page.locator(`main [data-pier-ref="${doc.ref} §1"]`).first();
      await link.waitFor();
      await link.click();
      const marked = page.locator(".doc-prose tbody tr:has([data-doc-highlighted])");
      await marked.waitFor();
      expect(await marked.innerText()).toContain("B");
      await marked.waitFor({ state: "detached" });
      await link.click();
      await marked.waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("comments on a complete row beside the table and keeps a pending reply through edits", async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content: body });
    const context = await browser.newContext({ viewport: { width: 1800, height: 860 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      const row = page.locator(".doc-prose tbody tr").first();
      await row.locator("td").last().hover();
      await page.locator("[data-block-actions]").getByText("Comment").click();
      const popup = page.getByRole("dialog", { name: "Comment on the passage" });
      await popup.waitFor();
      const box = (await row.boundingBox())!;
      await expect.poll(async () => (await popup.boundingBox())?.x).toBeGreaterThan(box.x + box.width);
      await popup.getByLabel("New comment").fill("Please confirm.");
      const posted = page.waitForResponse((res) => res.url().endsWith(`/docs/${doc.ref}/comments`) && res.request().method() === "POST");
      await popup.getByRole("button", { name: "Comment", exact: true }).click();
      const { comment } = await (await posted).json() as DocCommentResponse;
      expect(comment.anchor?.quote).toBe("| A | @ada |");
      await page.getByRole("button", { name: `Jump to comment ${comment.number}` }).click();
      await page.getByRole("button", { name: "Reply", exact: true }).click();
      const reply = page.getByLabel(`Reply to comment ${comment.number}`);
      await reply.fill("Keep this reply");
      await page.locator(".doc-prose > .markdown > p").first().click({ position: { x: 24, y: 12 } });
      await page.locator(".cm-content").waitFor();
      await page.keyboard.insertText("改");
      expect(await reply.inputValue()).toBe("Keep this reply");
      await leaveSaved(page);
      expect(await reply.inputValue()).toBe("Keep this reply");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("shows one action strip on tap and opens the selected line only on Edit", async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const wide = "| Name | Berth | Keys | Comes in |\n| --- | --- | --- | --- |\n| Swan | Three | Ada | half past eight |\n";
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content: `${body}\n${wide}` });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      const actions = page.locator("[data-block-actions]");
      const item = page.locator(".doc-prose li").last();
      await item.waitFor();
      expect(await actions.count()).toBe(0);
      await item.tap({ position: { x: 15, y: 10 } });
      await actions.waitFor();
      expect(await page.locator(".cm-content").count()).toBe(0);
      await actions.getByRole("button", { name: "Edit block" }).tap();
      await expect.poll(() => page.locator(".cm-content").innerText()).toBe("Second");
      expect(await actions.count()).toBe(0);
      // From then on a tap moves the cursor: the strip would lie on Save and Cancel (T-1970).
      await page.locator(".doc-prose > .markdown > p").first().tap({ position: { x: 15, y: 10 } });
      await expect.poll(() => page.locator(".cm-content").innerText()).toBe("第一段的文字。");
      expect(await actions.count()).toBe(0);
      // A table wider than the page scrolls by itself to the cell Tab goes to, with the row being written (T-2201).
      await page.locator(".doc-prose td").getByText("Swan").tap({ position: { x: 20, y: 14 } });
      await expect.poll(() => page.locator(".cm-content").innerText()).toContain("Swan");
      for (const _ of ["Berth", "Keys", "Comes in"]) await page.keyboard.press("Tab");
      const lefts = (selector: string) => page.locator(selector).evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().left)));
      await expect.poll(async () => (await lefts(".doc-prose table:last-of-type th")).at(-1)).toBeLessThan(390 - 100);
      expect(await lefts(".live-cell")).toEqual(await lefts(".doc-prose table:last-of-type th"));
      expect(await page.locator("[data-save-bar]").evaluate((bar) => [bar.getBoundingClientRect().left, bar.closest(".doc-reader")!.scrollLeft])).toEqual([0, 0]);
      expect(await page.getByRole("region", { name: "Selection actions" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("writes in the cell that is pressed, also where it is empty or its row is higher than its words", async ({ web }) => {
    const table = `| Item | Who | Notes |\n| --- | --- | --- |\n| Sync | | ${"Waits for a berth. ".repeat(12).trim()} |\n| Crew | Ada | x |\n`;
    for (const look of [undefined, PHONE]) {
      await writing(web, async ({ page, stored }) => {
        const cell = (row: number, column: number) => page.locator(".doc-prose tbody tr").nth(row).locator("td").nth(column);
        const press = async (row: number, column: number): Promise<void> => {
          const { width, height } = (await cell(row, column).boundingBox())!;
          const position = { x: width - 12, y: height - 6 };
          await (look === undefined ? cell(row, column).click({ position }) : cell(row, column).tap({ position }));
          await page.clock.runFor(400);
        };
        if (look !== undefined) {
          await page.getByRole("button", { name: "Edit", exact: true }).click();
          await written(page).waitFor();
        }
        expect((await cell(0, 0).boundingBox())!.height).toBeGreaterThan(60);
        await press(0, 1);
        await expect.poll(() => written(page).innerText()).toContain("Sync");
        await page.keyboard.insertText("Bo");
        await press(1, 0);
        await expect.poll(() => written(page).innerText()).toContain("Crew");
        await press(0, 0);
        await expect.poll(() => written(page).innerText()).toContain("Sync");
        await page.keyboard.insertText("ed");
        await stored(`Before.\n\n${table.replace("Sync | |", "Synced |Bo |")}`);
      }, { content: `Before.\n\n${table}`, ...(look && { look }) });
    }
  }, 60_000);

  it("folds a section and a list, changes list depth and moves the item before saving by keyboard", async ({ web }) => {
    const { api, browser, signIn, server } = web;
    const numbered = body.replace("- First\n- Second", "1. First\n2. Second");
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content: numbered });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      const list = page.locator(".doc-prose li[data-doc-block]");
      await page.getByRole("button", { name: "Collapse Intro", exact: true }).click();
      expect(await list.first().isVisible()).toBe(false);
      await page.getByRole("button", { name: "Expand Intro", exact: true }).click();
      await page.getByRole("button", { name: "Collapse list", exact: true }).click();
      expect(await list.last().isVisible()).toBe(false);
      await page.getByRole("button", { name: "Expand list", exact: true }).click();
      await list.last().click({ position: { x: 22, y: 10 } });
      const editor = page.locator(".cm-content");
      await editor.waitFor();
      await page.keyboard.press("Tab");
      // Now inside the first item, and written in together with it.
      await expect.poll(() => editor.innerText()).toBe("First\nSecond");
      await page.keyboard.press("Shift+Tab");
      await expect.poll(() => editor.innerText()).toBe("Second");
      await page.keyboard.press("Alt+ArrowUp");
      await expect.poll(() => list.first().textContent()).toContain("Second");
      expect(await editor.innerText()).toBe("Second");
      // Sent without waiting for a rest, and the writer stays where they are.
      await page.keyboard.press("ControlOrMeta+s");
      await page.locator("[data-save-state=saved]").waitFor({ timeout: 1_500 });
      expect(await editor.innerText()).toBe("Second");
      expect((await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`)).content).toBe(numbered.replace("1. First\n2. Second", "1. Second\n2. First"));
    } finally {
      await context.close();
    }
  }, 60_000);

  it("inserts references as plain text, without publishing draft comments on the shortcut", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notebook", content: "Notes" });
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "校对", home: `#${workspace.channelName}` });
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: "Not sent yet", draft: true });
    await asGuide(api, doc.ref);
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.locator(".cm-content");
      await editor.waitFor();
      await page.keyboard.press("End");
      const examples = [
        ["@"+workspace.agent.handle, "@"+workspace.agent.handle],
        ["#"+workspace.channelName, "#"+workspace.channelName],
        ["D-Note", doc.ref],
        ["T-校对", task.ref],
      ] as const;
      for (const [text, label] of examples) {
        await page.keyboard.insertText(" " + text);
        const option = page.locator(".doc-completion").getByText(label, { exact: true }).first();
        await option.waitFor();
        await option.click();
        await expect.poll(() => editor.innerText()).toContain(label);
      }
      const save = page.getByRole("button", { name: "Save and publish 1 comment" });
      await save.waitFor();
      await editor.focus();
      await page.keyboard.press("ControlOrMeta+s");
      await page.getByText("Use the Save and publish button to include your draft comments.").first().waitFor();
      expect((await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`)).doc.version).toBe(1);
      await save.click();
      await editor.waitFor({ state: "detached" });
      expect((await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`)).content).toBe("Notes " + examples.map(([, value]) => value).join(" "));
    } finally {
      await context.close();
    }
  }, 60_000);
});
