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
      const water = () => page.locator(".sidebar-rail").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor);
      expect(await choice("System").getAttribute("aria-pressed")).toBe("true");
      expect(await water()).toBe("rgb(39, 35, 90)");
      await choice("Dark").click();
      expect(await scheme()).toBe("dark");
      expect(await water()).toBe("rgb(16, 15, 43)");
      expect(await page.locator(".sidebar-harbor").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el, "::after").backgroundImage)).toContain("dusk-side-dark");
      await page.getByRole("button", { name: "Time zone" }).click();
      const field = page.getByRole("searchbox", { name: "Search time zones" });
      expect(await field.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).colorScheme)).toBe("dark");
      expect(await page.getByRole("dialog").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor)).toBe("rgb(43, 38, 32)");
      await page.keyboard.press("Escape");

      // Hold back the app entirely to inspect the head script's first paint.
      const first = await context.newPage();
      await first.route("**/assets/*.js", (route) => route.abort());
      await first.goto(`${server.url}/`);
      expect(await first.locator("#root").textContent()).toBe("");
      expect(await first.evaluate("getComputedStyle(document.body).colorScheme")).toBe("dark");
      expect(await first.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#12100d");
      await first.close();

      await page.emulateMedia({ colorScheme: "dark" });
      await choice("Light").click();
      expect(await scheme()).toBe("light");
      await page.reload();
      expect(await choice("Light").getAttribute("aria-pressed")).toBe("true");
      expect(await water()).toBe("rgb(39, 35, 90)");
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

  it("keeps the title fonts on headings and loads no Chinese font for a mixed Doc", async ({
    web: { api, browser, server, signIn },
  }) => {
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title: "Pier 23 发布计划",
      content: "## 手机 2\n\n普通段落与正文。检查 `id != 0`。\n\n```\nA -> B\n```\n",
    });
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, serviceWorkers: "block" });
    try {
      await signIn(await context.newPage());
      const page = await context.newPage();
      const fonts = new Set<string>();
      page.on("request", (request) => {
        if (request.resourceType() === "font") fonts.add(new URL(request.url()).pathname);
      });
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const heading = page.locator("[data-doc-masthead-title]");
      await heading.waitFor();
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      const type = (selector: string) => page.locator(selector).first().evaluate((node) =>
        node.ownerDocument.defaultView!.getComputedStyle(node).fontFamily);
      expect(await type("[data-doc-masthead-title]")).toMatch(/Young Serif.*Title Figures.*Songti SC/);
      expect(await type(".doc-prose h2")).toContain("Young Serif");
      expect(await type(".doc-prose p")).toContain("Pier Sans");
      expect(await type(".doc-prose p code")).toContain("Ioskeley Mono");
      expect(await type(".doc-prose pre code")).toContain("Ioskeley Mono");
      expect(await page.evaluate('Array.from(document.fonts, face => face.status === "loaded" ? face.family : "")'))
        .toEqual(expect.arrayContaining([expect.stringContaining("Young Serif"), expect.stringContaining("Title Figures"), expect.stringContaining("Ioskeley Mono")]));
      for (const path of fonts) expect(path).toMatch(/^\/assets\/(?:pier-sans-latin|ioskeley-mono-latin|young-serif-latin|noto-serif-sc-latin)-/);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps the sign-in button ready and takes the reader to what is missing", async ({ web: { browser, server } }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 568 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const asked: string[] = [];
      page.on("request", (request) => { if (request.method() === "POST") asked.push(request.url()); });
      await page.goto(server.url);
      const button = page.getByRole("button", { name: "Sign in", exact: true });
      await button.click();
      const focused = () => page.evaluate("document.activeElement.id");
      expect(await focused()).toBe("handle");
      await page.getByLabel("Handle").fill("  ");
      await page.getByLabel("Password").fill("secret");
      await button.click();
      expect(await focused()).toBe("handle");
      await page.getByLabel("Handle").fill("owner");
      await page.getByLabel("Password").fill("");
      await button.click();
      expect(await focused()).toBe("password");
      expect(asked).toEqual([]);
      expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("loads the wide harbor only for sign-in and an empty Decisions page", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
    try {
      const login = await context.newPage();
      const wide = /\/assets\/dusk-wide-/;
      const scene = login.waitForRequest(wide);
      await signIn(login);
      expect((await scene).url()).toContain("dusk-wide-light");

      const page = await context.newPage();
      const pictures: string[] = [];
      page.on("request", (request) => { if (wide.test(request.url())) pictures.push(request.url()); });
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const harbor = page.locator(".sidebar-harbor");
      const side = () => harbor.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el, "::after").content);
      await expect.poll(side).not.toBe("none");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(() => page.locator("html").getAttribute("data-scheme")).toBe("dark");
      expect(pictures).toEqual([]);

      await page.goto(`${server.url}/#/board?view=decisions`);
      await page.locator('[data-all-clear="hero"]').waitFor();
      await expect.poll(() => pictures).toEqual([expect.stringContaining("dusk-wide-dark")]);
      expect(await side()).toBe("none");

      // Low and very wide windows leave no sky over the sun: the sentence moves beside the figures.
      const desk = page.locator("[data-board-desk]");
      const beside = async () => {
        const [pane, words] = [(await desk.boundingBox())!, (await page.locator("[data-all-clear] p").boundingBox())!];
        return words.x >= pane.x && words.x + words.width / 2 < pane.x + pane.width * 0.4;
      };
      for (const [width, height, moved] of [[1440, 900, false], [2200, 800, true], [568, 320, true]] as const) {
        await page.setViewportSize({ width, height });
        await expect.poll(beside).toBe(moved);
      }

      // Side by side, the Board can be as narrow as a phone. The page hides its sideways overflow, so measure the words.
      await page.evaluate("localStorage.setItem('pier.sidePaneWidth', '2000')");
      await page.goto("about:blank");
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto(`${server.url}/#/board?view=decisions&pane=${encodeURIComponent(`/c/${workspace.channelName}`)}`);
      await page.getByRole("button", { name: "Show side by side" }).click();
      await expect.poll(async () => (await desk.boundingBox())!.width).toBeLessThan(330);
      for (const height of [768, 690, 430]) {
        await page.setViewportSize({ width: 1024, height });
        const pane = (await desk.boundingBox())!;
        for (const words of await page.locator("[data-all-clear] p > *").all()) {
          const box = (await words.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(pane.x);
          expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width);
        }
      }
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
