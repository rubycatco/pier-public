import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import type { DocCommentResponse, DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const review = [
  "## 发布准备",
  "先做测试。然后发布。",
  "通知设计师。\n请他**确认时间**。随后更新[公告](https://example.com)。",
  "- 核对桌面版。\n- 检查手机版。",
  "| 时间 | 事项 |\n| --- | --- |\n| 周一 | 发预告 |\n| 周三 | 发布 |",
  // The rendered selection matches this other passage verbatim. Only its actual endpoints identify the quote.
  "旧版：试。然后发布。\n通知设计师。 请他确认",
].join("\n\n");

// Use the browser's Selection so element boundaries, backwards drags and layout whitespace reach selectionchange.
async function select(page: Page, a: string, i: number, b: string, j: number): Promise<string> {
  return page.evaluate(`(() => {
    const start = document.querySelector(".doc-prose ${a}").firstChild;
    const end = document.querySelector(".doc-prose ${b}").firstChild;
    const sel = window.getSelection();
    sel.setBaseAndExtent(start, ${i}, end, ${j});
    return sel.toString();
  })()`);
}

describeWeb("Quoting a Doc", () => {
  it("keeps passage marks in both Docs until the side pane closes", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn } }) => {
    const marked = async (quote: string, link = "") => {
      const { doc } = await api<DocResponse>("POST", "/api/docs", { title: quote, content: quote + link });
      await api("POST", `/api/docs/${doc.ref}/comments`, { body: "Review.", quote });
      return doc.ref;
    };
    const other = await marked("Second passage");
    const main = await marked("First passage", `\n\nSee ${other} too.`);
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${main}`, { waitUntil: "networkidle" });
      const marks = () => page.evaluate<string[]>(`Array.from(CSS.highlights.get("doc-comment-quote") ?? [], r => r.toString()).sort()`);
      await expect.poll(marks).toEqual(["First passage"]);
      await page.locator(".doc-prose").getByRole("link", { name: new RegExp(other) }).click();
      await page.locator("[data-side-pane] .doc-prose").waitFor();
      await expect.poll(marks).toEqual(["First passage", "Second passage"]);
      await page.getByRole("button", { name: `Close ${other}` }).click();
      await expect.poll(marks).toEqual(["First passage"]);
    } finally {
      await page.context().close();
    }
  });

  it("keeps the submit button in a short comments pane and blocks a quote changed while typing", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Review", content: review });
    const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /^Comments\b/ }).click();
      const comments = page.locator("#doc-comments");
      await page.evaluate('window.getSelection().selectAllChildren(document.querySelector(".doc-prose .markdown"))');
      await comments.getByRole("button", { name: "Quote selection" }).click();
      const preview = comments.locator("[data-doc-attached-quote] p");
      expect(await preview.textContent()).toContain("时间\t事项\n周一\t发预告");
      expect(await page.evaluate(`(() => {
        const quote = document.querySelector("[data-doc-attached-quote] p");
        return quote.scrollHeight > quote.clientHeight;
      })()`)).toBe(true);
      await comments.getByLabel("New comment").fill("Check before publishing.");
      const submit = comments.getByRole("button", { name: "Comment", exact: true });
      const pane = (await comments.boundingBox())!;
      const button = (await submit.boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual(pane.y + pane.height);
      expect(await submit.isEnabled()).toBe(true);
      await api("POST", `/api/docs/${doc.ref}/edits`, {
        edits: [{ old_text: "检查手机版。", new_text: "检查平板版。" }],
      }, workspace.agent.token);
      await comments.getByText("The quoted text has changed. Select the passage again.").waitFor();
      expect(await submit.isDisabled()).toBe(true);
      await comments.getByRole("button", { name: "Remove quoted text" }).click();
      expect(await submit.isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  }, 90_000);

  for (const phone of [false, true]) {
    it(`posts exactly the passage selected across prose, lists and cells on ${phone ? "a phone" : "desktop"}`, async ({ web }) => {
      const { api, browser, server, signIn, workspace } = web;
      const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Review", content: review });
      const path = `/api/docs/${doc.ref}`;
      const context = await browser.newContext(phone
        ? { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true }
        : { viewport: { width: 1366, height: 830 } });
      try {
        const page = await context.newPage();
        const press = (target: Locator) => phone ? target.tap() : target.click();
        await signIn(page);
        await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
        // The text is drawn after the Doc has come; the selections below need it there.
        await page.locator(".doc-prose p").first().waitFor();
        const comments = page.locator("#doc-comments");
        const hide = comments.getByRole("button", { name: "Hide comments" });
        const quote = page.getByRole("region", { name: "Selection actions" }).getByRole("button", { name: "Comment", exact: true });
        const popup = page.getByRole("dialog", { name: "Comment on the passage" });
        const post = async (selected: string, markdown: string, number: number) => {
          await press(quote);
          expect(await popup.locator("[data-doc-attached-quote] p").textContent()).toBe(selected);
          await popup.getByLabel("New comment").fill(`Check passage ${number}.`);
          const sent = page.waitForResponse((res) => res.url().endsWith(`${path}/comments`) && res.request().method() === "POST");
          await press(popup.getByRole("button", { name: "Comment", exact: true }));
          const { comment } = await (await sent).json() as DocCommentResponse;
          const start = review.indexOf(markdown);
          expect(comment.anchor).toMatchObject({ quote: markdown, start, end: start + markdown.length });
          await popup.waitFor({ state: "detached" });
          await press(page.getByRole("button", { name: /^Comments\b/ }));
          const thread = comments.locator(`#doc-comment-${comment.number}`);
          expect(await thread.getByTitle("Jump to quoted passage in Doc").locator("span").last().textContent()).toBe(selected);
          await press(hide);
          return thread;
        };

        await post(await select(page, "p", 0, "p", 10), "先做测试。然后发布。", 1);
        // The first paragraph now has a comment badge. Its number is outside the quote.
        const second = await post(await select(page, "strong", 2, "p", 3), "试。然后发布。\n\n通知设计师。\n请他**确认", 2);
        const third = await post(await select(page, "li", 2, "li:nth-child(2)", 4), "桌面版。\n- 检查手机", 3);
        await post(await select(page, "td", 1, "td:nth-child(2)", 2), "一 | 发预", 4);

        const agent = workspace.agent.token;
        await api("GET", `${path}/comments`, undefined, agent);
        await api("POST", `${path}/edits`, { edits: [{ old_text: "## 发布准备", new_text: "先看摘要。\n\n## 发布准备" }] }, agent);
        await page.reload({ waitUntil: "networkidle" });
        if (!(await comments.isVisible())) await press(page.getByRole("button", { name: /^Comments\b/ }));
        const jump = second.getByTitle("Jump to quoted passage in Doc");
        expect(await jump.locator("span").last().textContent()).toBe("试。然后发布。\n通知设计师。 请他确认");
        await press(jump);
        await page.locator('.doc-prose p[data-doc-highlighted="true"]').filter({ hasText: "先做测试" }).waitFor();

        await api("POST", `${path}/edits`, { edits: [{ old_text: "通知设计师。\n请他", new_text: "通知同事。\n请他" }] }, agent);
        await page.reload({ waitUntil: "networkidle" });
        if (!(await comments.isVisible())) await press(page.getByRole("button", { name: /^Comments\b/ }));
        await second.getByText("The text changed in version 3.").waitFor();
        await second.getByTitle("Jump to section in Doc").waitFor();
        expect(await third.getByTitle("Jump to quoted passage in Doc").isVisible()).toBe(true);
      } finally {
        await context.close();
      }
    }, 40_000);
  }
});
