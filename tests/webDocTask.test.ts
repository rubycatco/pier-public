import type { Page } from "playwright";
import { expect } from "vitest";

import type { DocContentResponse, DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

// As D-169 v3: the phrase is in the opening and again in A1's section, so only a longer selection is unique.
const plan = [
  "> 状态：已定。从 Doc 段落原地建 Task",
  "## A1 Split",
  "- 从 Doc 段落原地建 Task，自动带上 outcome 标签。",
  "## Notes",
  "Nothing here.",
].join("\n\n");

/** Selects `text` as the `nth` place it is drawn in the Doc's prose, as a reader's drag would. */
async function selectText(page: Page, text: string, nth: number): Promise<void> {
  await page.evaluate(`(() => {
    const walker = document.createTreeWalker(document.querySelector(".doc-prose"), NodeFilter.SHOW_TEXT);
    let seen = 0;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = node.data.indexOf(${JSON.stringify(text)});
      if (at === -1) continue;
      if (seen++ < ${nth}) continue;
      window.getSelection().setBaseAndExtent(node, at, node, at + ${text.length});
      return;
    }
    throw new Error("not drawn");
  })()`);
}

describeWeb("A Task from a Doc", () => {
  it("is made from a selected line, with the Doc's Home, outcome and a quoted brief, and its number goes onto that line", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const home = `#${workspace.channelName}`;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Plan", content: plan, home });
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await page.locator(".doc-prose li").first().waitFor();
      const bar = page.getByRole("region", { name: "Selection actions" });
      const dialog = page.getByRole("dialog", { name: `New Task from ${doc.ref}` });
      const append = dialog.getByRole("checkbox", { name: /Append \(T-n\) to the selected line/ });

      // Repeated text: no comment can quote it, a Task can, without appending.
      await selectText(page, "从 Doc 段落原地建 Task", 1);
      await bar.getByText("occurs more than once").waitFor();
      await bar.getByRole("button", { name: "Task", exact: true }).click();
      expect([await append.isChecked(), await append.isDisabled()]).toEqual([false, true]);
      expect(await dialog.getByLabel("Brief").inputValue()).toBe(`> From ${doc.ref} §1「A1 Split」:\n>\n> 从 Doc 段落原地建 Task\n\n`);
      const quoted = page.waitForResponse((res) => res.url().endsWith("/api/tasks") && res.request().method() === "POST");
      await dialog.getByRole("button", { name: "Add Task" }).click();
      const first = (await (await quoted).json()) as TaskResponse;
      expect([first.task.labels, first.task.home?.target, first.appended_to]).toEqual([{ outcome: doc.ref }, home, undefined]);
      await dialog.waitFor({ state: "detached" });

      // Unique on one line: the box starts ticked, and the line ends with the new Task.
      await selectText(page, "从 Doc 段落原地建 Task，自动带", 0);
      await bar.getByRole("button", { name: "Task", exact: true }).click();
      expect(await dialog.getByLabel("Title of the new Task").inputValue()).toBe("从 Doc 段落原地建 Task，自动带");
      expect([await append.isChecked(), await append.isDisabled()]).toEqual([true, false]);
      await dialog.getByLabel("Brief").press("End");
      await dialog.getByLabel("Brief").pressSequentially("Ship it.");
      const made = page.waitForResponse((res) => res.url().endsWith("/api/tasks") && res.request().method() === "POST");
      await dialog.getByRole("button", { name: "Add Task" }).click();
      const second = (await (await made).json()) as TaskResponse;
      expect(second.appended_to).toEqual({ doc: doc.ref, version: 2 });
      const { content } = await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`);
      expect(content).toBe(plan.replace("outcome 标签。", `outcome 标签。 (${second.task.ref})`));
      await page.locator(".doc-prose li").getByText(second.task.ref).waitFor();

      // `c` on the page: the Doc's Home and outcome; a pill taken off goes as outcome null.
      await page.keyboard.press("c");
      await dialog.getByLabel("Title of the new Task").fill("Follow up");
      await dialog.getByRole("button", { name: `Remove the label outcome=${doc.ref}` }).click();
      const plain = page.waitForResponse((res) => res.url().endsWith("/api/tasks") && res.request().method() === "POST");
      await dialog.getByRole("button", { name: "Add Task" }).click();
      const third = await plain;
      expect(third.request().postDataJSON()).toMatchObject({ home: workspace.channelId, from_doc: { doc: doc.ref }, labels: { outcome: null } });
      expect(((await third.json()) as TaskResponse).task.labels).toEqual({});
    } finally {
      await context.close();
    }
  }, 90_000);
});
