import { expect } from "vitest";

import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const fence = (body: string): string => `\`\`\`pier-view\n${body}\n\`\`\``;

describeWeb("A pier-view block in a Doc", () => {
  it("shows the Tasks it selects by group, live, and says under its source what is wrong", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner, channelName } } = web;
    await api("POST", "/api/channels", { name: "api", private: false, members: [] });
    await api("POST", "/api/channels", { name: "web", private: false, members: [] });
    const make = async (title: string, values: Record<string, unknown>) => (await api<TaskResponse>("POST", "/api/tasks", { title, ...values })).task;
    await make("Draw the login page", { home: "#web", labels: { phase: "b" } });
    const asked = await make("Choose the API version", { home: "#api", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${asked.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${asked.ref}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I use v2?" }, agent.token);
    await make("Write the release notes", { home: null });
    const finished = await make("Old work", { home: "#web" });
    await api("PATCH", `/api/tasks/${finished.ref}`, { status: "canceled" });

    const content = [
      "# Views",
      "",
      fence("filter: status=open\ngroup: home\nshow: label:phase"),
      "",
      fence("grup: home"),
      "",
      fence("filter: assignee=@nobody-here"),
      "",
      fence("filter: label=phase=z"),
      "",
      "````markdown",
      fence("group: status"),
      "````",
      "",
      "> ```pier-view",
      "> group: label:phase",
      "> ```",
      "",
    ].join("\n");
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Views", content });
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: `As code here:\n\n${fence("group: home")}` });
    await api("POST", `/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`, { content: `In a message:\n\n${fence("group: assignee")}` });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const blocks = page.locator(".doc-prose [data-task-view-block]");
      await expect.poll(() => blocks.count()).toBe(4);
      const [byHome, wrong, refused, none] = [blocks.nth(0), blocks.nth(1), blocks.nth(2), blocks.nth(3)];

      // A block in a quote is code, as `pier doc show` reads it.
      await page.locator(".doc-prose blockquote pre code").getByText("group: label:phase").waitFor();

      // By Home, by name, the Tasks everyone sees last; closed ones are not in "open".
      const titles = byHome.locator("section h3");
      await expect.poll(() => titles.allTextContents()).toEqual(["#api1", "#web1", "Everyone1"]);
      const cards = byHome.locator("[data-task-card]");
      expect(await cards.allTextContents()).toEqual(["Choose the API version", "Draw the login page", "Write the release notes"]);
      // The label the view names is on the card, the assignee it leaves out is not, and nothing is answered here.
      await byHome.getByText("phase=b", { exact: true }).waitFor();
      // A waiting card's heading still names who asks; the assignee line is what the view leaves out.
      expect(await byHome.locator("[data-card-assignee]").count()).toBe(0);
      expect(await byHome.getByRole("button", { name: /Approve|Decline|Answer|Discuss/ }).count()).toBe(0);

      // What is wrong is said under the source, and nothing is guessed.
      await wrong.getByText('Line 1: Unknown key "grup". Use filter, group, sort, show or layout.').waitFor();
      await wrong.locator("pre code").getByText("grup: home").waitFor();
      await refused.getByText(/^Line 1 \(filter\): /).waitFor();
      await refused.locator("pre code").getByText("assignee=@nobody-here").waitFor();
      await none.getByText("No Tasks match this view.").waitFor();
      await none.locator("pre code").getByText("label=phase=z").waitFor();

      // Its source is a click away, and the labels are not part of the block's text.
      expect(await byHome.locator("[role=group]").evaluate((group) => group.textContent)).toBe("");
      await byHome.getByRole("button", { name: "Source", exact: true }).click();
      await byHome.locator("pre code").getByText("show: label:phase").waitFor();
      await byHome.getByRole("button", { name: "Live", exact: true }).click();
      await cards.first().waitFor();

      if (!(await page.locator("#doc-comments").isVisible())) await page.getByRole("button", { name: /^Comments\b/ }).click();
      // A passage of a block's source quotes as written: the note under it is not part of its text.
      expect(await page.evaluate(`(() => {
        const code = [...document.querySelectorAll(".doc-prose [data-task-view-block] pre code")].find((each) => each.textContent.includes("grup"));
        const node = document.createTreeWalker(code, NodeFilter.SHOW_TEXT).nextNode();
        const at = node.data.indexOf("grup: home");
        window.getSelection().setBaseAndExtent(node, at, node, at + "grup: home".length);
        return window.getSelection().toString();
      })()`)).toBe("grup: home");
      const comments = page.locator("#doc-comments");
      await comments.getByRole("button", { name: "Quote selection" }).click();
      const quoted = comments.locator("[data-doc-attached-quote] p");
      const unmatched = comments.getByText(/could not be matched/);
      await quoted.or(unmatched).first().waitFor();
      expect(await unmatched.count()).toBe(0);
      expect(await quoted.textContent()).toContain("grup: home");

      // Only a Doc's body: its comments show the same kind of block as code.
      await page.locator("#doc-comments pre code").getByText("group: home").waitFor();
      expect(await page.locator("#doc-comments [data-task-view-block]").count()).toBe(0);

      // A new Task shows without a reload, and so does an edit to the block.
      await make("Fix the header", { home: "#web" });
      await expect.poll(() => titles.allTextContents()).toEqual(["#api1", "#web2", "Everyone1"]);
      await api("POST", `/api/docs/${doc.ref}/edits`, { edits: [{ old_text: "group: home\nshow", new_text: "group: status\nshow" }] });
      await expect.poll(() => titles.allTextContents()).toEqual(["Waiting1", "To do3"]);

      // Opening a card opens the Task.
      await cards.filter({ hasText: "Choose the API version" }).click();
      await expect.poll(() => decodeURIComponent(page.url())).toContain(asked.ref);

      // A message shows it as code too.
      await page.goto(`${server.url}/#/c/${channelName}`);
      await page.locator("pre code").getByText("group: assignee").waitFor();
      expect(await page.locator("[data-task-view-block]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
