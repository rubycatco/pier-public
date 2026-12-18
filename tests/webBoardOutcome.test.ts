import { expect } from "vitest";

import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("The Board shows one Doc's work (T-593)", () => {
  it("shows all of it, closed Tasks past the newest thirty and those other filters hide, and goes back to all work", { timeout: 120_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The phone route", content: "# The phone route\n" });
    const finish = async (ref: string) => {
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${ref}`, { status: "done", result: "done" }, agent.token);
    };
    const { task: early } = await api<TaskResponse>("POST", "/api/tasks", { title: "Finished early", assignee: agent.handle, labels: { outcome: doc.ref } });
    await finish(early.ref);
    // Thirty-one Tasks closed since: the Board's own Closed list no longer reaches the early one.
    for (let each = 0; each < 31; each += 1) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: `Other work ${each}`, assignee: agent.handle });
      await finish(task.ref);
    }
    const { task: open } = await api<TaskResponse>("POST", "/api/tasks", { title: "Still open", assignee: agent.handle, labels: { outcome: doc.ref } });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      // A filter left on from before hides the open one…
      const assignee = page.getByRole("combobox", { name: "Filter Tasks by assignee" });
      await assignee.click();
      await page.getByRole("option", { name: "Nobody's" }).click();
      await expect.poll(() => page.locator(`[data-task-card="${open.ref}"]`).count()).toBe(0);
      // …but one Doc's work, chosen from the Board, shows whole.
      await page.getByRole("combobox", { name: "Show one Doc's work" }).click();
      await page.getByRole("option", { name: `${doc.ref} The phone route · 1 open` }).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      const strip = page.locator(`[data-board-outcome="${doc.ref}"]`);
      await expect.poll(() => strip.innerText()).toContain("2 Tasks: 1 todo, 1 done");
      await page.locator(`[data-task-card="${open.ref}"]`).waitFor();
      await page.locator(`[data-task-card="${early.ref}"]`).waitFor();
      expect(await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).count()).toBe(0);
      // Nothing folds here: the folding kept for All work is not touched.
      expect(await page.getByRole("button", { name: /^Fold / }).count()).toBe(0);
      // Opening a card keeps the Board on that work.
      await page.locator(`[data-task-card="${open.ref}"]`).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}&task=${open.ref}`);
      await strip.getByRole("button", { name: "Show all work" }).click();
      await expect.poll(() => new URL(page.url()).hash).toBe(`#/board?task=${open.ref}`);
      await expect.poll(() => page.locator(`[data-task-card="${early.ref}"]`).count()).toBe(0);

      // From the Doc's progress.
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await page.locator(`[data-outcome-progress="${doc.ref}"]`).getByRole("link", { name: "Board", exact: true }).click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      await page.locator(`[data-task-card="${early.ref}"]`).waitFor();
    } finally {
      await context.close();
    }
  });

  it("tries the Doc's own Tasks again after they fail to load", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The retry route", content: "# The retry route\n" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Part of it", assignee: workspace.agent.handle, labels: { outcome: doc.ref } });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      let failing = true;
      await page.route("**/api/tasks?**", (route) =>
        failing && new URL(route.request().url()).searchParams.get("label") === `outcome=${doc.ref}`
          ? route.fulfill({ status: 500, json: { error: "down for a moment" } })
          : route.fallback(),
      );
      await page.goto(`${server.url}/#/board?outcome=${doc.ref}`);
      await page.getByRole("alert").waitFor();
      failing = false;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.locator(`[data-task-card="${task.ref}"]`).waitFor();
    } finally {
      await context.close();
    }
  });

  it("groups the desk by piece of work, each under where its ball is, and opens that work (D-166 ③, T-1028)", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { agent } = workspace;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The tablet route", content: "# The tablet route\n\n状态：S1 merged. Next: S2\n" });
    const { task: first } = await api<TaskResponse>("POST", "/api/tasks", { title: "S1", assignee: agent.handle, labels: { outcome: doc.ref } });
    await api("PATCH", `/api/tasks/${first.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${first.ref}`, { status: "done", result: "done" }, agent.token);
    const { task: next } = await api<TaskResponse>("POST", "/api/tasks", { title: "S2", labels: { outcome: doc.ref } });
    await api("PATCH", `/api/tasks/${next.ref}`, { status: "backlog" });
    await api("POST", "/api/tasks", { title: "Not part of any work" });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("combobox", { name: "Show one Doc's work" }).click();
      await page.getByRole("option", { name: "By work" }).click();
      await page.waitForURL("**/#/board?by=work");
      // Its only open Task sits in Backlog: it waits for a decision to start (T-1028).
      const row = page.locator(`[data-work-row="${doc.ref}"]`);
      await expect.poll(() => row.getAttribute("data-ball")).toBe("waiting");
      await expect.poll(() => row.innerText()).toContain(`Waiting · ${next.ref} in Backlog`);
      expect(await row.innerText()).toContain("S1 merged. Next: S2");
      await expect.poll(() => row.innerText()).toContain("1/2 done");
      // Its Tasks are lines under it, its Backlog included; what is of no work and not begun stays folded.
      await expect.poll(() => page.locator(`[data-work-group="${doc.ref}"] [data-task-card="${next.ref}"]`).count()).toBe(1);
      expect(await page.locator('[data-work-group="none"]').count()).toBe(0);
      await row.getByRole("link").click();
      await page.waitForURL(`**/#/board?outcome=${doc.ref}`);
      await page.locator(`[data-task-card="${next.ref}"]`).waitFor();
      await page.goBack();
      await row.waitFor();
    } finally {
      await context.close();
    }
  });
});
