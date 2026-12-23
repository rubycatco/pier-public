/**
 * WebKit checks for the Board's bookmarks on a desktop screen (T-420): Backlog and Closed fold into tabs at the
 * top corner, a tab pulled out is an ordinary list under the work for the keyboard and Escape, what a person pulls out is kept and
 * what a deep link or a new Task shows is not, and the Board says where matching Tasks went when only tabs hold them.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTests } from "./web/harness.ts";

// It counts every Task on the Board.
const it = webTests({ ownPier: true });

const activeAttribute = (page: Page, name: string) =>
  page.evaluate(`document.activeElement?.getAttribute(${JSON.stringify(name)}) ?? null`);
const activeColumn = (page: Page) =>
  page.evaluate(`document.activeElement?.closest("section")?.getAttribute("aria-labelledby") ?? null`);
const card = (page: Page, ref: string) => page.locator(`[data-task-card="${ref}"]`);
const column = (page: Page, id: string) => page.locator(`section[aria-labelledby='board-column-${id}']`);
const tab = (page: Page, name: RegExp) => page.getByRole("navigation", { name: "Folded columns" }).getByRole("button", { name });

describeWeb("Board bookmarks in WebKit (T-420)", () => {
  it("folds the columns looked up rather than worked in, and pulls them out as columns", { timeout: 120_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const agent = workspace.agent;
    const make = async (title: string, status: "backlog" | "in_progress" | "done") => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: status === "backlog" ? "backlog" : "in_progress" });
      if (status === "done") await api("PATCH", `/api/tasks/${task.ref}`, { status: "done" });
      return task;
    };
    const underWay = await make("Something under way", "in_progress");
    const later = await make("Something for later", "backlog");
    const finished = [];
    for (let n = 0; n < 12; n++) finished.push(await make(`Finished ${n}`, "done"));
    const oldest = finished[0];
    const chatty = finished[5];
    if (oldest === undefined || chatty === undefined) throw new Error("no closed Tasks");
    await api("POST", `/api/conversations/${chatty.ref}/messages`, { content: "Done; see the PR.", force: true }, agent.token);

    const open = async () => {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await page.route("**/api/runs", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runs: [], limits: [], queued: [] }) }),
      );
      await signIn(page);
      return { context, page };
    };

    // 1. Tabs with counts and unread; pull one out, reach it with the keyboard, fold it with Escape; what was pulled out stays.
    {
      const { context, page } = await open();
      try {
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        await page.reload({ waitUntil: "networkidle" });
        const closedTab = tab(page, /^Closed 12\b.*1 with unread messages/);
        await closedTab.waitFor();
        expect(await tab(page, /^To do 0/).count()).toBe(0);
        expect(await tab(page, /^Backlog 1/).getAttribute("aria-expanded")).toBe("false");
        expect(await page.locator("main header").getByRole("button", { name: /Backlog/ }).count()).toBe(1);
        await card(page, underWay.ref).waitFor();
        expect(await card(page, oldest.ref).count()).toBe(0);

        await closedTab.click();
        expect(await closedTab.count()).toBe(0);
        expect(await activeAttribute(page, "aria-label")).toBe("Fold Closed");
        expect(await column(page, "closed").getByRole("button", { name: "Fold Closed" }).getAttribute("aria-expanded")).toBe("true");
        await card(page, oldest.ref).waitFor();
        // The desk is one list for the keys: the line after the last open one is the first closed one (T-1013).
        await card(page, underWay.ref).focus();
        await page.keyboard.press("j");
        await expect.poll(() => activeColumn(page)).toBe("board-column-closed");

        await page.keyboard.press("Escape");
        await column(page, "closed").waitFor({ state: "detached" });
        await expect.poll(() => activeAttribute(page, "data-board-bookmark")).toBe("closed");

        await tab(page, /^Backlog 1/).click();
        await card(page, later.ref).waitFor();
        await page.reload({ waitUntil: "networkidle" });
        await card(page, later.ref).waitFor();
        expect(await card(page, oldest.ref).count()).toBe(0);

        // By the keyboard: Mark all read is all More holds, so More goes with it and the focus moves on to New Task (T-1274).
        const more = page.locator("main header").getByRole("button", { name: "More Board actions" });
        await more.focus();
        await page.keyboard.press("Enter");
        const markRead = page.getByRole("menuitem", { name: "Mark all read" });
        await markRead.waitFor();
        await expect.poll(() => activeAttribute(page, "role")).toBe("menuitem");
        expect(await page.getByRole("menuitem").allTextContents()).toEqual(["Mark all read"]);
        const response = page.waitForResponse("**/api/inbox/read");
        await page.keyboard.press("Enter");
        expect((await response).request().postDataJSON()).toEqual({ kind: "task" });
        await closedTab.waitFor({ state: "detached" });
        await more.waitFor({ state: "detached" });
        await expect.poll(() => activeAttribute(page, "title")).toBe("New Task");
        await page.keyboard.press("Tab");
        expect(await activeAttribute(page, "aria-label")).toBe("Filter Tasks by assignee");
      } finally {
        await context.close();
      }
    }

    // 2. A deep link shows the open Task's column with its card whole; Escape closes the pane first; nothing is kept.
    {
      const { context, page } = await open();
      try {
        await page.goto(`${server.url}/#/board?task=${oldest.ref}`, { waitUntil: "networkidle" });
        await page.waitForSelector(`section[aria-label="Task ${oldest.ref}"]`);
        await card(page, oldest.ref).waitFor();
        const scroller = column(page, "closed").locator("xpath=..");
        const shownWhole = async () => {
          const [box, list, rect] = await Promise.all([
            scroller.boundingBox(),
            column(page, "closed").locator("ul").boundingBox(),
            card(page, oldest.ref).boundingBox(),
          ]);
          if (box === null || list === null || rect === null) return false;
          return rect.x >= box.x && rect.x + rect.width <= box.x + box.width && rect.y >= list.y - 1 && rect.y + rect.height <= list.y + list.height + 1;
        };
        await expect.poll(shownWhole).toBe(true);
        expect(await column(page, "closed").getByRole("button", { name: "Fold Closed" }).count()).toBe(1);

        await page.keyboard.press("Escape");
        await page.waitForSelector(`section[aria-label="Task ${oldest.ref}"]`, { state: "detached" });
        expect(await column(page, "closed").count()).toBe(1);
        await expect.poll(() => activeAttribute(page, "data-task-card")).toBe(oldest.ref);
        await page.keyboard.press("Escape");
        await column(page, "closed").waitFor({ state: "detached" });
        await expect.poll(() => activeAttribute(page, "data-board-bookmark")).toBe("closed");

        await page.goto(`${server.url}/#/board?task=${oldest.ref}`, { waitUntil: "networkidle" });
        await card(page, oldest.ref).waitFor();
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        await page.reload({ waitUntil: "networkidle" });
        await tab(page, /^Closed 12/).waitFor();
        expect(await column(page, "closed").count()).toBe(0);
      } finally {
        await context.close();
      }
    }

    // 3. Only tabs hold what the filters match, or nothing matches; a new Task shows where it landed.
    {
      const { context, page } = await open();
      try {
        await api("POST", "/api/tasks", { title: "Nobody's yet", backlog: true });
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        await page.reload({ waitUntil: "networkidle" });
        const assignee = page.getByRole("combobox", { name: "Filter Tasks by assignee" });
        await assignee.click();
        await page.getByRole("option", { name: "Nobody's" }).click();
        await page.getByText("Nothing here needs attention. 1 Task is in the folded columns above.").waitFor();
        await assignee.click();
        await page.getByRole("option", { name: `@${workspace.owner.handle} (me)` }).click();
        await page.getByText("No Task matches these filters.").waitFor();
        await page.getByRole("button", { name: "Reset" }).click();

        expect(await column(page, "todo").count()).toBe(0);
        await page.locator("main header").getByRole("button", { name: "New Task" }).click();
        await page.getByRole("dialog", { name: "New Task" }).locator('input[aria-label="Title of the new Task"]').fill("Made just now");
        await page.keyboard.press("Enter");
        await page.locator("section[aria-labelledby='board-column-todo'] li").filter({ hasText: "Made just now" }).waitFor();
        expect(await column(page, "todo").getByRole("button", { name: "Fold To do" }).count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });
});
