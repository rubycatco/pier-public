/**
 * WebKit check for the Board beside an open Task on a desktop screen (T-317): the column of the Task that was opened
 * shows whole, not cut by the side pane, and closing the pane puts the Board back where it stood.
 */

import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Board beside an open Task in WebKit (T-317)", () => {
  it("shows the opened Task's column whole and puts the Board back on close", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const make = async (title: string, status: "backlog" | "in_progress" | "waiting" | "done") => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: workspace.agent.handle });
      if (status === "backlog") await api("PATCH", `/api/tasks/${task.ref}`, { status: "backlog" });
      if (status !== "backlog") await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      if (status === "waiting") {
        await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Which way?" });
      }
      if (status === "done") await api("PATCH", `/api/tasks/${task.ref}`, { status: "done" });
      return task;
    };
    await make("Something for later", "backlog");
    await make("Something under way", "in_progress");
    const waiting = await make("Something that asks you", "waiting");
    await make("Something finished", "done");

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.route("**/api/runs", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runs: [], limits: [], queued: [] }) }),
      );
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });

      const card = page.locator(`[data-task-card="${waiting.ref}"]`);
      await card.waitFor();
      const scroller = page.locator("section[aria-labelledby='board-column-waiting']").locator("xpath=..");
      const scrollLeft = () => scroller.evaluate((element) => element.scrollLeft);
      const before = await scrollLeft();

      await card.click();
      await page.waitForSelector(`text=Which way?`);
      // Whole: the Waiting column lies within the scroller's visible box, its padding included.
      const shownWhole = async () => {
        const box = await scroller.boundingBox();
        const rect = await page.locator("section[aria-labelledby='board-column-waiting']").boundingBox();
        return box !== null && rect !== null && rect.x >= box.x + 15 && rect.x + rect.width <= box.x + box.width - 15;
      };
      await expect.poll(shownWhole).toBe(true);
      expect(await scrollLeft()).toBeGreaterThan(before);

      await page.getByRole("button", { name: /close/i }).first().click();
      await expect.poll(scrollLeft).toBe(before);
    } finally {
      await context.close();
    }
  });
});
