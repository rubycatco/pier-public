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
      // The rail is water from the horizon down.
      const water = () => page.locator(".sidebar-rail > :last-child").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor);
      expect(await choice("System").getAttribute("aria-pressed")).toBe("true");
      await expect.poll(water).toBe("rgb(39, 35, 90)");
      await choice("Dark").click();
      expect(await scheme()).toBe("dark");
      expect(await water()).toBe("rgb(16, 15, 43)");
      expect(await page.locator(".sidebar-harbor").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el, "::after").backgroundImage)).toContain("dusk-side-dark");
      await page.getByRole("button", { name: "Time zone" }).click();
      const field = page.getByRole("searchbox", { name: "Search time zones" });
      expect(await field.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).colorScheme)).toBe("dark");
      expect(await page.getByRole("dialog").evaluate((el) =>
        el.ownerDocument.defaultView?.getComputedStyle(el).backgroundColor)).toBe("rgb(18, 16, 13)");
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
      await expect.poll(water).toBe("rgb(39, 35, 90)");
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

  it("loads the wide harbor only for sign-in, and paints the words into the harbor of an empty Decisions page", async ({
    web: { browser, server, signInThroughForm, workspace },
  }) => {
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
    try {
      const login = await context.newPage();
      const scene = login.waitForRequest(/\/assets\/dusk-wide-/);
      await signInThroughForm(login);
      expect((await scene).url()).toContain("dusk-wide-light");

      const page = await context.newPage();
      const pictures: string[] = [];
      page.on("request", (request) => { if (/\/assets\/(dusk-wide|harbor-sprites)-/.test(request.url())) pictures.push(request.url()); });
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const harbor = page.locator(".sidebar-harbor");
      const side = () => harbor.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el, "::after").content);
      await expect.poll(side).not.toBe("none");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(() => page.locator("html").getAttribute("data-scheme")).toBe("dark");
      expect(pictures).toEqual([]);

      await page.goto(`${server.url}/#/board?view=decisions`);
      const clear = page.locator('[data-all-clear="hero"]');
      await expect.poll(() => clear.getAttribute("data-words")).toBe("painted");
      expect(pictures).toEqual([expect.stringContaining("harbor-sprites")]);
      expect(await side()).toBe("none");
      expect(await clear.textContent()).toBe("All clear. Nothing waits on you.");

      // The letters and the sun are the only pixels with full red. Together they stand in the middle, whole, at any size.
      const offCenter = async () => {
        const { x, width } = (await clear.boundingBox())!;
        const line = (await clear.locator("span").boundingBox())!;
        const [left, right, across] = (await page.evaluate(`(() => {
          const canvas = document.querySelector('[data-all-clear="hero"] canvas');
          const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
          const grain = canvas.getBoundingClientRect().width / canvas.width;
          let left = canvas.width, right = 0;
          for (let i = 0; i < data.length; i += 4) if (data[i] === 255 && data[i + 1] >= 180) {
            left = Math.min(left, i / 4 % canvas.width);
            right = Math.max(right, i / 4 % canvas.width + 1);
          }
          return [left * grain, right * grain, canvas.width * grain];
        })()`)) as [number, number, number];
        if (Math.abs(across - width) > 6) return `the picture is ${across} wide in ${width}`;
        if (left <= 0 || right >= width || right - left < width * 0.3) return `words from ${left} to ${right} in ${width}`;
        if (line.x < x || line.x + line.width > x + width) return "the line of text is cut off";
        return Math.abs((left + right) / 2 - width / 2) < width * 0.03 ? "centered" : `centered on ${(left + right) / 2} in ${width}`;
      };
      for (const [width, height] of [[1440, 900], [2200, 800], [568, 320], [375, 812]] as const) {
        await page.setViewportSize({ width, height });
        await expect.poll(offCenter, { message: `${width} × ${height}` }).toBe("centered");
      }

      // Side by side, the Board can be as narrow as a phone.
      await page.evaluate("localStorage.setItem('pier.sidePaneWidth', '2000')");
      await page.goto("about:blank");
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto(`${server.url}/#/board?view=decisions&pane=${encodeURIComponent(`/c/${workspace.channelName}`)}`);
      await page.getByRole("button", { name: "Show side by side" }).click();
      await expect.poll(async () => (await clear.boundingBox())!.width).toBeLessThan(330);
      for (const height of [768, 430]) {
        await page.setViewportSize({ width: 1024, height });
        await expect.poll(offCenter, { message: `beside a pane, ${height} high` }).toBe("centered");
      }
    } finally {
      await context.close();
    }
  }, 45_000);

  it("says All clear in plain words where the picture cannot be painted", async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      // Nor does it wait for the code that shows a request, as the header is already without a ground of its own.
      await page.route(/\/assets\/(harbor-sprites|BoardDecisions)-/, (route) => route.abort());
      await signIn(page);
      await page.goto(`${server.url}/#/board?view=decisions`);
      const clear = page.locator('[data-all-clear="hero"]');
      await expect.poll(() => clear.getAttribute("data-words")).toBe("plain");
      const words = clear.locator("strong");
      expect(await words.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).opacity)).toBe("1");
      const [pane, box] = [(await clear.boundingBox())!, (await words.boundingBox())!];
      expect(Math.abs(box.x + box.width / 2 - pane.x - pane.width / 2)).toBeLessThan(2);
      expect(box.y).toBeGreaterThan(pane.y);
      expect(box.y + box.height).toBeLessThan(pane.y + pane.height);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("lowers the sun behind the header of Decisions with every answer, and has one calm sky over every other page", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { owner, agent } = workspace;
    const refs: string[] = [];
    for (const title of ["First request", "Second request"]) {
      const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title, home: `#${workspace.channelName}`, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_for: owner.handle, waiting_on: "answer", waiting_note: "Which one?" }, agent.token);
      refs.push(task.ref);
    }
    const cancel = (ref: string) => api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      const header = page.locator("main header").filter({ hasText: "Decisions" });
      const strips = page.locator(".sky-strip[data-sky]");
      const boxes = () => strips.evaluateAll((all) => all.map((each) => each.getBoundingClientRect().toJSON() as { left: number; right: number; bottom: number }));
      await header.getByRole("button", { name: "Decisions" }).waitFor();
      // One horizon over the whole window: the sidebar's part and the header's meet, and end on one line.
      await expect.poll(() => strips.count()).toBe(2);
      const [side, top] = (await boxes()).toSorted((a, b) => a.left - b.left);
      expect([side!.left, side!.right, side!.bottom]).toEqual([0, top!.left, top!.bottom]);
      expect(top!.right).toBe(1440);
      const plain = (await header.boundingBox())!.height;
      await header.getByRole("button", { name: "Decisions" }).click();
      const sky = header.locator(".sky-strip canvas");
      const sun = async () => (JSON.parse((await sky.getAttribute("data-painted"))!.split("] ")[0]! + "]") as [{ sun?: { x: number; y: number } }])[0].sun!;
      await expect.poll(sun).toBeDefined();
      const two = await sun();
      expect((await header.boundingBox())!.height).toBe(plain);

      await cancel(refs[1]!);
      await expect.poll(async () => (await sun()).y).toBeGreaterThan(two.y);
      expect((await sun()).x).toBeGreaterThan(two.x);
      const filters = page.locator("#board-filters");
      expect(await filters.isVisible()).toBe(true);

      await cancel(refs[0]!);
      const clear = page.locator('[data-all-clear="hero"]');
      await expect.poll(() => clear.getAttribute("data-words")).toBe("painted");
      expect((await clear.boundingBox())!.y).toBe((await header.boundingBox())!.y);
      expect(await filters.isVisible()).toBe(false);
      // That picture has a sky of its own, and the sidebar beside it goes back to paper.
      expect(await strips.count()).toBe(0);
      const line = (await clear.locator("span").boundingBox())!;
      const under = (await header.boundingBox())!;
      expect(line.y).toBeGreaterThan(under.y + under.height);
      // The header's buttons lie over the picture and still work.
      await header.getByRole("button", { name: "Overview" }).click();
      await clear.waitFor({ state: "detached" });
      expect((await header.boundingBox())!.height).toBe(plain);
      await expect.poll(() => strips.count()).toBe(2);

      // Every page but the Board has the picture a channel has, and the sidebar keeps it while the next page loads.
      const go = (hash: string) => page.evaluate(`location.hash = ${JSON.stringify(hash)}`);
      const pictures = () => strips.locator("canvas").evaluateAll((all) => all.map((canvas) => canvas.dataset["painted"]));
      await go(`#/c/${workspace.channelName}`);
      await expect.poll(async () => (await pictures()).filter((picture) => picture?.includes('"time":"calm"')).length).toBe(2);
      const calm = await pictures();
      await page.evaluate(`{
        const sky = document.querySelector("nav .sky-strip");
        new MutationObserver(() => { if (!sky.hasAttribute("data-sky")) document.body.dataset.skyLost += location.hash; }).observe(sky, { attributes: true });
        document.body.dataset.skyLost = "";
      }`);
      const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Star chart", content: "North is up." });
      for (const [hash, title] of [
        [`#/dm/${agent.handle}`, agent.handle], [`#/t/${refs[0]}`, refs[0]], [`#/d/${doc.ref}`, "Star chart"], ["#/docs", "Docs"],
        ["#/threads", "Threads"], ["#/activity", "Activity"], ["#/saved", "Saved"], ["#/runs", "Runs"], ["#/search", "Search"],
        ["#/settings", "Settings"], ["#/usage", "Token usage"], ["#/recap", "Day recap"], ["#/scheduled", "Scheduled"], ["#/computers", "Computers"], ["#/manage", "Manage"],
      ] as const) {
        await go(hash);
        await page.locator("main header h1").filter({ hasText: title! }).waitFor();
        await expect.poll(pictures, { message: hash }).toEqual(calm);
      }
      expect(await page.locator("body").getAttribute("data-sky-lost")).toBe("");
      // A header in two lines would have none.
      await page.setViewportSize({ width: 768, height: 900 });
      await expect.poll(async () => (await pictures()).length).toBe(2);
    } finally {
      await context.close();
      for (const ref of refs) await cancel(ref).catch(() => undefined);
    }
  }, 60_000);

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
