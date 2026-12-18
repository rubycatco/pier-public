import { expect } from "vitest";

import type { ReadMessagesResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const messagesPath = (target: string) => `/api/conversations/${encodeURIComponent(target)}/messages`;

describeWeb("Keeping a chat open across pages", () => {
  it("moves beside a Task, preserves its draft and files, and reads only the visible conversation", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, owner, agent } } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Decide on the layout" });
    const { task: other } = await api<TaskResponse>("POST", "/api/tasks", { title: "Choose the font" });
    const messages = messagesPath("#" + channelName);
    const incoming = async (content: string) => {
      await api("GET", messages + "?limit=50", undefined, agent.token);
      await api("POST", messages, { content }, agent.token);
    };
    const unread = async () => {
      const state = await api<ReadMessagesResponse>("GET", messages + "?limit=50&peek=true");
      return state.last_seq - state.last_read_seq;
    };
    await incoming(`Can you check ${task.ref} and ${other.ref}?`);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      let sockets = 0;
      page.on("websocket", () => { sockets++; });
      await page.goto(`${server.url}/#/c/${channelName}`);
      const chat = page.locator("[data-kept-chat]");
      const chip = page.locator("[data-restore-chat]");
      const panel = page.locator("[data-side-pane]");
      const input = chat.locator("textarea");
      const source = page.locator("main [data-composer-box]");
      await source.locator("textarea").fill("Review the attached proposal.");
      await source.locator('input[type="file"]').setInputFiles({
        name: "proposal.txt", mimeType: "text/plain", buffer: Buffer.from("My proposal"),
      });
      await source.locator('[data-upload-state="ready"]').waitFor();
      await page.locator("main [data-keep-chat]").click();
      expect(await chat.count()).toBe(0);
      await page.locator('nav a[href="#/board"]').first().click();
      await chat.locator('[data-upload-state="ready"]').waitFor();
      expect(await input.inputValue()).toBe("Review the attached proposal.");
      await chat.locator(`a[data-pier-ref="${task.ref}"]`).first().click();
      await panel.locator("textarea").waitFor();
      await expect.poll(async () => {
        const box = (await chat.boundingBox())!;
        return Math.round((await panel.boundingBox())!.x - box.x - box.width);
      }).toBe(16);
      const url = page.url();
      await chat.locator(`a[data-pier-ref="${task.ref}"]`).first().click();
      expect(await panel.evaluate((el) => el.matches(":focus"))).toBe(true);
      const opened = context.waitForEvent("page");
      await chat.locator(`a[data-pier-ref="${other.ref}"]`).first().click();
      const second = await opened;
      await second.waitForURL("**/" + other.ref);
      await second.close();
      await input.press("Escape");
      await chip.waitFor();
      expect(await chip.evaluate((el) => el.matches(":focus"))).toBe(true);
      expect(await panel.isVisible()).toBe(true);
      expect(page.url()).toBe(url);
      expect(sockets).toBe(1);
      await page.reload({ waitUntil: "networkidle" });
      await chip.waitFor();
      const fetches: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.endsWith("/messages")) fetches.push(request.url());
      });
      await incoming(`@${owner.handle} Please decide.`);
      await expect.poll(() => chip.getAttribute("aria-label")).toContain("1 unread, mentions you");
      expect(await unread()).toBe(1);
      expect(fetches).toEqual([]);
      await chip.click();
      await chat.getByText(/Please decide/).first().waitFor();
      await expect.poll(unread).toBe(0);
      expect(await input.inputValue()).toBe("Review the attached proposal.");
      await chat.locator('[data-upload-state="ready"]').waitFor();
      await page.evaluate('Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }); document.dispatchEvent(new Event("visibilitychange"))');
      await incoming("The page is hidden.");
      await page.waitForLoadState("networkidle");
      expect(await unread()).toBe(1);
      await page.evaluate('delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"))');
      await chat.getByText("The page is hidden.").waitFor();
      await expect.poll(unread).toBe(0);
      await chat.focus();
      await page.keyboard.press("?");
      const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
      await dialog.waitFor();
      await incoming("The dialog covers this.");
      await chat.getByText("The dialog covers this.").waitFor();
      await page.waitForLoadState("networkidle");
      expect(await unread()).toBe(1);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect.poll(unread).toBe(0);
      await panel.getByRole("button", { name: /Maximize/ }).click();
      await chip.waitFor();
      await panel.getByRole("button", { name: /Restore/ }).click();
      await input.waitFor();
      await page.locator("main header").first().click({ position: { x: 2, y: 2 } });
      await panel.waitFor({ state: "detached" });
      await chat.locator("[data-open-chat]").click();
      await source.locator('[data-upload-state="ready"]').waitFor();
      expect(await page.locator("textarea").count()).toBe(1);
      expect(await source.locator("textarea").inputValue()).toBe("Review the attached proposal.");
      expect(await chat.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("replaces the kept channel with a thread, sends its first reply and yields to the same thread in a detail", async ({ web }) => {
    const { api, workspace: { channelName } } = web;
    const path = messagesPath("#" + channelName);
    await api("POST", path, { content: "Which layout should we use?" });
    const { last_seq } = await api<ReadMessagesResponse>("GET", path + "?limit=50");
    const route = `/c/${channelName}%3A${last_seq}`;
    const context = await web.browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(web.server.url + "/#/c/" + channelName);
      const panel = page.locator("[data-side-pane]");
      const chat = page.locator("[data-kept-chat]");
      await page.locator("main [data-keep-chat]").click();
      await page.evaluate("location.hash='#/board'");
      await chat.getByText("Which layout should we use?", { exact: true }).waitFor();
      await page.evaluate(`location.hash='#/board?pane=${encodeURIComponent(route)}'`);
      await panel.locator("[data-keep-chat]").waitFor();
      expect(await chat.locator("textarea").isVisible()).toBe(true);
      await panel.locator("[data-keep-chat]").click();
      await chat.waitFor({ state: "detached" });
      await panel.locator("textarea").fill("Use the first one.");
      await page.evaluate("location.hash='#/board'");
      await chat.locator("[data-thread-root-card]").waitFor();
      expect(await chat.locator("textarea").inputValue()).toBe("Use the first one.");
      await chat.getByRole("button", { name: "Reply", exact: true }).click();
      await chat.getByText("Use the first one.", { exact: true }).waitFor();
      await page.evaluate(`location.hash='#/board?pane=${encodeURIComponent(route)}'`);
      await panel.getByText("Use the first one.", { exact: true }).waitFor();
      expect(await chat.count()).toBe(0);
      expect(await panel.locator("[data-keep-chat]").getAttribute("aria-pressed")).toBe("true");
      await panel.locator("[data-keep-chat]").click();
      await page.evaluate("location.hash='#/board'");
      await panel.waitFor({ state: "detached" });
      expect(await chat.count()).toBe(0);
      expect(await page.locator("[data-restore-chat]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("restores a thread kept by its standalone UUID in a detail, including its draft", async ({ web }) => {
    const channel = "#" + web.workspace.channelName;
    await web.api("POST", messagesPath(channel), { content: "Should we ship?" });
    const { last_seq } = await web.api<ReadMessagesResponse>("GET", messagesPath(channel) + "?limit=50");
    const thread = messagesPath(`${channel}:${last_seq}`);
    await web.api("POST", thread, { content: "I will check." });
    const { conversation } = await web.api<ReadMessagesResponse>("GET", thread + "?limit=50");
    const context = await web.browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      const detail = "#/board?pane=" + encodeURIComponent("/t/" + conversation.id);
      await page.goto(web.server.url + "/" + detail);
      const panel = page.locator("[data-side-pane]");
      const chat = page.locator("[data-kept-chat]");
      await panel.locator("textarea").fill("Ready to ship.");
      await panel.locator("[data-keep-chat]").click();
      await page.evaluate("location.hash='#/board'");
      await chat.getByText("I will check.", { exact: true }).waitFor();
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => chat.count()).toBe(1);
      await chat.getByRole("list", { name: `Messages in ${channel}:${last_seq}`, exact: true }).waitFor();
      expect(await chat.locator("textarea").inputValue()).toBe("Ready to ship.");
      await page.evaluate(`location.hash='${detail}'`);
      await panel.locator("[data-keep-chat]").waitFor();
      expect(await panel.locator("[data-keep-chat]").getAttribute("aria-pressed")).toBe("true");
      expect(await chat.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("offers and shows no kept chat on a phone, and keeps it for a wider screen", async ({ web }) => {
    const { agent } = web.workspace;
    await web.api("POST", messagesPath("@" + agent.handle), { content: "Check the phone layout." });
    const context = await web.browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${web.server.url}/#/dm/${agent.handle}`);
      await page.locator("main [data-keep-chat]").click();
      await page.goto(`${web.server.url}/#/board`);
      const chat = page.locator("[data-kept-chat]");
      await chat.waitFor();
      // T-870: a phone has no keep-open control and no kept chat, and does not forget what was kept.
      await page.setViewportSize({ width: 390, height: 844 });
      await chat.waitFor({ state: "detached" });
      expect(await page.locator("[data-restore-chat]").count()).toBe(0);
      await page.goto(`${web.server.url}/#/activity?pane=/dm/${agent.handle}`);
      await page.getByRole("button", { name: `More for @${agent.handle}` }).click();
      await page.getByRole("menuitem", { name: `Open @${agent.handle} as a full page` }).waitFor();
      expect(await page.getByRole("menuitem", { name: /keeping this chat open|Keep this chat open/ }).count()).toBe(0);
      await page.keyboard.press("Escape");
      await page.goto(`${web.server.url}/#/dm/${agent.handle}`);
      await page.locator("main [data-composer-box]").waitFor();
      expect(await page.locator("[data-keep-chat]").count()).toBe(0);
      await page.goto(`${web.server.url}/#/board`);
      await page.setViewportSize({ width: 1366, height: 830 });
      await chat.waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("returns from a full-screen DM to the same Task and its unsent text on a narrow screen", async ({ web }) => {
    const { agent } = web.workspace;
    const { task } = await web.api<TaskResponse>("POST", "/api/tasks", { title: "Review on a tablet" });
    await web.api("POST", messagesPath("@" + agent.handle), { content: "Check the narrow layout." });
    const context = await web.browser.newContext({
      serviceWorkers: "block", viewport: { width: 700, height: 1000 }, isMobile: true, hasTouch: true,
    });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${web.server.url}/#/dm/${agent.handle}`);
      const chat = page.locator("[data-kept-chat]");
      const restore = page.locator("#kept-chat-nav [data-restore-chat]");
      const panel = page.locator("[data-side-pane]");
      await page.locator("main [data-keep-chat]").tap();
      await page.locator("[data-mobile-nav=board]").tap();
      // To do is folded under the work on the desk (T-1013).
      await page.locator("[data-board-desk]").getByRole("button", { name: /To do \d/ }).tap();
      await page.locator(`[data-task-card="${task.ref}"]`).first().tap({ position: { x: 12, y: 8 } });
      const input = panel.locator("textarea");
      await input.fill("A Task draft.");
      const url = page.url();
      await restore.tap();
      await chat.locator("textarea").fill("A DM draft.");
      await page.goBack();
      await chat.waitFor({ state: "detached" });
      expect(page.url()).toBe(url);
      expect(await input.inputValue()).toBe("A Task draft.");
      await restore.tap();
      expect(await chat.locator("textarea").inputValue()).toBe("A DM draft.");
      await chat.getByRole("button", { name: "Back to page" }).tap();
      await chat.waitFor({ state: "detached" });
      await restore.tap();
      await chat.getByRole("button", { name: "Stop keeping this chat open" }).tap();
      await chat.waitFor({ state: "detached" });
      expect(await restore.count()).toBe(0);
      expect(await input.inputValue()).toBe("A Task draft.");
      expect(page.url()).toBe(url);
    } finally {
      await context.close();
    }
  }, 60_000);
});
