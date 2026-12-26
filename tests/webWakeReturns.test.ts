import { expect } from "vitest";

import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import type { MessageDto, WakeDto } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget, withMessage } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("an agent's wakes coming back again and again (T-629)", () => {
  it("fold into one row that a link to one of them unfolds, and that the reader can fold again", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { agent } = workspace;
    const target = `@${agent.handle}`;
    const path = `/api/conversations/${encodeURIComponent(target)}/messages`;
    const { message } = await api<{ message: MessageDto }>("POST", path, { content: "Look for a new release each half hour." });
    await database.db.transaction(async (tx) => {
      for (const wake of [12, 13, 12]) {
        await appendMessage(tx, {
          conversationId: message.conversation_id,
          senderId: agent.id,
          kind: "event",
          content: `is back, as it comes every 1 h (wake ${wake}): look for a new release${wake === 13 ? " and compare it" : ""}`,
          metadata: { wake, self_wake: true },
          wakeDepth: 1,
          countsUnread: false,
          breaksFreshness: false,
        });
      }
    });
    await api("GET", path);
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      // Messages 2 to 4 are the returns; the link names the second.
      await page.goto(`${server.url}/${withMessage(hashForTarget(target), 3)}`, { waitUntil: "networkidle" });
      const summary = page.getByRole("button", { name: /Came back 3 times · wakes 12, 13/ });
      await summary.waitFor();
      const linked = page.getByText("(wake 13): look for a new release and compare it");
      await linked.waitFor();
      expect(await summary.getAttribute("aria-expanded")).toBe("true");

      await summary.click();
      await expect.poll(async () => summary.getAttribute("aria-expanded")).toBe("false");
      expect(await linked.count()).toBe(0);
      await summary.click();
      await linked.waitFor();
    } finally {
      await context.close();
    }
  });
});

describeWeb("the Scheduled page (T-1904)", () => {
  it("shows every agent's wakes by day and on a calendar, filters by agent, and drops one called off from both", { timeout: 60_000 }, async ({ web }) => {
    const { browser, signIn, workspace } = web;
    const now = Date.parse("2026-12-25T10:00:00.000Z");
    const channel = `#${workspace.channelName}`;
    const local = { id: "c-ch", kind: "channel", name: workspace.channelName, target: channel } as const;
    const wake = (number: number, agent_handle: string, due_at: string, every: string | null, reason: string): WakeDto => ({
      number, agent_handle, conversation: local, due_at, every, reason, created_at: "2026-12-25T09:00:00.000Z",
    });
    const mine = workspace.agent.handle;
    let wakes = [
      wake(41, "wren", "2026-12-25T09:58:00.000Z", null, "Read the build log."),
      wake(42, "wren", "2026-12-25T12:00:00.000Z", "6h", "Look for a new release."),
      // Half past midnight of the next day in Shanghai.
      wake(43, mine, "2026-12-25T16:30:00.000Z", "day@16:30", "Post the merge list."),
      wake(44, mine, "2027-01-02T03:00:00.000Z", null, "Judge the trial."),
    ];
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "Asia/Shanghai", serviceWorkers: "block" });
    try {
      let failing = true;
      await context.route("**/api/wakes", (route) =>
        failing ? route.fulfill({ status: 400, json: { error: { code: "BAD_REQUEST", message: "Not now." } } }) : route.fulfill({ json: { wakes } }));
      await context.route("**/api/wakes/*/cancel", (route) => {
        const number = Number(/(\d+)\/cancel$/.exec(route.request().url())?.[1]);
        const called = wakes.find((each) => each.number === number);
        wakes = wakes.filter((each) => each !== called);
        return route.fulfill({ json: { wake: called } });
      });
      const page = await context.newPage();
      await page.clock.setFixedTime(now);
      await signIn(page);
      await page.getByRole("link", { name: "Scheduled", exact: true }).click();
      const main = page.locator("main");
      await main.getByRole("alert").waitFor();
      failing = false;
      await main.getByRole("button", { name: "Try again" }).click();

      const days = () => main.locator("[data-scheduled-day]").evaluateAll((sections) =>
        sections.map((section) => [section.getAttribute("aria-label"), ...[...section.querySelectorAll("[data-wake]")].map((row) => row.getAttribute("data-wake"))]));
      await expect.poll(days).toEqual([["Due now", "41"], ["Today, Fri, Dec 25", "42"], ["Tomorrow, Sat, Dec 26", "43"], ["Sat, Jan 2", "44"]]);
      expect(await main.locator('[data-wake="43"]').textContent()).toContain("Every day at 00:30");

      // The view is a link and the agent a choice; both are in the address, and a reload keeps them.
      await main.getByRole("link", { name: "Calendar" }).click();
      const day = (key: string) => main.locator(`[data-calendar-day="${key}"] [data-calendar-wake]`).evaluateAll((items) => items.map((item) => item.getAttribute("data-calendar-wake")));
      await expect.poll(() => day("2026-12-25")).toEqual(["41"]);
      expect(await day("2026-12-26")).toEqual(["43"]);
      expect(await day("2026-12-31")).toEqual(["43"]);
      expect(await main.getByRole("region", { name: "Intervals under 24 hours" }).getByRole("button").textContent()).toContain("next 20:00");
      await main.getByRole("combobox", { name: "Agent" }).click();
      await page.getByRole("option", { name: "wren (2)" }).click();
      await expect.poll(() => main.getByText("No other wakes", { exact: true }).count()).toBe(6);
      await main.getByRole("combobox", { name: "Agent" }).click();
      await page.getByRole("option", { name: `${mine} (2)` }).click();
      await main.getByRole("button", { name: "Later 7 days" }).click();
      await expect.poll(() => day("2027-01-02")).toEqual(["43", "44"]);
      expect(new URL(page.url()).hash).toBe(`#/scheduled?view=calendar&agent=${mine}&from=2027-01-01`);
      await page.reload();
      await expect.poll(() => day("2027-01-02")).toEqual(["43", "44"]);

      // Opened and called off with the keyboard alone, it leaves the calendar and then the list.
      await main.locator('[data-calendar-day="2027-01-02"] [data-calendar-wake="43"]').press("Enter");
      const dialog = page.getByRole("dialog");
      await dialog.getByText("next Sat, Dec 26, 00:30").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await expect.poll(() => page.evaluate("document.activeElement.dataset.calendarWake")).toBe("43");
      await page.keyboard.press("Enter");
      await dialog.getByRole("button", { name: /^Call off wake 43/ }).press("Enter");
      // Opened from one day, it says that it is not only that day's.
      expect(await dialog.textContent()).toContain("This cancels all future occurrences of this wake.");
      await dialog.getByRole("button", { name: "Call it off" }).press("Enter");
      await dialog.waitFor({ state: "detached" });
      await expect.poll(() => day("2027-01-02")).toEqual(["44"]);
      expect(await main.getByText("Nothing", { exact: true }).count()).toBe(6);
      await main.getByRole("link", { name: "List" }).click();
      await expect.poll(days).toEqual([["Sat, Jan 2", "44"]]);
      const once = main.locator('[data-wake="44"]');
      await once.getByRole("button", { name: /^Call off wake 44/ }).click();
      expect(await once.textContent()).toContain(`Only the agent can set this wake for ${channel} again.`);
      expect(await once.textContent()).not.toContain("all future occurrences");
      await once.getByRole("button", { name: "Keep it" }).click();

      // One under the other on a phone, with nothing to scroll sideways.
      await page.setViewportSize({ width: 375, height: 812 });
      for (const view of ["Calendar", "List"]) {
        await main.getByRole("link", { name: view }).click();
        expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(375);
        expect(await main.locator(".overflow-y-auto").first().evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      }
      wakes = [];
      await page.reload();
      await main.getByText("has nothing scheduled").waitFor();
      await main.getByRole("link", { name: "Show all agents" }).click();
      await main.getByText("Nothing is scheduled.").waitFor();
    } finally {
      await context.close();
    }
  });
});
