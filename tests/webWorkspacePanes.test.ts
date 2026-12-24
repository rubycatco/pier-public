import { expect } from "vitest";

import type { DocResponse, InboxResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// What a test makes, such as a channel by its name, would fail its second attempt on the same Pier.
const it = webTests({ ownPier: true });

describeWeb("Workspace detail panels", () => {
  it("splits Board and Activity by default, replaces list choices and remembers the layout on close", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "The announcement", content: "# The announcement" });
    for (const title of ["Choose the headline", "Choose the layout"]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle, labels: { outcome: doc.ref } });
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
      for (const [path, attribute] of [[`board?outcome=${doc.ref}`, "data-task-card"], ["activity", "data-activity-target"]] as const) {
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
        expect(await panel.getAttribute("data-side-pane")).toBe("docked");
        expect(await mainWidth()).toBeLessThan(width);
        expect(Math.round((await panel.boundingBox())!.width)).toBe(Math.round(width * 0.42));
        await page.keyboard.press("ArrowDown");
        await expect.poll(() => panel.getAttribute("aria-label")).toBe(`Task ${two}`);
        await page.goBack();
        await panel.waitFor({ state: "detached" });
        expect(page.url()).toBe(base);
        await options.first().click({ position: { x: 12, y: 8 } });
        await page.getByRole("link", { name: `Open ${one} as a full page` }).waitFor();
        await panel.getByRole("button", { name: "Float over page" }).click();
        expect(await mainWidth()).toBe(width);
        expect(Math.round((await panel.boundingBox())!.width)).toBe(Math.round(width * 0.46));
        await options.nth(1).click({ position: { x: 12, y: 8 } });
        await expect.poll(() => panel.getAttribute("aria-label")).toBe(`Task ${two}`);
        expect(await panel.getAttribute("data-side-pane")).toBe("floating");
        await page.locator("main header").first().click({ position: { x: 2, y: 2 } });
        await panel.waitFor({ state: "detached" });
        expect(page.url()).toBe(base);
        expect(await mainWidth()).toBe(width);
        await options.first().click();
        await page.locator('[data-side-pane="floating"]').waitFor();
        await page.getByRole("link", { name: `Open ${one} as a full page` }).waitFor();
        await panel.getByRole("button", { name: "Show side by side" }).click();
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
      }
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps both drafts through a resize, sends beside a thread and remembers the choice across channels and reloads", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, agent } } = web;
    const channel = `#${channelName}`;
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, {
      content: "Keep the release checklist in view. ".repeat(6),
    });
    const thread = `${channel}:${message.conv_seq}`;
    await api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "I can take the first item." }, agent.token);
    await api("POST", "/api/channels", { name: "other-pane", private: false });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      const base = `${server.url}/#/c/${channelName}`;
      await page.goto(`${base}%3A${message.conv_seq}`);
      const chat = page.locator("[data-channel-chat]");
      const main = chat.locator("[data-composer-box] textarea");
      const panel = page.locator("[data-side-pane]");
      const reply = panel.locator("[data-composer-box] textarea");
      const layout = () => panel.getAttribute("data-side-pane");
      const resize = (width: number) => page.setViewportSize({ width, height: 800 });
      await reply.fill("Thread draft.");
      await main.click();
      await main.fill("Channel draft.");
      expect(await layout()).toBe("docked");
      // Beside the channel its header is one row (T-1496).
      expect((await panel.locator("header").first().boundingBox())!.height).toBe(52);
      await resize(1279);
      await expect.poll(layout).toBe("floating");
      await resize(1280);
      await expect.poll(layout).toBe("docked");

      // A narrow layout or a maximized detail must not become a preference.
      await resize(390);
      await chat.waitFor({ state: "hidden" });
      expect((await panel.boundingBox())!.width).toBe(390);
      await resize(1280);
      await expect.poll(layout).toBe("docked");
      await panel.getByRole("button", { name: "Maximize thread" }).click();
      await panel.getByRole("button", { name: "Close the thread" }).click();
      await panel.waitFor({ state: "detached" });
      expect(page.url()).toBe(base);
      await chat.locator(`[data-thread-trigger="${message.conv_seq}"]`).click();
      await reply.waitFor();
      expect(await layout()).toBe("docked");
      expect(await main.inputValue()).toBe("Channel draft.");
      expect(await reply.inputValue()).toBe("Thread draft.");
      await chat.getByRole("button", { name: "Send", exact: true }).click();
      await chat.getByText("Channel draft.", { exact: true }).waitFor();
      expect(await reply.inputValue()).toBe("Thread draft.");

      await chat.getByRole("button", { name: "Details", exact: true }).click();
      await panel.locator("#channel-details").waitFor();
      expect(await layout()).toBe("docked");
      await panel.getByRole("button", { name: "Float over page" }).click();
      await page.goto(`${server.url}/#/c/other-pane?details=1`);
      await panel.locator("header").getByText("other-pane", { exact: true }).waitFor();
      expect(await layout()).toBe("floating");
      await page.reload();
      await panel.locator("#channel-details").waitFor();
      await panel.getByRole("button", { name: "Show side by side" }).click();
      // On this smaller desktop a split is possible but is not the default.
      await resize(1100);
      await page.reload();
      await panel.locator("#channel-details").waitFor();
      expect(await layout()).toBe("docked");
      await page.goto(`${base}%3A${message.conv_seq}`);
      await reply.waitFor();
      expect(await layout()).toBe("docked");
      expect(await reply.inputValue()).toBe("Thread draft.");
      expect(await main.inputValue()).toBe("");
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
      expect(Math.round((await panel.boundingBox())!.width)).toBe(544);
      await panel.getByRole("button", { name: "Float over page" }).click();
      expect(Math.round((await panel.boundingBox())!.width)).toBe(600);
      const docLink = page.url();
      await panel.locator(`a[data-pier-ref="${task.ref}"]`).first().click();
      await expect.poll(() => panel.getAttribute("aria-label")).toBe(`Task ${task.ref}`);
      await page.reload();
      await panel.waitFor();
      expect(await panel.getAttribute("aria-label")).toBe(`Task ${task.ref}`);
      expect(await panel.getAttribute("data-side-pane")).toBe("floating");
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

  it("keeps new comments unread while a narrow screen hides the Doc", async ({ web }) => {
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
      await page.getByRole("link", { name: `Open ${task.ref} as a full page` }).waitFor();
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

  it("ignores a corner chat saved before an upgrade and opens channel lists independently", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, channelId, ownerId, agent } } = web;
    const home = `#${channelName}`;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { home, title: "Review the plan", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    const { doc } = await api<DocResponse>("POST", "/api/docs", { home, title: "Plan", content: "Check the dates." });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 768 } });
    try {
      await signIn(await context.newPage());
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript(({ actorId, parent, parentId }) => {
        sessionStorage.setItem(`pier.keptChat.${actorId}`, JSON.stringify({ parent, parentId, minimized: false }));
      }, { actorId: ownerId, parent: home, parentId: channelId });
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Board", exact: true }).waitFor();
      expect(await page.locator("[data-kept-chat], [data-restore-chat]").count()).toBe(0);
      await page.goto(`${server.url}/#/c/${channelName}`);
      const details = page.getByRole("button", { name: "Details", exact: true });
      await details.locator('[data-pier-icon="info"]').waitFor();
      await details.press("Enter");
      const pane = page.locator("#channel-details");
      await pane.getByRole("button", { name: "Set guide" }).click();
      await pane.getByLabel(`Guide of ${home}`).click();
      await page.getByRole("option", { name: `${doc.ref} · Plan` }).click();
      await pane.getByRole("link", { name: /Plan/ }).waitFor();
      await pane.getByRole("button", { name: "Done", exact: true }).click();
      expect(await details.getAttribute("aria-pressed")).toBe("true");
      expect(await pane.locator("details[open]").count()).toBe(0);
      expect(await page.locator("[data-keep-chat]").count()).toBe(0);
      const tasks = pane.getByRole("region", { name: "Active Tasks" });
      const docs = pane.getByRole("region", { name: "Docs" });
      await tasks.locator("summary").press("Enter");
      const taskLink = tasks.getByRole("link", { name: /Review the plan/ });
      await taskLink.waitFor();
      await docs.locator("summary").press("Space");
      await docs.getByRole("link", { name: /Plan/ }).waitFor();
      expect(await taskLink.isVisible()).toBe(true);
      await taskLink.click();
      await page.getByRole("region", { name: `Task ${task.ref}` }).waitFor();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
});
