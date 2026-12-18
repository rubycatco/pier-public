/**
 * End-to-end WebKit check of the search page (`#/search`, T-247): the sidebar's Search entry and `/` open it, typed
 * words land in the fragment, the Docs and the messages that hold every word are listed, each leads to its Doc or
 * its message, Back returns to the search, and a phone reaches it from the Channels list's filter.
 */

import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Search in WebKit", () => {
  it("finds messages and Docs, links to each, and keeps the search in the URL", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Runbook for the harbour",
      content: "# Steps\n\nFirst check the tide.\n\nThen fly 部署 the release.",
      home: channel,
    });
    const { message } = await api<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: "Shall we fly 部署 tonight?" },
    );

    const wide = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await wide.newPage();
    const mobile = await phone.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });

      // `/` outside a text field opens the page with its field focused.
      await page.keyboard.press("/");
      await page.waitForFunction('location.hash === "#/search"');
      const input = page.locator("[data-search-input]");
      await expect.poll(() => page.evaluate('document.activeElement?.hasAttribute("data-search-input") === true')).toBe(true);
      expect(await page.locator('nav[aria-label="Conversations"] a[href="#/search"]').getAttribute("aria-current")).toBe("page");
      await page.getByText("Type words to find").waitFor();

      // Typing runs the search and keeps it in the fragment.
      await input.fill("fly 部署");
      await page.locator(`[data-search-doc="${doc.ref}"]`).waitFor();
      const messageRow = page.locator(`[data-search-message="${channel}:${message.conv_seq}"]`);
      await messageRow.waitFor();
      expect(decodeURIComponent(String(await page.evaluate("location.hash")))).toBe("#/search?q=fly 部署");
      expect(await page.locator(`[data-search-doc="${doc.ref}"]`).innerText()).toContain("Then fly 部署 the release.");
      expect(await messageRow.innerText()).toContain(`@${workspace.owner.handle}`);
      expect(await messageRow.locator("mark").allInnerTexts()).toEqual(["fly", "部署"]);

      // The order is in the fragment too.
      await page.getByRole("button", { name: "Newest" }).click();
      await page.waitForFunction('location.hash.endsWith("&sort=newest")');
      expect(await page.getByRole("button", { name: "Newest" }).getAttribute("aria-pressed")).toBe("true");

      // A message opens in its conversation; Back returns to the search as it was.
      await messageRow.click();
      await page.waitForFunction(`location.hash.endsWith("?m=${message.conv_seq}")`);
      expect(await page.evaluate("location.hash")).toBe(`#/c/${workspace.channelName}?m=${message.conv_seq}`);
      await page.goBack();
      await page.locator(`[data-search-doc="${doc.ref}"]`).waitFor();
      expect(await input.inputValue()).toBe("fly 部署");

      // A Doc opens on its page.
      await page.locator(`[data-search-doc="${doc.ref}"]`).click();
      await page.waitForFunction(`location.hash === "#/d/${doc.ref}"`);

      // Words nothing holds.
      await page.goto(`${server.url}/#/search?q=nowhere-to-be-found`, { waitUntil: "networkidle" });
      await page.getByText("Nothing matches.").waitFor();

      // The scene below the notice yields to the search controls when the viewport gets shorter.
      const scene = page.locator(".pixel-dive");
      const hasScene = () => scene.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el, "::after").backgroundImage !== "none");
      expect(await hasScene()).toBe(true);
      await page.setViewportSize({ width: 1280, height: 240 });
      await expect.poll(hasScene).toBe(false);
      expect(await input.inputValue()).toBe("nowhere-to-be-found");

      // A phone reaches it from the Channels list's filter.
      await signIn(mobile);
      await mobile.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      await mobile.getByRole("searchbox", { name: "Filter conversations" }).fill("tonight");
      await mobile.locator("[data-mobile-search-link]").click();
      await mobile.locator(`[data-search-message="${channel}:${message.conv_seq}"]`).waitFor();
      expect(await mobile.evaluate("location.hash")).toBe("#/search?q=tonight");
    } finally {
      await wide.close();
      await phone.close();
    }
  }, 60_000);
});
