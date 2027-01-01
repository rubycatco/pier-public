/** The Board's Overview holds still while its reader scrolls it, though Tasks move on it meanwhile (T-1916). */

import type { Page } from "playwright";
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

/** Once the page has read of `text`, whether it shows it or not. */
const hears = (page: Page, text: string) =>
  page.waitForResponse(async (response) => response.url().includes("/api/") && (await response.text().catch(() => "")).includes(text), { timeout: 10_000 });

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
        await known;
      };
      const known = hears(page, "Which color?");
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

  it("draws nothing of a phone's page while it is scrolled, and all that changed once it stops; a computer's goes on", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const make = (title: string) => api<TaskResponse>("POST", "/api/tasks", { title, home: `#${workspace.channelName}`, assignee: workspace.agent.handle });
    for (let n = 1; n <= 30; n++) await make(`Splice line ${n}`);
    for (const phone of [true, false]) {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: phone ? 390 : 1280, height: 700 } });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/board`);
        const desk = page.locator("[data-board-desk]");
        await page.locator(".overview-line").nth(16).waitFor();
        const decisions = page.getByRole("button", { name: /^Decisions/ });
        const before = await decisions.textContent();
        await page.waitForTimeout(400);
        // From within the page, so that a busy test machine does not make a pause that ends the scroll.
        await desk.evaluate((view) => {
          const { requestAnimationFrame, MutationObserver, document } = view.ownerDocument.defaultView!;
          const state = { changes: [] as string[], scrolls: true };
          Object.assign(globalThis, { state });
          let by = 2;
          const step = () => {
            if (!state.scrolls) return;
            if (view.scrollTop + view.clientHeight >= view.scrollHeight - 2) by = -2;
            if (view.scrollTop <= 2) by = 2;
            view.scrollTop += by;
            requestAnimationFrame(step);
          };
          view.addEventListener("scroll", () => {
            new MutationObserver((all: readonly { type: string; target: { nodeName: string; textContent: string | null } }[]) => state.changes.push(...all.map(({ type, target }) => `${type} of ${target.nodeName}: ${target.textContent?.slice(0, 60)}`)))
              .observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
          }, { once: true });
          step();
        });
        const title = `Rig the mast ${phone ? "by phone" : "at the desk"}`;
        const known = hears(page, title);
        const { task } = await make(title);
        await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
        await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "answer", waiting_note: "Which rope?" }, workspace.agent.token);
        await known;
        const asked = desk.locator('[data-desk-section="requests"] .overview-line', { hasText: title });
        if (phone) await page.waitForTimeout(500);
        else await expect.poll(() => decisions.textContent()).not.toBe(before);
        expect(await asked.count()).toBe(0);
        const changes = await page.evaluate(() => {
          const { state } = globalThis as unknown as { state: { changes: string[]; scrolls: boolean } };
          state.scrolls = false;
          return state.changes;
        });
        // Not only the list: drawing any of the page makes the scroll stutter on a phone.
        if (phone) expect(changes).toEqual([]);
        await asked.waitFor();
        await expect.poll(() => decisions.textContent()).not.toBe(before);
      } finally {
        await context.close();
      }
    }
  });

  // An iPhone that gives each raised part of a line a layer of its own scrolls the list at a few frames a second (T-2614).
  // WebKit on Linux makes no such layers, so this asks for what keeps them from being made.
  it("raises no part of a line out of the scrolling list", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Tar the hull", home: `#${workspace.channelName}`, assignee: workspace.agent.handle });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 700 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`);
      const desk = page.locator("[data-board-desk]");
      await desk.locator(`[data-task-card="${task.ref}"]`).waitFor();
      const { raised, escaped } = await desk.evaluate((view) => {
        const { getComputedStyle } = view.ownerDocument.defaultView!;
        type Box = typeof view;
        const isRaised = (box: Box) => { const { position, zIndex } = getComputedStyle(box); return position !== "static" && zIndex !== "auto"; };
        /** Paints all that is in it before anything outside. A size container does not since Safari 18.4. */
        const holds = (box: Box) => {
          const { isolation, opacity, transform, filter } = getComputedStyle(box);
          return isRaised(box) || isolation === "isolate" || opacity !== "1" || transform !== "none" || filter !== "none";
        };
        const all = ([...view.querySelectorAll("*")] as Box[]).filter(isRaised);
        const out = all.filter((box) => {
          for (let up = box.parentElement as Box | null; up !== null; up = up.parentElement as Box | null) {
            if (holds(up)) return false;
            if (up === view) return true;
          }
          return true;
        });
        return { raised: all.length, escaped: out.map((box) => box.getAttribute("class")) };
      });
      expect(raised).toBeGreaterThan(0);
      expect(escaped).toEqual([]);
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
