/** The Board's Overview holds still while its reader scrolls it, though Tasks move on it meanwhile (T-1916). */

import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// It makes a channel of a fixed name, and counts the groups there are.
const it = webTests({ ownPier: true });

interface Seen {
  /** Where on the screen the line the reader follows is. */
  readonly line: number;
  readonly scrolled: number;
  /** Whether the request that came meanwhile is in the list. */
  readonly there: boolean;
  readonly at: number;
}

describeWeb("Scrolling the Board (T-1916)", () => {
  it("moves with the reader alone, and shows what changed above them once they stop", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const make = (title: string, assignee?: string) => api<TaskResponse>("POST", "/api/tasks", { title, home: `#${workspace.channelName}`, assignee });
    for (let n = 1; n <= 30; n++) await make(`Coil rope ${n}`);
    // As wide as a phone. WebKit turns no wheel in Playwright's mobile mode.
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 700 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      const desk = page.locator("[data-board-desk]");
      const followed = page.locator(".overview-line").nth(16);
      await followed.waitFor();
      await desk.evaluate((view) => { view.scrollTop = 500; });
      await page.waitForTimeout(400);
      await followed.evaluate((line) => {
        const view = line.closest("[data-board-desk]")!;
        const seen: Seen[] = [];
        Object.assign(globalThis, { seen });
        const look = () => {
          seen.push({ line: line.getBoundingClientRect().top, scrolled: view.scrollTop, there: view.querySelector('[data-desk-section="requests"] .overview-line') !== null, at: performance.now() });
          line.ownerDocument.defaultView!.requestAnimationFrame(look);
        };
        look();
      });
      const seen = () => page.evaluate(() => (globalThis as unknown as { seen: Seen[] }).seen);
      await desk.hover();
      const turn = async (times: number) => {
        for (let n = 0; n < times; n++) {
          await page.mouse.wheel(0, 6);
          await page.waitForTimeout(16);
        }
      };
      await turn(10);
      const ask = async () => {
        const { task } = await make("Paint the quay", workspace.agent.handle);
        await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
        await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "answer", waiting_note: "Which color?" }, workspace.agent.token);
        // The header is not held: it says that the page knows of the request, while the list does not show it yet.
        await page.getByRole("button", { name: /^Decisions.*1/ }).waitFor({ timeout: 10_000 });
      };
      const asking = { over: false };
      const asked = ask().finally(() => { asking.over = true; });
      while (!asking.over) await turn(4);
      await asked;
      await turn(10);

      await expect.poll(async () => (await seen()).at(-1)!.there).toBe(true);
      await page.waitForTimeout(300);
      const all = await seen();
      // A turn of the wheel is 6px, and a line of the list is much higher than this.
      expect(Math.max(...all.slice(1).map(({ line }, n) => Math.abs(line - all[n]!.line)))).toBeLessThan(40);
      // The request shows once the wheel has stood still, and what they look at stays, though the list grew above it.
      const came = all.findIndex(({ there }) => there);
      const [before, after] = [all[came - 1]!, all[came]!];
      expect(after.at - all.find(({ scrolled }) => scrolled === before.scrolled)!.at).toBeGreaterThan(150);
      expect(Math.abs(after.line - before.line)).toBeLessThanOrEqual(7);
      const inList = ({ line, scrolled }: Seen) => line + scrolled;
      expect(inList(all.at(-1)!)).toBeGreaterThan(inList(all[0]!) + 30);
    } finally {
      await context.close();
    }
  });

  it("keeps the lines in view in place when they are drawn anew under a second channel, and near the end of the list", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    await api("POST", "/api/channels", { name: "harbour-lights", private: false });
    const make = async (title: string, home = `#${workspace.channelName}`) => (await api<TaskResponse>("POST", "/api/tasks", { title, home })).task.ref;
    const cancel = (ref: string) => api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 700 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      for (let n = 1; n <= 30; n++) await make(`Coil rope ${n}`);
      const newest = await make("The newest rope");
      await page.goto(`${server.url}/#/board`);
      const desk = page.locator("[data-board-desk]");
      const card = (ref: string) => desk.locator(`[data-task-card="${ref}"]`);
      await card(newest).waitFor();
      const top = async (ref: string) => (await card(ref).boundingBox())!.y;
      /** Scrolls until `left` is left below, changes the Board, and tells how far a line in the middle of the screen has moved. */
      const moved = async (left: number, change: () => Promise<unknown>, shows: () => Promise<boolean>) => {
        await desk.evaluate((view, rest) => { view.scrollTop = view.scrollHeight - view.clientHeight - rest; }, left);
        await page.waitForTimeout(400);
        const ref = await desk.evaluate((view) => [...view.querySelectorAll("[data-task-card]")].find((each) => each.getBoundingClientRect().top > 300)!.getAttribute("data-task-card")!);
        const before = await top(ref);
        await change();
        await expect.poll(shows).toBe(true);
        return Math.abs((await top(ref)) - before);
      };
      let other = "";
      const groups = desk.locator("[data-home-group]");
      expect(await groups.count()).toBe(0);
      expect(await moved(700, async () => { other = await make("Light the lamp", "#harbour-lights"); }, async () => (await groups.count()) === 2)).toBeLessThanOrEqual(1);
      expect(await moved(700, () => cancel(other), async () => (await groups.count()) === 0)).toBeLessThanOrEqual(1);
      // The list ends before where they were, so the browser scrolls back a part of it by itself.
      expect(await moved(45, () => cancel(newest), async () => (await card(newest).count()) === 0)).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  });
});
