/**
 * End-to-end WebKit check of the search page (`#/search`, T-247): the sidebar's Search entry and `/` open it, typed
 * words land in the fragment, the Docs and the messages that hold every word are listed, each leads to its Doc or
 * its message, Back returns to the search, and a phone reaches it from the Channels list's filter. A message with
 * pictures shows them small, and neither a message nor a Doc shows its Markdown source (T-1521).
 */

import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

/** A 1×1 PNG. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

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

      // Safari can finish composition before it delivers the Escape that dismissed its candidate window.
      await page.evaluate(`(() => {
        const el = document.querySelector("[data-search-input]");
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        Object.defineProperty(escape, "keyCode", { value: 229 });
        el.dispatchEvent(escape);
      })()`);
      expect(await input.inputValue()).toBe("fly 部署");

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

  it("shows a found message's pictures small and its text without Markdown", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const picture = async (name: string): Promise<string> => {
      const response = await fetch(`${server.url}/api/attachments?${new URLSearchParams({ to: channel, name }).toString()}`, {
        method: "POST",
        headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "image/png" },
        body: new Uint8Array(PIXEL),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { attachment: { markdown: string } }).attachment.markdown;
    };
    const names = ["pier-day.png", "pier-dusk.png", "pier-fog.png", "lantern.png"];
    const pictures = await Promise.all(names.map(picture));
    const { message } = await api<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: `Drafts of the **cover**:\n\n| Day | Dusk |\n|---|---|\n| ${pictures[0]} | ${pictures[1]} |\n\n${pictures[2]}\n${pictures[3]}` },
    );
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/search?q=cover`, { waitUntil: "networkidle" });
      const row = page.locator(`[data-search-message="${channel}:${message.conv_seq}"]`);
      await row.getByText("Drafts of the cover: Day · Dusk", { exact: true }).waitFor();
      expect(await row.locator("mark").allInnerTexts()).toEqual(["cover"]);
      const shown = () => row.locator("img[src^='blob:']").evaluateAll((images) => images.map((image) => image.getAttribute("alt")));
      await expect.poll(shown).toEqual(names.slice(0, 3));
      expect(await row.locator("[data-search-images]").innerText()).toBe("+1");
      expect(await row.innerText()).not.toMatch(/\/api\/|\||\*/);
      // The three pictures and the count fit in the row, on a small phone too: the list would clip what does not.
      const fits = () => row.locator("[data-search-images]").evaluate((strip) => strip.scrollWidth <= strip.clientWidth);
      expect(await fits()).toBe(true);
      await page.setViewportSize({ width: 320, height: 640 });
      await expect.poll(fits).toBe(true);
      const widths = await row.locator("img").evaluateAll((images) => images.map((image) => image.getBoundingClientRect().width));
      expect(Math.min(...widths)).toBeGreaterThan(64);
      await page.setViewportSize({ width: 375, height: 812 });

      // A picture is found by its file name, which is marked, and comes first.
      await page.locator("[data-search-input]").fill("lantern");
      await expect.poll(() => row.locator("mark").allInnerTexts()).toEqual(["lantern"]);
      await expect.poll(shown).toEqual(["lantern.png", ...names.slice(0, 2)]);

      // The pictures are part of the row's link.
      await row.locator("img").first().click();
      await expect.poll(() => page.evaluate("location.hash")).toBe(`#/c/${workspace.channelName}?m=${message.conv_seq}`);
    } finally {
      await context.close();
    }
  }, 60_000);
});
