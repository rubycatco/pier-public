import { expect } from "vitest";

import type { DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Device appearance", () => {
  it("fixes light or dark independently of the OS and restores automatic changes", async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/settings`);
      const control = page.getByRole("group", { name: "Appearance" });
      const choice = (name: string) => control.getByRole("button", { name });
      const scheme = () => page.evaluate("getComputedStyle(document.body).colorScheme");
      const water = () => page.locator(".sidebar-wharf").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el).getPropertyValue("--wharf-boat"));
      expect(await choice("System").getAttribute("aria-pressed")).toBe("true");
      expect(await water()).toContain("launch-day");
      await choice("Dark").click();
      expect(await scheme()).toBe("dark");
      expect(await water()).toContain("launch-night");
      expect(await page.locator(".sidebar-harbor").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el, "::after").backgroundImage)).toContain("harbor-night");
      await page.getByRole("button", { name: "Time zone" }).click();
      const field = page.getByRole("searchbox", { name: "Search time zones" });
      expect(await field.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).colorScheme)).toBe("dark");
      expect(await page.getByRole("dialog").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor)).toBe("rgb(30, 57, 85)");
      await page.keyboard.press("Escape");

      // Hold back the app entirely to inspect the head script's first paint.
      const first = await context.newPage();
      await first.route("**/assets/*.js", (route) => route.abort());
      await first.goto(`${server.url}/`);
      expect(await first.locator("#root").textContent()).toBe("");
      expect(await first.evaluate("getComputedStyle(document.body).colorScheme")).toBe("dark");
      expect(await first.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#0c1c30");
      await first.close();

      await page.emulateMedia({ colorScheme: "dark" });
      await choice("Light").click();
      expect(await scheme()).toBe("light");
      await page.reload();
      expect(await choice("Light").getAttribute("aria-pressed")).toBe("true");
      expect(await water()).toContain("launch-day");
      await choice("System").click();
      expect(await scheme()).toBe("dark");
      await page.emulateMedia({ colorScheme: "light" });
      await expect.poll(scheme).toBe("light");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(scheme).toBe("dark");
      await page.reload();
      expect(await choice("System").getAttribute("aria-pressed")).toBe("true");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("updates open Doc previews and diagrams when another tab changes appearance", async ({
    web: { api, browser, server, signIn },
  }) => {
    const content = ["# Preview", "", "```html", "<p>Sample</p>", "```", "", "```mermaid", "flowchart LR", "  Plan --> Ship", "```"].join("\n");
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Preview", content });
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
    try {
      const settings = await context.newPage();
      await signIn(settings);
      await settings.goto(`${server.url}/#/settings`);
      const control = settings.getByRole("group", { name: "Appearance" });
      const reader = await context.newPage();
      await reader.goto(`${server.url}/#/d/${doc.ref}`);
      const html = reader.frameLocator("[data-html-block] iframe").locator("body");
      const diagram = reader.frameLocator('.diagram-frame[data-drawn="true"] iframe').locator("#diagram");
      const previewScheme = () => html.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).colorScheme);
      const paper = () => diagram.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).getPropertyValue("--pele-bg").trim());
      expect(await previewScheme()).toBe("light");
      expect(await paper()).toBe("#fff");
      await control.getByRole("button", { name: "Dark" }).click();
      await expect.poll(previewScheme).toBe("dark");
      await expect.poll(paper).toContain("oklch");
      await control.getByRole("button", { name: "System" }).click();
      await expect.poll(previewScheme).toBe("light");
      await expect.poll(paper).toBe("#fff");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps a choice in memory if the browser cannot write it", async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.evaluate(() => localStorage.setItem("pier.appearance", "unknown"));
      await page.goto(`${server.url}/#/settings`);
      const control = page.getByRole("group", { name: "Appearance" });
      expect(await control.getByRole("button", { name: "System" }).getAttribute("aria-pressed")).toBe("true");
      await page.evaluate(`
        Storage.prototype.setItem = () => { throw new DOMException("Storage full", "QuotaExceededError"); };
      `);
      await control.getByRole("button", { name: "Dark" }).click();
      expect(await page.locator("html").getAttribute("data-scheme")).toBe("dark");
      expect(await page.evaluate(() => localStorage.getItem("pier.appearance"))).toBe("unknown");
      await control.getByRole("button", { name: "System" }).click();
      expect(await page.locator("html").getAttribute("data-scheme")).toBe("light");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("opens the sign-in page in the system scheme when the browser denies storage access", async ({
    web: { browser, server },
  }) => {
    const context = await browser.newContext({ colorScheme: "dark", serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript(`
        Object.defineProperty(window, "localStorage", {
          get() { throw new DOMException("Storage disabled", "SecurityError"); }
        });
      `);
      await page.goto(server.url, { waitUntil: "networkidle" });
      expect(errors).toEqual([]);
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      expect(await page.locator("input").first().evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).colorScheme)).toBe("dark");
    } finally {
      await context.close();
    }
  }, 45_000);
});
