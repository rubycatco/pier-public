import { expect } from "vitest";

import { startRun } from "../packages/server/src/db/testing.ts";
import type { InboxResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Desktop sidebar", () => {
  it("previews, cancels, remembers and resets a width without changing the phone list", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const nav = page.getByRole("navigation", { name: "Conversations" });
      const handle = nav.getByRole("separator", { name: "Resize sidebar" });
      const check = async (expected: number) => {
        await expect.poll(async () => (await nav.boundingBox())?.width).toBe(expected);
        expect(await handle.getAttribute("aria-valuenow")).toBe(String(expected));
      };
      const drag = async (delta: number) => {
        const box = (await handle.boundingBox())!;
        const x = box.x + box.width / 2;
        await page.mouse.move(x, 200);
        await page.mouse.down();
        await page.mouse.move(x + delta, 200, { steps: 4 });
      };
      await handle.waitFor();
      await check(257);
      const composer = page.locator("main [data-composer-box] textarea").first();
      await composer.fill("Keep the draft.");
      await drag(200);
      await check(400);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await check(257);
      await drag(-150);
      await page.mouse.up();
      await check(200);
      expect(await nav.locator("ul").evaluateAll((lists) => lists.every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
      await drag(176);
      await page.mouse.up();
      await check(376);
      expect(await composer.inputValue()).toBe("Keep the draft.");
      await page.reload();
      await handle.waitFor();
      await check(376);
      await page.setViewportSize({ width: 1024, height: 768 });
      await check(341);
      expect(await handle.getAttribute("aria-valuemax")).toBe("341");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-mobile-nav="channels"]').click();
      await nav.getByRole("searchbox", { name: "Filter conversations" }).waitFor();
      expect(await handle.count()).toBe(0);
      expect((await nav.boundingBox())?.width).toBe(390);
      await page.setViewportSize({ width: 1366, height: 768 });
      await check(376);
      await handle.press("ArrowRight");
      await check(384);
      await handle.press("ArrowLeft");
      await check(376);
      await handle.dblclick();
      await check(257);
      await page.setViewportSize({ width: 1024, height: 768 });
      await check(242);
      await page.reload();
      await handle.waitFor();
      await check(242);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps navigation in view and jumps to a channel in a folded group", async ({ web }) => {
    const { api, browser, signIn } = web;
    for (let i = 0; i < 18; i++) await api("POST", "/api/channels", { name: `harbour-${i}`, private: false });
    const context = await browser.newContext({ viewport: { width: 1366, height: 580 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      const nav = page.getByRole("navigation", { name: "Conversations" });
      const jump = nav.getByRole("button", { name: "Jump to…" });
      const channels = nav.locator('[data-sidebar-section="channels"]');
      const top = (await jump.boundingBox())!.y;
      await nav.locator('a[href="#/c/harbour-17"]').waitFor();
      await nav.locator('[data-sidebar-section="dms"]').scrollIntoViewIfNeeded();
      expect((await jump.boundingBox())!.y).toBe(top);
      expect((await channels.boundingBox())!.y).toBeGreaterThan(top);
      await channels.click();
      expect(await channels.getAttribute("aria-expanded")).toBe("false");
      await jump.click();
      await page.locator("[data-command-palette-input]:focus").waitFor();
      await page.keyboard.type("#harbour-17");
      await page.getByRole("option", { name: /harbour-17/ }).first().click();
      await expect.poll(() => new URL(page.url()).hash).toBe("#/c/harbour-17");
      expect(await channels.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps a Task panel in view as the sidebar moves, including in a split", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Test the new sidebar" });
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board?task=${task.ref}`);
      const resize = page.getByRole("separator", { name: "Resize sidebar" });
      const panel = page.locator("[data-side-pane]");
      await panel.waitFor();
      const panelFits = async () => {
        const sidebar = await page.getByRole("navigation", { name: "Conversations" }).boundingBox();
        const side = await panel.boundingBox();
        return sidebar && side && side.x >= sidebar.x + sidebar.width && side.x + side.width <= page.viewportSize()!.width;
      };
      await expect.poll(panelFits).toBe(true);
      await resize.hover();
      await page.mouse.down();
      await page.mouse.move(450, 300, { steps: 5 });
      await page.mouse.up();
      await expect.poll(() => resize.getAttribute("aria-valuenow")).toBe("400");
      await expect.poll(panelFits).toBe(true);
      await resize.press("Enter");
      await expect.poll(() => resize.getAttribute("aria-valuenow")).toBe("257");
      await expect.poll(panelFits).toBe(true);
      await page.setViewportSize({ width: 1024, height: 768 });
      await expect.poll(panelFits).toBe(true);
      await panel.getByRole("button", { name: "Show side by side" }).click();
      await expect.poll(() => panel.getAttribute("data-side-pane")).toBe("docked");
      await resize.press("ArrowRight");
      await expect.poll(() => resize.getAttribute("aria-valuenow")).toBe("250");
      await expect.poll(panelFits).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps a full channel name and makes room for a pin beside a busy row at minimum width", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const channel = "pier-dogfooding";
    await api("POST", "/api/channels", { name: channel, private: false });
    await api("POST", `/api/conversations/%23${channel}/pin`, { pinned: true });
    const busy = workspace.channelName;
    const path = `/api/conversations/%23${busy}`;
    const { message } = await api<SendMessageResponse>("POST", `${path}/messages`, { content: "Ready?" });
    await api("POST", `${path}:${message.conv_seq}/messages`, { content: "Checking." }, workspace.agent.token);
    await api("POST", `${path}/messages`, { content: `@${workspace.owner.handle} Please check.`, force: true }, workspace.agent.token);
    await database.db.transaction((tx) => startRun(tx, workspace));

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      // Exercise the widest count without sending another hundred messages.
      const inbox = await api<InboxResponse>("GET", "/api/inbox");
      const entries = inbox.entries.map((entry) => entry.conversation.target === `#${busy}`
        ? { ...entry, unread: 99, unread_capped: true } : entry);
      await page.route("**/api/inbox", (route) => route.fulfill({ json: { ...inbox, entries } }));
      await page.addInitScript("localStorage.setItem('pier.sidebarWidth', '200')");
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channel}`);
      const nav = page.getByRole("navigation", { name: "Conversations" });
      const current = nav.locator(`a[data-sidebar-open][href="#/c/${channel}"]`);
      const name = current.getByText(channel, { exact: true });
      await name.waitFor();
      expect((await nav.boundingBox())!.width).toBe(200);
      expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const jump = nav.getByRole("button", { name: "Jump to…" });
      const fill = await current.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor);
      expect(fill).not.toBe(await jump.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor));
      const row = nav.locator(`a[href="#/c/${busy}"]`);
      const badge = row.getByText("@ 99+", { exact: true });
      await badge.waitFor();
      await row.locator("[data-thread-mark]").waitFor();
      await row.getByRole("status").waitFor();
      const height = (await row.boundingBox())!.height;
      await row.hover();
      const pin = nav.getByRole("button", { name: `Pin #${busy}` });
      const count = (await badge.boundingBox())!;
      expect(count.x + count.width).toBeLessThanOrEqual((await pin.boundingBox())!.x);
      expect((await row.boundingBox())!.height).toBe(height);
      expect((await row.getByText(busy, { exact: true }).boundingBox())!.width).toBeGreaterThan(24);
    } finally {
      await context.close();
    }
  }, 60_000);
});
