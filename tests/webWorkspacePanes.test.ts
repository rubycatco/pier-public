import { expect } from "vitest";

import type { DocResponse, InboxResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Workspace detail panels", () => {
  it("keeps Board and Activity at full width, replaces list choices and forgets the split on close", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    for (const title of ["Choose the headline", "Choose the layout"]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      const path = `/api/tasks/${task.ref}`;
      await api("PATCH", path, { status: "in_progress" }, agent.token);
      await api("PATCH", path, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: title,
      }, agent.token);
    }
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 768 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      const panel = page.locator("[data-side-pane]");
      const mainWidth = () => page.locator("main header").first().evaluate((element) => element.clientWidth);
      for (const [path, attribute] of [["board", "data-task-open"], ["activity", "data-activity-target"]] as const) {
        const base = `${server.url}/#/${path}`;
        await page.goto(base);
        const options = page.locator(`a[${attribute}^="T-"]`);
        await options.nth(1).waitFor();
        const one = await options.first().getAttribute(attribute);
        const two = await options.nth(1).getAttribute(attribute);
        const width = await mainWidth();
        await options.first().focus();
        await page.keyboard.press("Enter");
        await panel.waitFor();
        expect(await panel.getAttribute("aria-label")).toBe(`Task ${one}`);
        expect(await mainWidth()).toBe(width);
        expect(Math.round((await panel.boundingBox())!.width)).toBe(Math.round(width * 0.46));
        await page.keyboard.press("ArrowDown");
        await expect.poll(() => panel.getAttribute("aria-label")).toBe(`Task ${two}`);
        await page.goBack();
        await panel.waitFor({ state: "detached" });
        expect(page.url()).toBe(base);
        await options.first().click({ position: { x: 12, y: 8 } });
        await panel.getByRole("button", { name: "Show side by side" }).click();
        expect(await mainWidth()).toBeLessThan(width);
        await options.nth(1).click({ position: { x: 12, y: 8 } });
        await expect.poll(() => panel.getAttribute("aria-label")).toBe(`Task ${two}`);
        expect(await panel.getAttribute("data-side-pane")).toBe("docked");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        await options.first().click();
        await page.locator('[data-side-pane="floating"]').waitFor();
        await page.locator("main header").first().click({ position: { x: 2, y: 2 } });
        await panel.waitFor({ state: "detached" });
        expect(page.url()).toBe(base);
        expect(await mainWidth()).toBe(width);
      }
    } finally {
      await context.close();
    }
  }, 60_000);

  it("restores nested references on Back and reload and hands focus to a clicked channel composer", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, agent } } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Check the references" });
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Instructions", content: `Open ${task.ref} next.` });
    const channel = "#" + channelName;
    const messages = `/api/conversations/${encodeURIComponent(channel)}/messages`;
    await api("POST", messages, { content: `See ${doc.ref}.` });
    const unread = async () => {
      const inbox = await api<{ entries: { conversation: { target: string }; unread: number }[] }>("GET", "/api/inbox");
      return inbox.entries.find((entry) => entry.conversation.target === channel)?.unread ?? 0;
    };
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1600, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      const base = `${server.url}/#/c/${channelName}`;
      await page.goto(base);
      const source = page.locator(`main a[data-pier-ref="${doc.ref}"]`).first();
      const composer = page.locator("main [data-composer-box] textarea").first();
      await composer.fill("Keep this draft.");
      await source.click();
      const panel = page.locator("[data-side-pane]");
      await panel.locator("[data-doc-article]").waitFor();
      expect(Math.round((await panel.boundingBox())!.width)).toBe(600);
      const docLink = page.url();
      await panel.locator(`a[data-pier-ref="${task.ref}"]`).first().click();
      await expect.poll(() => panel.getAttribute("aria-label")).toBe(`Task ${task.ref}`);
      await page.reload();
      await panel.waitFor();
      expect(await panel.getAttribute("aria-label")).toBe(`Task ${task.ref}`);
      await page.goBack();
      await panel.locator("[data-doc-article]").waitFor();
      expect(page.url()).toBe(docLink);

      // A message arriving behind the panel stays unread until the reader returns to the conversation.
      await api("GET", messages + "?limit=50", undefined, agent.token);
      await api("POST", messages, { content: "This message is covered." }, agent.token);
      await page.getByText("This message is covered.", { exact: true }).first().waitFor();
      await page.waitForLoadState("networkidle");
      expect(await unread()).toBe(1);
      await composer.click({ position: { x: 12, y: 10 } });
      await panel.waitFor({ state: "detached" });
      expect(page.url()).toBe(base);
      expect(await composer.evaluate((element) => element.matches(":focus"))).toBe(true);
      expect(await composer.inputValue()).toBe("Keep this draft.");
      await expect.poll(unread).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
  it("keeps new comments unread while a temporary split hides the Doc on a narrow screen", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Review the rollout" });
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Rollout plan", content: `Check ${task.ref}.` });
    const isUnread = async () => (await api<InboxResponse>("GET", "/api/inbox?kind=doc")).entries
      .some((entry) => entry.conversation.target === doc.ref);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1100, height: 850 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const comments = page.locator("#doc-comments");
      await page.getByRole("button", { name: /^Comments\b/ }).click();
      await comments.waitFor();
      await page.locator(`[data-doc-article] a[data-pier-ref="${task.ref}"]`).first().click();
      await page.getByRole("button", { name: "Show side by side" }).click();
      await page.locator('[data-side-pane="docked"]').waitFor();
      await comments.waitFor();
      await page.setViewportSize({ width: 1023, height: 850 });
      await comments.waitFor({ state: "hidden" });

      const path = `/api/docs/${doc.ref}/comments`;
      const seen: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === `/api/docs/${doc.ref}/read` || (url.pathname === path && url.searchParams.get("peek") !== "true")) {
          seen.push(url.pathname);
        }
      });
      await api("POST", path, { body: `@${workspace.owner.handle} Check the timing.` }, workspace.agent.token);
      await comments.getByText(/Check the timing/).first().waitFor({ state: "attached" });
      await page.waitForLoadState("networkidle");
      expect(seen).toEqual([]);
      expect(await isUnread()).toBe(true);

      await page.setViewportSize({ width: 1024, height: 850 });
      await page.locator('[data-side-pane="docked"]').waitFor();
      await comments.getByText(/Check the timing/).first().waitFor();
      await expect.poll(isUnread).toBe(false);
    } finally {
      await context.close();
    }
  }, 60_000);
});
