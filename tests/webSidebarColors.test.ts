/**
 * The sidebar and the phone's list are the sky over the harbor (T-1539), and the phone's bottom bar is the water below it
 * (T-1695). Every word there keeps 4.5:1 against what is behind it in light and dark, and a list too long for the harbor
 * hides the picture, not the words.
 */
import { expect } from "vitest";

import { expectReadable, expectReadableOnPicture } from "./web/contrast.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Sidebar colors", () => {
  it("keeps every word readable on the sky, with a list longer than the sidebar", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    for (let i = 0; i < 20; i++) await api("POST", "/api/channels", { name: `berth-${i}`, private: false });
    await api("POST", "/api/conversations/%23berth-3/messages", { content: "The tide table is ready." }, workspace.agent.token);
    const desktop = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: "block" });
    try {
      const page = await desktop.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/berth-5`);
      const nav = page.getByRole("navigation", { name: "Conversations" });
      await nav.locator('a[href="#/c/berth-5"][data-sidebar-open]').waitFor();
      // No room for the harbor: no picture behind the rows, and the workspace icons are still on water.
      expect(await page.evaluate("getComputedStyle(document.querySelector('.sidebar-harbor'), '::after').content")).toBe("none");
      const water = "getComputedStyle(document.querySelector('.sidebar-wharf')).backgroundColor";
      const sky = "getComputedStyle(document.querySelector('nav[aria-label=Conversations]')).backgroundColor";
      expect(await page.evaluate(`${water} !== ${sky} && ${water} !== "rgba(0, 0, 0, 0)"`)).toBe(true);
      await expectReadable(page, 'nav[aria-label="Conversations"]', 25);
    } finally {
      await desktop.close();
    }
    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await phone.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/`);
      await page.locator('[data-mobile-row="channel"]').first().waitFor();
      await expectReadable(page, 'nav[aria-label="Conversations"]', 20);
      await expectReadable(page, "[data-mobile-bottom-nav]", 5);
      // The water grows with the phone, and the words do not: look at the pixels behind them on a narrow and a wide one.
      for (const width of [320, 390, 700]) {
        await page.setViewportSize({ width, height: 812 });
        await expectReadableOnPicture(page, "[data-mobile-bottom-nav]", 10);
      }
      const bar = page.locator("[data-mobile-bottom-nav]");
      expect((await bar.boundingBox())!.height).toBe(40);
      expect(await page.locator('[data-mobile-nav="channels"] [data-tab-indicator]').evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).backgroundImage)).toContain("water-sun-");
    } finally {
      await phone.close();
    }
  }, 60_000);
});
