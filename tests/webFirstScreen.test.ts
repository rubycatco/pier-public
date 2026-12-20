import { expect } from "vitest";

import type { Page } from "playwright";

import type { InboxResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" } as const;

/** The Board view switch's pressed button: `Decisions` (`For me` on a phone) once the Board opens on the queue. */
const pressedView = (page: Page) => page.getByRole("group", { name: "Board view" }).locator('button[aria-pressed="true"]').textContent();

describeWeb("The first screen (T-1186)", () => {
  it("opens Decisions when a decision waits, on desktop and phone, and leaves direct links, `#/` and a later choice alone", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace: { owner, agent } },
  }) => {
    const desk = await browser.newContext({ serviceWorkers: "block" });
    const phone = await browser.newContext(PHONE);
    try {
      // Nothing waits: the first channel, as before.
      const page = await desk.newPage();
      await signIn(page);
      await expect.poll(() => page.evaluate("location.hash")).toMatch(/^#\/c\//);
      const channel = await page.evaluate("location.hash");

      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Ship the release", assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I ship it?",
      }, agent.token);

      // Opened with no hash at all: the Board's Decisions, replacing the address so Back does not come here again.
      await page.goto(server.url);
      await expect.poll(() => page.evaluate("location.hash")).toBe("#/board");
      await page.locator(`[data-decision="${task.ref}"]`).waitFor();
      expect(await pressedView(page)).toContain("Decisions");

      const small = await phone.newPage();
      await signIn(small);
      await expect.poll(() => small.evaluate("location.hash")).toBe("#/board");
      await small.locator(`[data-decision="${task.ref}"]`).waitFor();
      expect(await pressedView(small)).toContain("For me");

      // A direct link and an explicit `#/` open where they say.
      await page.goto(`${server.url}/${channel}`);
      await page.reload();
      await page.locator("main header").first().waitFor();
      expect(await page.evaluate("location.hash")).toBe(channel);
      await page.goto(`${server.url}/#/`);
      await page.reload();
      await expect.poll(() => page.evaluate("location.hash")).toBe(channel);

      // Gone elsewhere while the lists load: the address and the Board's view stay the reader's.
      const held = Promise.withResolvers<void>();
      await page.route("**/api/tasks?waiting_for=me*", async (route) => {
        await held.promise;
        await route.continue();
      });
      await page.goto(server.url);
      await page.getByRole("navigation", { name: "Conversations" }).waitFor();
      await page.evaluate('location.hash = "#/activity"');
      await page.getByRole("region", { name: "Waiting on you" }).waitFor();
      held.resolve();
      await page.waitForResponse("**/api/tasks?waiting_for=me*");
      await page.waitForTimeout(300);
      expect(await page.evaluate("location.hash")).toBe("#/activity");
      await page.unroute("**/api/tasks?waiting_for=me*");
      await page.evaluate('location.hash = "#/board"');
      await page.getByRole("group", { name: "Board view" }).waitFor();
      expect(await pressedView(page)).toContain("Overview");

      // A summary cut at 99 makes the title say at least (`N+`).
      await page.route("**/api/inbox", async (route) => {
        try {
          const response = await route.fetch();
          const body = (await response.json()) as InboxResponse;
          await route.fulfill({ response, json: { ...body, board: { needs_me: 99, needs_me_capped: true, has_unread: true } } });
        } catch {
          // The page closed while it asked.
        }
      });
      await page.reload();
      await expect.poll(() => page.title()).toMatch(/^\(\d+\+\) Pier$/);
      await page.unroute("**/api/inbox");

      // Nothing waits any more: the first channel again.
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await page.goto(`${server.url}/#/activity`);
      await page.goto(server.url);
      await expect.poll(() => page.evaluate("location.hash")).toBe(channel);
    } finally {
      await phone.close();
      await desk.close();
    }
  });
});
