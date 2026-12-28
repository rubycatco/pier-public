/**
 * WebKit checks for the Board beside an open Task on a desktop screen (T-317). The Board is the desk (T-1013): one list
 * down the page, so nothing scrolls sideways. When the pane floats over it, the desk keeps its width and
 * layout and the pane covers its right side (T-512); side by side, the desk narrows and is laid out by its own width,
 * not the window's (T-1049). Either way the line of the open Task is scrolled into sight.
 */

import type { Locator } from "playwright";
import { expect } from "vitest";

import type { TaskResponse, TasksResponse, TaskTrendsResponse, WorkspaceUsageResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";
import { hold, signInAndReload, textIn } from "./web/kept.ts";

// WebKit rounds the scroll offset to whole pixels but reports fractional line edges. For example, after a
// 145px scroll the line can end at 360.17px in a 360px viewport. A half pixel or more still counts as clipped.
async function lineInSight(desk: Locator, line: Locator): Promise<boolean> {
  const [box, rect] = await Promise.all([desk.boundingBox(), line.boundingBox()]);
  return box !== null && rect !== null && rect.y > box.y - 0.5 && rect.y + rect.height < box.y + box.height + 0.5;
}

describeWeb("Board beside an open Task in WebKit (T-317)", () => {
  it("keeps the opened Task's line where it was, under the floating pane, and the Board as it was on close", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const make = async (title: string, status: "backlog" | "in_progress" | "waiting" | "done") => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: workspace.agent.handle });
      if (status === "backlog") await api("PATCH", `/api/tasks/${task.ref}`, { status: "backlog" });
      if (status !== "backlog") await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      if (status === "waiting") {
        await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Which way?" });
      }
      if (status === "done") await api("PATCH", `/api/tasks/${task.ref}`, { status: "done" });
      return task;
    };
    const deferred = await make("Something for later", "backlog");
    await make("Something under way", "in_progress");
    await make("Something that asks you", "waiting");
    const finished = await make("Something finished", "done");

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.route("**/api/runs", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runs: [], limits: [], queued: [] }) }),
      );
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });

      // From lg, Closed is a folded tab at the top right until it is pulled out (T-420).
      const card = page.locator(`[data-task-card="${finished.ref}"]`);
      expect(await card.count()).toBe(0);
      await page.getByRole("button", { name: /^Closed 1/ }).waitFor();
      await page.getByRole("button", { name: "Recently closed" }).click();
      await card.waitFor();
      const scroller = page.locator("[data-board-desk]");
      const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
      const toggle = page.getByRole("button", { name: /^Backlog 1/ });
      const deferredCard = page.locator(`[data-task-card="${deferred.ref}"]`);
      expect(await deferredCard.count()).toBe(0);
      await toggle.click();
      await deferredCard.waitFor();
      expect(await toggle.count()).toBe(0);
      await page.getByRole("button", { name: "Fold Backlog" }).click();
      await deferredCard.waitFor({ state: "detached" });
      await expect.poll(() => page.evaluate("document.activeElement?.getAttribute('data-board-bookmark')")).toBe("backlog");
      const before = await scrollTop();
      const opened = await card.locator("xpath=ancestor::li[1]").boundingBox();

      await card.click();
      await page.waitForSelector(`section[aria-label="Task ${finished.ref}"]`);
      // The pane opens as a loading shell that the Task pane then replaces, close button included: a click pressed on
      // the shell and released on its replacement closes nothing (T-754). Act on the Task pane itself.
      await page.getByRole("link", { name: `Open ${finished.ref} as a full page` }).waitFor();
      await page.getByRole("button", { name: "Float over page" }).click();
      // The pane covers the line's right side and takes no width from it, and the line is in sight from top to bottom.
      const row = card.locator("xpath=ancestor::li[1]");
      await expect.poll(() => lineInSight(scroller, row)).toBe(true);
      expect(await row.boundingBox()).toMatchObject({ x: opened!.x, width: opened!.width });
      const pane = await page.locator("[data-side-pane]").boundingBox();
      expect(pane!.x).toBeLessThan(opened!.x + opened!.width);

      await page.locator(`section[aria-label="Task ${finished.ref}"]`).getByRole("button", { name: /close/i }).first().click();
      await page.waitForSelector(`section[aria-label="Task ${finished.ref}"]`, { state: "detached" });
      expect(await scroller.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect(await scrollTop()).toBeGreaterThanOrEqual(before);
    } finally {
      await context.close();
    }
  });

  it("leaves the desk alone under a floating pane, and lays it out by its own width side by side", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const make = async (title: string, body: object) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: workspace.agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      await api("PATCH", `/api/tasks/${task.ref}`, body);
      return task;
    };
    const ask = { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Which way?" };
    const asking = await make("Something that asks you which way to go", ask);
    await make("Something else that asks you", ask);
    const other = await make("Something that waits for a vendor outside", { status: "waiting", waiting_on: "external", waiting_note: "The vendor replies." });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const card = page.locator(`[data-desk-section="requests"] [data-task-card="${asking.ref}"]`);
      const line = page.locator(`[data-task-card="${other.ref}"]`);
      await card.waitFor();
      await line.waitFor();
      // How a request and an Upcoming line are laid out (the first cell of each where they take a few lines, T-1336: a
      // request leads with its Task's number, with what is asked on a phone; an Upcoming card with when it comes back;
      // "none" where each is one line, T-1536), the left edge and width of each line, and whether the desk scrolls sideways.
      // A string: the repository's TypeScript has no DOM types outside packages/web.
      const layout = () =>
        page.evaluate<{ request: string; line: string; sideways: boolean; items: number[][] }>(`(() => {
          const desk = document.querySelector("[data-board-desk]");
          const columns = (grid) => getComputedStyle(grid).gridTemplateAreas.replace(/"/g, "").split(" ")[0];
          const card = desk.querySelector('[data-desk-section="requests"] [data-task-card="${asking.ref}"]');
          const line = desk.querySelector('[data-task-card="${other.ref}"]');
          const items = [...desk.querySelectorAll("li")].map((item) => [item.getBoundingClientRect().left, item.getBoundingClientRect().width]);
          return { request: columns(card.closest(".overview-line")), line: columns(line.closest(".overview-line")), sideways: desk.scrollWidth > desk.clientWidth, items };
        })()`);
      const alone = await layout();
      expect(alone).toMatchObject({ request: "none", line: "none", sideways: false });

      // In Upcoming the explanation follows when it comes back, on the title's line.
      const title = (await line.boundingBox())!;
      const detail = (await page.getByText("The vendor replies.", { exact: true }).boundingBox())!;
      expect(detail.x).toBeGreaterThan(title.x + title.width);
      expect(Math.abs(detail.y + detail.height / 2 - (title.y + title.height / 2))).toBeLessThan(4);

      await line.click();
      await page.getByRole("link", { name: `Open ${other.ref} as a full page` }).waitFor();
      const pane = page.locator("[data-side-pane]");
      const paneWidth = async () => Math.round((await pane.boundingBox())!.width);
      const handle = page.getByRole("separator", { name: "Resize side panel" });
      /**
       * Drags the handle to `x` in a few strides, pressed level with the request, whose line's link runs under a floating
       * pane. It stays in sight side by side, where Today keeps one line (T-1691).
       */
      const dragTo = async (x: number) => {
        const [box, level] = [(await handle.boundingBox())!, (await card.boundingBox())!];
        const y = level.y + level.height / 2;
        await page.mouse.move(box.x + box.width / 2, y);
        await page.mouse.down();
        await page.mouse.move(x, y, { steps: 4 });
        await page.mouse.up();
      };
      // Floating, at its widest and narrowest and maximized: the desk is as it was before the Task opened. Narrowing
      // uncovers the line where the press began, whose link must not start a drag of its own and end the resize.
      await pane.getByRole("button", { name: "Float over page" }).click();
      expect(await layout()).toEqual(alone);
      const sidebar = page.getByRole("navigation", { name: "Conversations" });
      const widest = 1440 - (await sidebar.boundingBox())!.width - 320;
      await dragTo(300);
      await expect.poll(paneWidth).toBe(widest);
      expect(await layout()).toEqual(alone);
      await dragTo(1400);
      await expect.poll(paneWidth).toBe(320);
      expect(await layout()).toEqual(alone);
      await dragTo(300);
      await expect.poll(paneWidth).toBe(widest);
      await pane.getByRole("button", { name: /^Maximize / }).click();
      await expect.poll(paneWidth).toBeGreaterThan(1000);
      expect(await layout()).toEqual(alone);
      await pane.getByRole("button", { name: /^Restore / }).click();

      // Side by side, the desk keeps 320px, about a phone's width, and reads like one; with room it has its columns.
      await pane.getByRole("button", { name: "Show side by side" }).click();
      await expect.poll(layout).toMatchObject({ request: "note", line: "status", sideways: false });
      expect((await line.boundingBox())!.width).toBeGreaterThan(120);
      await dragTo(1400);
      await expect.poll(layout).toMatchObject({ request: "none", line: "none", sideways: false });
      await pane.getByRole("button", { name: "Float over page" }).click();
      await expect.poll(layout).toEqual(alone);

      // Opened from its address on a short window, the Task's line is scrolled into sight.
      for (let n = 1; n <= 7; n++) await make(`Question ${n} before the vendor replies`, ask);
      await page.setViewportSize({ width: 1440, height: 360 });
      await page.goto("about:blank");
      await page.goto(`${server.url}/#/board?task=${other.ref}`);
      await line.waitFor();
      const desk = page.locator("[data-board-desk]");
      await expect.poll(() => lineInSight(desk, line.locator("xpath=ancestor::li[1]"))).toBe(true);
      expect(await desk.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect(await line.getAttribute("aria-current")).toBe("true");
      await page.getByRole("link", { name: `Open ${other.ref} as a full page` }).waitFor();
      await pane.getByRole("button", { name: /close/i }).first().click();
      await expect.poll(() => line.evaluate((link) => link === link.ownerDocument.activeElement)).toBe(true);
      expect(await line.getAttribute("aria-current")).toBeNull();
    } finally {
      await context.close();
    }
  });

  it("keeps the sun clear of a floating pane and the sea whole as the pane is resized, closed and docked (T-1781)", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const refs: string[] = [];
    for (const title of ["First request", "Second request", "Third request"]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which way?" }, agent.token);
      refs.push(task.ref);
    }
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1200, height: 740 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board?view=decisions&task=${refs[0]}`);
      const pane = page.locator('[data-side-pane="floating"]');
      await page.getByRole("link", { name: `Open ${refs[0]} as a full page` }).waitFor();
      /** Right edge of the sun and of what each strip shows and paints, in the window. */
      const sky = () => page.locator(".sky-strip[data-sky]").evaluateAll((all) => all.map((strip) => {
        const canvas = strip.querySelector("canvas")!;
        const { sun } = (JSON.parse(canvas.dataset["painted"]!.split("] ")[0]! + "]") as [{ sun: { x: number; radius: number } }])[0];
        return { sun: (sun.x + sun.radius) * 3, right: strip.getBoundingClientRect().right, painted: canvas.getBoundingClientRect().right };
      }));
      const check = async (end: number) => {
        await expect.poll(async () => (await sky()).every(({ sun }) => sun < end)).toBe(true);
        const now = await sky();
        // A narrow pane needs two lines for its header, and then has no sky.
        expect(now.length).toBeGreaterThanOrEqual(2);
        for (const strip of now) {
          expect(strip.sun).toBeLessThan(end);
          expect(strip.painted).toBeGreaterThanOrEqual(strip.right);
        }
        expect(new Set(now.map(({ sun }) => sun)).size).toBe(1);
        return now[0]!.sun;
      };
      const left = async () => (await pane.boundingBox())!.x;
      const start = await left();
      await check(start);
      expect(await sky()).toHaveLength(3);

      const handle = page.getByRole("separator", { name: "Resize side panel" });
      await handle.focus();
      for (const [key, times] of [["ArrowRight", 2], ["ArrowRight", 6], ["ArrowLeft", 12]] as const) {
        const before = await left();
        for (let i = 0; i < times; i++) await page.keyboard.press(key);
        await expect.poll(left).not.toBe(before);
        await check(await left());
      }
      expect(await left()).toBeLessThan(start);

      await page.getByRole("button", { name: /^Close/ }).last().click();
      await pane.waitFor({ state: "detached" });
      // With the header in sight again, the sun goes back to where it stands for three.
      expect(await check(1200)).toBeGreaterThan(start - 200);
    } finally {
      await context.close();
      for (const ref of refs) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    }
  });

  it("keeps Today on one line and shows the comparisons on demand at every desk width (T-1691)", { timeout: 60_000 }, async ({
    web: { browser, server, signIn },
  }) => {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.route("**/api/tasks/day/trends?*", async (route) => {
        const response = await route.fetch();
        const { days } = await response.json() as TaskTrendsResponse;
        const rows = days.map(({ date }, i) => ({ date, done: 90, merged: 89, asks: 102, waited_ms: 102 * (i === days.length - 1 ? 62 : 45) * 60_000 }));
        await route.fulfill({ response, json: { days: rows } });
      });
      await page.route("**/api/usage?*", async (route) => {
        const response = await route.fetch();
        const usage = await response.json() as WorkspaceUsageResponse;
        const days = usage.days.map(({ date, total }, i) => ({
          date,
          total: {
            ...total,
            tokens: { ...total.tokens, input: { value: 3_260_000_000, status: "complete" } },
            cost: i === usage.days.length - 1 ? { usd: 1457.29, status: "partial" } : { usd: 1292, status: "complete" },
          },
        }));
        await route.fulfill({ response, json: { ...usage, days } });
      });
      await page.goto(`${server.url}/#/board`);
      const strip = page.locator("[data-board-metrics]");
      const today = strip.getByRole("button", { name: "Today" });
      const usage = strip.getByRole("link");
      await strip.getByText("102", { exact: true }).waitFor();
      await usage.getByText("$1,457+", { exact: true }).waitFor();
      expect(await usage.getAttribute("href")).toBe("#/usage?period=7d&by=agent");
      expect(await usage.innerText()).toContain("3.26B tokens");
      await usage.hover();
      await page.getByText(/lower bound.*lowest rate/).waitFor();
      for (const width of [1440, 1193, 632, 375, 320]) {
        await page.setViewportSize({ width, height: 812 });
        // A phone has a strip of its own, drawn a moment after the width changes.
        await expect.poll(() => usage.isVisible()).toBe(width >= 640);
        expect((await strip.boundingBox())!.height).toBeLessThanOrEqual(36);
        expect(await strip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        // A phone's line has room for what got done, and a tap shows the rest (T-1774).
        const phone = width < 640;
        if (phone) expect(await strip.innerText()).toMatch(/90 done\s+89 PRs/);
        expect(await today.getAttribute("aria-expanded")).toBe("false");
        await today.press("Enter");
        expect(await today.getAttribute("aria-expanded")).toBe("true");
        const expanded = await strip.innerText();
        for (const text of [phone ? "102 asked of you" : "102 Asked of you", "1h 2m", "89 PRs merged", "Usually 45m", phone ? "Usually 90" : "Usually 90 Tasks", "Usually $1,292", "3.26B tokens"]) {
          expect(expanded).toContain(text);
        }
        expect(await usage.getAttribute("href")).toBe("#/usage?period=7d&by=agent");
        await today.press("Enter");
      }
    } finally {
      await context.close();
    }
  });

  it("keeps a Task opened from its address in sight when the server's longer lists replace those kept, unless the reader has scrolled (T-2199)", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    // The first list has to be short enough to need no scrolling: what the tests above left on the Board goes.
    for (const { ref } of (await api<TasksResponse>("GET", "/api/tasks?status=backlog,todo,in_progress,waiting&limit=200")).tasks) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    const make = async (title: string, wait: object) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", ...wait });
      return task.ref;
    };
    let asked = 0;
    const ask = () => make(`Question number ${++asked}.`, { waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which way?" });
    await ask();
    const vendor = await make("Something that waits for a vendor outside", { waiting_on: "external", waiting_note: "The vendor replies." });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 460 } });
    try {
      const page = await context.newPage();
      const desk = page.locator("[data-board-desk]");
      const cards = desk.locator("[data-task-card]");
      const line = desk.locator("li", { has: page.locator(`[data-task-card="${vendor}"]`) });
      const scrollTop = () => desk.evaluate((element) => element.scrollTop);
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/board`);
      /** Has five more questions asked while the Board is closed, and opens it at the Task, drawn from what was kept. */
      const reopen = async () => {
        await expect.poll(() => cards.count()).toBe(asked + 1);
        await expect.poll(() => textIn(page), { timeout: 10_000 }).toContain(`Question number ${asked}.`);
        const before = asked + 1;
        await page.goto("about:blank");
        for (let n = 0; n < 5; n++) await ask();
        const answer = await hold(page, "**/api/{tasks,inbox}*");
        // What was kept has only so long to be read once the server has said who is signed in.
        const known = await hold(page, "**/api/me");
        await page.goto(`${server.url}/#/board?task=${vendor}`);
        await expect.poll(() => cards.count(), { timeout: 10_000 }).toBe(before);
        await known();
        await expect.poll(() => lineInSight(desk, line)).toBe(true);
        return async () => {
          await answer();
          await expect.poll(() => cards.count()).toBe(asked + 1);
        };
      };

      // From a list that fits, where the Board stands at its very top, and from one it had to scroll.
      let answer = await reopen();
      expect(await scrollTop()).toBe(0);
      await answer();
      await expect.poll(() => lineInSight(desk, line)).toBe(true);
      answer = await reopen();
      const kept = await scrollTop();
      expect(kept).toBeGreaterThan(0);
      await answer();
      await expect.poll(() => lineInSight(desk, line)).toBe(true);
      expect(await scrollTop()).toBeGreaterThan(kept);

      // The reader went back to the top meanwhile, and stays there.
      answer = await reopen();
      await desk.hover({ position: { x: 200, y: 200 } });
      await page.mouse.wheel(0, -5_000);
      await expect.poll(scrollTop).toBe(0);
      await answer();
      await page.waitForTimeout(500);
      expect(await scrollTop()).toBe(0);
      expect(await lineInSight(desk, line)).toBe(false);
    } finally {
      await context.close();
    }
  });
});
