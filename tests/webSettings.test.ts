import { expect } from "vitest";

import type { RunnersResponse, WakeDto } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Owner settings", () => {
  it("opens directly in Pixel Pier after a reload with a retired theme and follows the device color scheme", async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, colorScheme: "light", serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/settings`);
      await page.getByRole("heading", { name: "This device" }).waitFor();
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => localStorage.setItem("pier.theme", "letterpress"));
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // Watch from document creation so a brief switch before React renders also fails the test.
      await page.addInitScript(`
        new MutationObserver((records) => {
          if (records.some((record) => record.target === document.documentElement && record.oldValue !== null)) {
            throw new Error("The page changed its theme during startup.");
          }
        }).observe(document, { subtree: true, attributeFilter: ["data-theme"], attributeOldValue: true });
      `);
      await page.reload();
      await page.getByRole("heading", { name: "This device" }).waitFor();
      await page.locator(".pixel-wordmark").waitFor();
      expect(await page.locator("html").getAttribute("data-theme")).toBe("pixel-pier");
      expect(await page.getByRole("radiogroup", { name: "Theme" }).count()).toBe(0);
      const tint = page.locator('meta[name="theme-color"]');
      expect(await tint.getAttribute("content")).toBe("#f3f9fd");
      const background = () => page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--sidebar').trim()");
      expect(await background()).toBe("#e5f3fb");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(background).toBe("#0c1b31");
      expect(await tint.getAttribute("content")).toBe("#0c1c30");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps the chosen scheme offline on a phone and loads the Pixel Pier font on reconnect", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "light" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/settings`);
      await page.getByRole("heading", { name: "This device" }).waitFor();
      await page.getByRole("group", { name: "Appearance" }).getByRole("button", { name: "Dark" }).click();
      expect(await page.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#0c1c30");
      await page.evaluate("navigator.serviceWorker.ready.then(() => true)");
      await page.close();

      await context.setOffline(true);
      const draft = await context.newPage();
      await draft.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "domcontentloaded" });
      await draft.getByRole("button", { name: "Offline", exact: true }).waitFor();
      expect(await draft.evaluate("getComputedStyle(document.body).colorScheme")).toBe("dark");
      expect(await draft.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#0c1c30");
      const fontStatus = () => draft.evaluate(
        "document.fonts.ready.then(() => [...document.fonts].find(font => font.family === 'Inter')?.status)",
      );
      expect(await fontStatus()).toBe("unloaded");
      await context.setOffline(false);
      await draft.evaluate('window.dispatchEvent(new Event("online"))');
      await expect.poll(fontStatus, { timeout: 15_000 }).toBe("loaded");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("changes the time zone and chime together and saves, disables and resets a computer's idle timer", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: "UTC" });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const inFlight = new Set<unknown>();
    page.on("request", (request) => inFlight.add(request));
    page.on("requestfinished", (request) => inFlight.delete(request));
    page.on("requestfailed", (request) => inFlight.delete(request));
    // A read that waited for another of the same list starts as that one ends, so nothing in flight has to hold
    // across two frames of the page before it counts.
    const networkSettled = async (): Promise<void> => {
      for (;;) {
        await expect.poll(() => inFlight.size).toBe(0);
        await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
        if (inFlight.size === 0) return;
      }
    };
    try {
      await signIn(page);
      // The initial request for a session returns 401 before the sign-in form appears.
      page.on("console", (message) => {
        if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
      });
      await page.locator('nav[aria-label="Workspace tools"]').getByRole("link", { name: "Settings" }).click();
      await page.getByRole("heading", { name: "Settings" }).waitFor();
      expect(page.url()).toBe(`${server.url}/#/settings`);
      expect(await page.title()).toContain("Pier");
      expect(await page.locator("vite-error-overlay").count()).toBe(0);
      const zone = page.getByRole("button", { name: "Time zone" });
      await zone.click();
      await page.getByRole("option", { name: "Asia/Shanghai" }).click();
      const chime = page.getByRole("switch", { name: "Harbour chime" });
      await chime.click();
      expect(await chime.getAttribute("aria-checked")).toBe("true");

      const idle = page.getByRole("textbox", { name: /^Idle minutes on / });
      const save = page.getByRole("button", { name: "Save", exact: true });
      await idle.fill("10081");
      await page.getByRole("alert").filter({ hasText: "10080" }).waitFor();
      expect(await save.isDisabled()).toBe(true);
      for (const minutes of ["15", "0", ""]) {
        await idle.fill(minutes);
        const saved = page.waitForResponse((response) =>
          response.request().method() === "PATCH" && response.url().endsWith(`/api/runners/${workspace.runnerId}`),
        );
        // The server announces the change and the page reads its Runs and computers again. WebKit logs a fetch that a
        // reload cancels as a console error, so the reload waits for those reads to finish.
        const refreshed = page.waitForResponse((response) =>
          response.request().method() === "GET" && response.url().endsWith("/api/runs"),
        );
        await save.click();
        expect((await saved).status()).toBe(200);
        expect((await api<RunnersResponse>("GET", "/api/runners")).runners[0]?.idle_stop_minutes)
          .toBe(minutes === "" ? null : Number(minutes));
        await refreshed;
        await networkSettled();
        await page.reload({ waitUntil: "networkidle" });
        expect(await idle.inputValue()).toBe(minutes);
        expect(await save.isDisabled()).toBe(true);
      }
      expect(await zone.textContent()).toContain("Asia/Shanghai");
      expect(await chime.getAttribute("aria-checked")).toBe("true");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("opens Computers and the Manage sections from a phone", async ({
    web: { browser, signIn },
  }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.locator('nav[aria-label="Workspace"]').getByRole("button", { name: /^More\b/ }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      const links = page.getByRole("region", { name: "Manage" });
      for (const [link, section] of [["Agents", "agents"], ["Computers", "computers"], ["Channels", "channels"], ["Repeating wakes", "repeating-wakes"]] as const) {
        await links.getByRole("link", { name: new RegExp(`^${link}`) }).click();
        const target = page.locator(`#manage-${section}`);
        await target.waitFor();
        if (section === "computers") expect(new URL(page.url()).hash).toBe("#/computers");
        else await expect.poll(() => page.evaluate("document.activeElement.id")).toBe(`manage-${section}`);
        if (section === "channels") await page.locator("#manage-channels-body").waitFor();
        if (section === "repeating-wakes") expect(await target.textContent()).toContain("No repeating wakes");
        await page.goBack();
        await links.waitFor();
      }
    } finally {
      await context.close();
    }
  }, 45_000);
  it("lists repeating wakes by agent with the rule in local time, when next, where, and a confirmed Call off", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Publish the daily snapshot", home: channel });
    const now = Date.now();
    // 00:20 UTC tomorrow: 08:20 in Shanghai.
    const tomorrow = new Date(now + 86_400_000);
    const daily = new Date(Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate(), 0, 20)).toISOString();
    const wake = (number: number, agent: string, conversation: WakeDto["conversation"], due_at: string, every: string | null, reason: string): WakeDto => ({
      number,
      agent_handle: agent,
      conversation,
      due_at,
      reason,
      created_at: new Date(now - 60_000).toISOString(),
      every,
    });
    const wakes = [
      wake(31, "zed", { id: "c-ch", kind: "channel", name: workspace.channelName, target: channel }, new Date(now + 42 * 60_000 + 30_000).toISOString(), "6h", "Check CI on main."),
      wake(32, "amy", { id: "c-task", kind: "task", name: null, target: task.ref }, daily, "day@00:20", "Post the daily snapshot."),
      wake(33, "amy", { id: "c-ch", kind: "channel", name: workspace.channelName, target: channel }, new Date(now + 5 * 60_000).toISOString(), null, "Once only."),
    ];
    const cancelled: string[] = [];
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "Asia/Shanghai", serviceWorkers: "block" });
    try {
      await context.route("**/api/wakes", (route) => route.fulfill({ json: { wakes } }));
      await context.route("**/api/wakes/*/cancel", (route) => {
        cancelled.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: { wake: wakes[0] } });
      });
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/manage?section=repeating-wakes`);
      const section = page.locator("#manage-repeating-wakes");
      await section.locator("[data-wake-agent]").first().waitFor();
      expect(await section.locator("[data-wake-agent]").evaluateAll((groups) => groups.map((group) => group.getAttribute("data-wake-agent")))).toEqual(["amy", "zed"]);
      expect(await section.locator("li[data-wake]").count()).toBe(2);
      expect(await section.textContent()).toContain("Times are in Asia/Shanghai");

      const daily32 = section.locator('li[data-wake="32"]');
      expect(await daily32.textContent()).toContain("Every day at 08:20");
      await expect.poll(() => daily32.locator('[data-wake-place="task"]').textContent()).toBe(`${task.ref}Publish the daily snapshot`);
      const ci = section.locator('li[data-wake="31"]');
      expect(await ci.textContent()).toContain("Every 6 hours");
      expect(await ci.locator("time").textContent()).toMatch(/^in 4[12] min$/);

      await ci.getByRole("button", { name: /^Call off wake 31 of @zed/ }).click();
      expect(cancelled).toEqual([]);
      expect(await ci.textContent()).toContain(`@zed stops coming back to ${channel}.`);
      await ci.getByRole("button", { name: "Keep it" }).click();
      expect(cancelled).toEqual([]);
      await ci.getByRole("button", { name: /^Call off wake 31/ }).click();
      await ci.getByRole("button", { name: "Call it off" }).click();
      await expect.poll(() => cancelled).toEqual(["/api/wakes/31/cancel"]);
    } finally {
      await context.close();
    }
  }, 45_000);
});
