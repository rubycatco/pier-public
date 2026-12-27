/** The Day recap (`#/recap`, T-2175) in WebKit: which day it asks for, every hour of one, and a day with parts not kept. */
import { expect } from "vitest";

import type { RecapResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const DAY = "2027-03-10";
const MINUTE = 60_000;
const at = (minute: number) => new Date(Date.parse(`${DAY}T00:00:00Z`) + minute * MINUTE).toISOString();
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

const hour = (index: number) => ({ mean: index / 4, most: index, agents: 2, by_channel: [index / 8, index / 8] });

/** An invented day in UTC: a decision every third hour, a Task done every second, and a merge without a Task among them. */
function dayOf(day: string, agent: string): RecapResponse {
  return {
    day, time_zone: "UTC", since: at(0), until: at(1440), hours: HOURS.map((index) => at(index * 60)), channels: ["harbor"],
    jobs: {
      turns: 90, running_ms: 40 * 60 * MINUTE, mean: 2.9, peak: { jobs: 23, at: at(23 * 60 + 5) }, peak_agents: 2, by_hour: HOURS.map(hour),
      agents: [agent, "cove"].map((handle) => ({ handle, turns: 45, running_ms: 20 * 60 * MINUTE, by_hour: HOURS.map((index) => index * 2 * MINUTE) })),
      tasks: [1, 2, 3, 4, 5].map((n) => ({ ref: `T-${n}`, title: `Paint the pier, part ${n} of a title that is longer than a phone is wide`, running_ms: (6 - n) * 60 * MINUTE })),
      quiet: [], longest: { handle: agent, target: "T-1", ms: 256 * MINUTE, ended_at: at(700) }, partial: false,
    },
    tokens: { total: 5_200_000_000, cache_read: 5_000_000_000, partial: false, tasks: [], agents: [{ handle: agent, tokens: 3_500_000_000, usual_share: 0.44 }] },
    decisions: HOURS.filter((index) => index % 3 === 0).map((index) => ({
      at: at(index * 60 + 10), decision: index === 3 ? "declined" as const : "approved" as const, asked_by: agent, about: { target: "T-1", title: `May I merge it at ${index}?` }, channel: 0,
    })),
    done: HOURS.filter((index) => index % 2 === 0).map((index) => index === 6
      ? { at: at(index * 60), assignee: null, task: null, channel: null }
      : { at: at(index * 60 + 20), assignee: index === 4 ? null : agent, task: { ref: "T-2", title: `Done at ${index}` }, channel: null }),
    merged: [
      ...Array.from({ length: 6 }, (_, index) => ({ at: at(5 * 60 + index), pr: { repo: "harbor/pier", number: index + 1, url: `https://github.com/harbor/pier/pull/${index + 1}`, title: `Paint post ${index + 1}` }, task: { ref: "T-2", title: "Paint" }, channel: 0 })),
      { at: at(2 * 60), pr: { repo: "harbor/lamps", number: 9, url: "https://github.com/harbor/lamps/pull/9", title: null }, task: null, channel: null },
    ],
    calls: {
      between_agents: 120, by_people: 8, pairs: [{ a: agent, b: "cove", a_to_b: 40, b_to_a: 30, places: 12 }],
      callers: [{ handle: agent, calls: 40 }], called: [{ handle: "cove", calls: 40 }], called_by_people: [{ handle: agent, calls: 8 }],
    },
    waits: {
      reasons: [{ reason: "busy", messages: 20, median_ms: 5 * MINUTE, longest_ms: 107 * MINUTE, longest_target: "T-1" }],
      over_ten_minutes: [{ handle: "cove", elsewhere: 19, here: 3, longest_ms: 107 * MINUTE, longest_target: "T-1" }],
      hop_limited: { messages: 0, agents: [], example: null }, failed: { jobs: 2, agents: [{ handle: agent, jobs: 2 }] },
    },
  };
}

/** How much wider than its place anything in the page is that scrolls or could. */
const WIDER = `Math.max(...[document.documentElement, ...document.querySelectorAll("main, main *")]
  .filter((el) => el.tagName === "MAIN" || el.tagName === "HTML" || /auto|scroll/.test(getComputedStyle(el).overflowY)).map((el) => el.scrollWidth - el.clientWidth))`;
const inHour = (rows: readonly { readonly at: string }[], index: number) => rows.filter((row) => new Date(row.at).getUTCHours() === index).length;
const happened = '[role="region"][aria-label^="What happened"]';

describeWeb("Day recap", () => {
  it("opens yesterday, moves by a day and stops at today", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block", timezoneId: "UTC" });
    try {
      const page = await context.newPage();
      const asked: string[] = [];
      let refuse = false;
      await page.route("**/api/recap?*", (route) => {
        const query = new URL(route.request().url()).searchParams;
        asked.push(`${query.get("day")} ${query.get("tz")}`);
        return refuse
          ? route.fulfill({ status: 400, json: { error: { code: "BAD_REQUEST", message: "The day could not be read." } } })
          : route.fulfill({ json: dayOf(query.get("day")!, workspace.agent.handle) });
      });
      await signIn(page);
      const today = new Date().toISOString().slice(0, 10);
      const before = (days: number) => new Date(Date.parse(`${today}T12:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
      await page.locator('nav[aria-label="Workspace tools"]').getByRole("link", { name: "Day recap" }).click();
      const field = page.getByLabel("Day", { exact: true });
      await expect.poll(() => field.inputValue()).toBe(before(1));
      await page.getByRole("heading", { name: "Hour by hour" }).waitFor();

      await page.getByRole("button", { name: "Next day" }).click();
      await expect.poll(() => field.inputValue()).toBe(today);
      await page.getByText(/^So far, until /).waitFor();
      expect(await page.getByRole("button", { name: "Next day" }).isDisabled()).toBe(true);
      await page.goto(`${server.url}/#/recap?day=2027-01-02`);
      await expect.poll(() => field.inputValue()).toBe("2027-01-02" > today ? today : "2027-01-02");

      refuse = true;
      await page.goto(`${server.url}/#/recap?day=2026-12-01`);
      await page.getByRole("alert").getByText("The day could not be read.").waitFor();
      refuse = false;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByText("Tue, Dec 1, 2026").waitFor();
      expect(asked.slice(0, 2)).toEqual([`${before(1)} UTC`, `${today} UTC`]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("lists what happened in each hour, a merge without a Task too, by pointer and by keys", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block", timezoneId: "UTC" });
    try {
      const page = await context.newPage();
      const day = dayOf(DAY, workspace.agent.handle);
      await page.route("**/api/recap?*", (route) => route.fulfill({ json: day }));
      await signIn(page);
      await page.goto(`${server.url}/#/recap?day=2026-12-26`);
      const lane = page.getByRole("group", { name: "Tasks done by hour" });
      await lane.waitFor();
      const region = page.locator(happened);
      for (const index of HOURS) {
        await lane.locator(`[data-column="${index}"]`).click();
        await expect.poll(() => region.getAttribute("aria-label")).toContain(`${String(index).padStart(2, "0")}:00–`);
        expect((await region.locator("h4").allInnerTexts()).map((text) => /\d+$/.exec(text)?.[0])).toEqual(
          [day.decisions, day.done, day.merged!].map((rows) => String(inHour(rows, index))),
        );
        expect(await region.getByText("1 in conversations you cannot open.").count()).toBe(index === 6 ? 1 : 0);
      }
      expect(await page.locator('[data-column="23"][aria-pressed="true"]').count()).toBe(4);
      await lane.locator('[data-column="23"]').click();
      expect(await region.count()).toBe(0);

      await lane.locator('[data-column="4"]').focus();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      await region.getByRole("button", { name: "Show 2 more" }).click();
      expect(await region.getByRole("link", { name: /^Paint post/ }).count()).toBe(6);
      expect(await page.evaluate(WIDER)).toBeLessThanOrEqual(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("leaves out on a phone what was not kept for the day, and says so", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, serviceWorkers: "block", timezoneId: "UTC" });
    try {
      const page = await context.newPage();
      await page.route("**/api/recap?*", (route) => {
        const day = dayOf(DAY, workspace.agent.handle);
        const whole = new URL(route.request().url()).searchParams.get("day") === "2026-12-26";
        return route.fulfill({ json: whole ? { ...day, day: "2026-12-26" } : { ...day, day: "2026-12-10", channels: [], jobs: null, merged: null, calls: null, waits: null } });
      });
      await signIn(page);
      await page.goto(`${server.url}/#/recap?day=2026-12-26`);
      const byTask = page.getByRole("region", { name: "Who ran the longest" });
      await byTask.getByRole("button", { name: "Show 2 more" }).tap();
      expect(await byTask.getByText("part 5 of").isVisible()).toBe(true);
      await page.getByRole("region", { name: "Worth a look" }).getByText("22 messages to").waitFor();
      await page.getByText("2 runs failed.").waitFor();
      expect(await page.evaluate(WIDER)).toBeLessThanOrEqual(0);

      await page.goto(`${server.url}/#/recap?day=2026-12-10`);
      await page.getByText("Not on record for this day: jobs and their running time, ").waitFor();
      expect(await page.locator("main h2").allInnerTexts()).toEqual(["Thu, Dec 10, 2026", "Worth a look", "Hour by hour", "Who used the most tokens", "What you decided"]);
      expect(await page.getByText("Not on record", { exact: true }).count()).toBe(3);
      await page.getByRole("group", { name: "Tasks done by hour" }).locator('[data-column="4"]').tap();
      expect(await page.locator(happened).locator("h4").count()).toBe(2);
      expect(await page.evaluate(WIDER)).toBeLessThanOrEqual(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
