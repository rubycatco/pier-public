import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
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
      await check(288);
      const composer = page.locator("main [data-composer-box] textarea").first();
      await composer.fill("Keep the draft.");
      await drag(200);
      await check(400);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await check(288);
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
      await check(288);
      await page.setViewportSize({ width: 1024, height: 768 });
      await check(256);
      await page.reload();
      await handle.waitFor();
      await check(256);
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
      await expect.poll(() => resize.getAttribute("aria-valuenow")).toBe("288");
      await expect.poll(panelFits).toBe(true);
      await page.setViewportSize({ width: 1024, height: 768 });
      await expect.poll(panelFits).toBe(true);
      await panel.getByRole("button", { name: "Show side by side" }).click();
      await expect.poll(() => panel.getAttribute("data-side-pane")).toBe("docked");
      await resize.press("ArrowRight");
      await expect.poll(() => resize.getAttribute("aria-valuenow")).toBe("264");
      await expect.poll(panelFits).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);
});
