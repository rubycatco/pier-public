/**
 * WebKit checks for the Board's Review (T-1236), GTD's weekly review: one screen of what nobody is on, what has waited
 * long, what closed this week and the Backlog, where Nudge opens the Task addressed to whoever has the move, Move to
 * To do moves a Backlog Task at once, and Drop asks for a reason and a confirmation in the line before it cancels.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { RunsResponse, TaskDto, TaskResponse, TasksResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const DAY = 86_400_000;

const section = (page: Page, id: string) => page.locator(`[data-desk-section="review-${id}"]`);
const line = (page: Page, id: string, ref: string) => section(page, id).locator("li").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
/** Whether all of it is inside the window: `waitFor()` alone also passes for what is scrolled out of sight. */
const inView = async (page: Page, locator: ReturnType<Page["locator"]>) => {
  const box = await locator.boundingBox();
  const size = page.viewportSize();
  return box !== null && size !== null && box.y >= 0 && box.x >= 0 && box.y + box.height <= size.height && box.x + box.width <= size.width;
};

describeWeb("Board Review in WebKit (T-1236)", () => {
  it("lists what is due a look in GTD's order and deals with each line where it is", { timeout: 120_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const agent = workspace.agent.handle;
    const make = async (title: string, extra: Record<string, unknown> = {}) =>
      (await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent, ...extra })).task;
    const left = await make("Measure the cold start");
    await api("PATCH", `/api/tasks/${left.ref}`, { status: "in_progress" });
    const unstarted = await make("Write the release notes");
    const finished = await make("Fix the double tick");
    await api("PATCH", `/api/tasks/${finished.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${finished.ref}`, { status: "done", result: "Shipped it.\nMore detail." }, workspace.agent.token);
    const someday = await make("Try a weekly digest", { backlog: true });
    const dropped = await make("Dark mode for print", { backlog: true });
    // A long conversation, which once scrolled a cancel form opened in the Task out of sight.
    for (let n = 1; n <= 22; n++) await api("POST", `/api/conversations/${dropped.ref}/messages`, { content: `Note ${n} on print styles.`, force: true });
    const elsewhere = await make("Translate the help page", { backlog: true });
    // The reader's own work in progress is their move, not a wait on someone else.
    const mine = await make("Draft the launch post", { assignee: workspace.owner.handle });
    await api("PATCH", `/api/tasks/${mine.ref}`, { status: "in_progress" });
    const asked = await make("Pick the release name");
    await api("PATCH", `/api/tasks/${asked.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${asked.ref}`, { status: "waiting", waiting_on: "answer", waiting_note: "Which name?" }, workspace.agent.token);

    // The server dates everything now: the page's copy says the To do and the reader's own Task have not moved for 5 days.
    // Dated once, before the page opens: the page reads its clock every 15 s, so dated at each fetch the age was 5 days
    // less the time since the last tick, which reads as 4d.
    const fiveDaysAgo = new Date(Date.now() - 5 * DAY).toISOString();
    const backdate = (task: TaskDto): TaskDto => (task.ref === unstarted.ref || task.ref === mine.ref ? { ...task, updated_at: fiveDaysAgo } : task);
    // The phone first: the desktop pass changes the Backlog.
    for (const width of [390, 1280]) {
      const mobile = width < 640;
      const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        await page.route("**/api/runs", (route) => route.fulfill({ json: { runs: [], limits: [], queued: [] } satisfies RunsResponse }));
        await page.route(/\/api\/tasks\?/, async (route) => {
          const response = await route.fetch();
          const body = (await response.json()) as TasksResponse;
          await route.fulfill({ response, json: { ...body, tasks: body.tasks.map(backdate) } });
        });
        await signIn(page);
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        const review = page.getByRole("group", { name: "Board view" }).getByRole("button", { name: "Review" });
        if (mobile) {
          await page.getByRole("button", { name: "More Board actions" }).click();
          await page.getByRole("menuitem", { name: "Review" }).click();
        } else await review.click();
        await expect.poll(() => review.getAttribute("aria-pressed")).toBe("true");
        await page.locator("[data-board-review]").waitFor();

        // GTD's steps head the lists, each list saying its GTD name.
        await expect.poll(() => page.locator("[data-board-review] .review-step").allInnerTexts()).toEqual(["GET CLEAR", "GET CURRENT", "GET CREATIVE"]);
        expect(await section(page, "stuck").getByRole("heading").innerText()).toMatch(/^Stuck\s*1\s*No next action · Unattended, unassigned, or having trouble starting$/);
        await line(page, "stuck", left.ref).waitFor();
        expect(await line(page, "waited", unstarted.ref).innerText()).toMatch(/Not started[\s\S]*5d/);
        expect(await page.locator(`[data-board-review] [data-task-card="${mine.ref}"]`).count()).toBe(0);
        expect(await line(page, "done", finished.ref).innerText()).toContain("Shipped it.");
        expect(await section(page, "done").getByRole("button").count()).toBe(0);
        expect(await section(page, "backlog").locator("[data-task-card]").evaluateAll((links) => links.map((link) => link.getAttribute("data-task-card")))).toEqual(
          expect.arrayContaining([someday.ref, dropped.ref]),
        );
        await expect.poll(() => section(page, "clear").innerText()).toContain("1 decision waits on you.");
        expect(await section(page, "clear").getByRole("button").count()).toBe(0);
        // On a phone the buttons go under the line, inside the screen.
        const nudge = line(page, "stuck", left.ref).getByRole("button", { name: "Nudge" });
        const box = (await nudge.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(width);

        // Drop asks for a reason and a confirmation in its own line, in sight; Keep it open (or Escape) changes nothing.
        const droppedLine = line(page, "backlog", dropped.ref);
        await droppedLine.getByRole("button", { name: "Drop" }).click();
        const confirm = droppedLine.getByRole("button", { name: "Cancel Task" });
        await confirm.waitFor();
        await expect.poll(() => inView(page, confirm)).toBe(true);
        expect(await page.evaluate(`document.activeElement?.getAttribute("aria-label") ?? null`)).toBe(`Why ${dropped.ref} is canceled`);
        if (mobile) await droppedLine.getByRole("button", { name: "Keep it open" }).click();
        else await page.keyboard.press("Escape");
        await confirm.waitFor({ state: "detached" });
        expect((await api<TaskResponse>("GET", `/api/tasks/${dropped.ref}`)).task.status).toBe("backlog");

        if (mobile) {
          await page.getByRole("button", { name: "More Board actions" }).click();
          await page.getByRole("menuitem", { name: "Decisions (1)" }).click();
          await page.locator(`[data-decision="${asked.ref}"]`).waitFor();
        } else {
          // Nudge opens the Task with its message box addressed to whoever has the move, and sends nothing.
          await nudge.click();
          const pane = page.locator("[data-side-pane]");
          const message = pane.locator("[data-composer-box] textarea");
          await expect.poll(() => message.inputValue().catch(() => "")).toBe(`@${agent} `);

          // Side by side, the review stays in reach beside the Task; a cancel confirmed in the line cancels with its reason.
          expect(await pane.getAttribute("data-side-pane")).toBe("docked");
          await droppedLine.getByRole("button", { name: "Drop" }).click();
          await expect.poll(() => inView(page, confirm)).toBe(true);
          await droppedLine.getByRole("textbox").fill("Print is rare.");
          await confirm.click();
          await droppedLine.waitFor({ state: "detached" });
          expect((await api<TaskResponse>("GET", `/api/tasks/${dropped.ref}`)).task).toMatchObject({ status: "canceled", result: { summary: "Print is rare." } });

          // Canceled elsewhere while its confirmation is open, it moves to Closed with no form or buttons to cancel it again.
          const other = line(page, "backlog", elsewhere.ref);
          await other.getByRole("button", { name: "Drop" }).click();
          await other.getByRole("textbox").fill("Maybe another time.");
          await api("PATCH", `/api/tasks/${elsewhere.ref}`, { status: "canceled", result: "Already closed by another client." });
          const closedLine = line(page, "done", elsewhere.ref);
          await closedLine.waitFor({ timeout: 15_000 });
          expect(await closedLine.getByRole("textbox").count()).toBe(0);
          expect(await closedLine.getByRole("button").count()).toBe(0);
          expect((await api<TaskResponse>("GET", `/api/tasks/${elsewhere.ref}`)).task.result).toEqual({ summary: "Already closed by another client." });

          // Move to To do is done at once, and the line leaves the Backlog.
          await line(page, "backlog", someday.ref).getByRole("button", { name: "Move to To do" }).click();
          await line(page, "backlog", someday.ref).waitFor({ state: "detached" });
          expect((await api<TaskResponse>("GET", `/api/tasks/${someday.ref}`)).task.status).toBe("todo");

          // Narrowed by a filter, it does not say nothing waits on the reader.
          await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).click();
          await page.getByRole("option", { name: "Nobody's" }).click();
          await expect.poll(() => section(page, "clear").innerText()).toContain("No requests in this view.");
        }
      } finally {
        await context.close();
      }
    }
  });
});
