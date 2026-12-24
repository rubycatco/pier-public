/** The Board's overview on a phone (T-1774): one left edge, titles across the page, and one line under each. */

import { expect } from "vitest";

import type { RunsResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// It counts every Task on the Board.
const it = webTests({ ownPier: true });

const ago = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();

describeWeb("The Board on a phone (T-1774)", () => {
  it("groups work by channel, gives titles the width and leads with what waits or All clear", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    await api("POST", "/api/channels", { name: "harbour-lights", private: false });
    const make = async (title: string, home: string) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, home, assignee: workspace.agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      return task;
    };
    const idle = await make("Nobody came back to this one", channel);
    const lamp = await make("手机上的 Board Overview 重排：标题用满宽度，按频道分组，make the title take the whole width of the page", "#harbour-lights");
    const quay = await make("Paint the quay", channel);
    const rope = await make("Coil the rope", channel);
    await api("POST", `/api/conversations/${quay.ref}/messages`, { content: "Started on it.", force: true }, workspace.agent.token);
    const run = (task: typeof lamp, text: string | null): RunsResponse["runs"][number] => ({
      id: `00000000-0000-4000-8000-${task.ref.slice(2).padStart(12, "0")}`, agent_handle: workspace.agent.handle, runner_id: workspace.runnerId, runner_name: "harbour",
      runtime: "claude", for_task: true, status: "running", conversation: { id: task.workroom_conversation_id, kind: "task", name: null, target: task.ref },
      started_at: ago(720), side_question: { available: true }, activity: "Thinking…", last_activity_at: ago(5), last_said: text === null ? null : { text, at: ago(240) },
    });
    const runs = [run(lamp, "Drew it, draft PR #7 (https://github.com/acme/app/pull/7), and then a great deal more about how it went"), run(quay, "First coat is on."), run(rope, null)];
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, limits: [], queued: [] } satisfies RunsResponse }));
      // Whoever is not the owner is refused the figures: no dash stands for them.
      for (const path of ["**/api/tasks/day/trends?*", "**/api/usage?*"]) await page.route(path, (route) => route.fulfill({ status: 403, json: { error: "forbidden" } }));
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const working = page.locator('[data-desk-section="running"]');
      await working.locator(`[data-task-card="${rope.ref}"]`).waitFor();

      const clear = page.locator('[data-all-clear="phone"]');
      // That nobody is on a Task is said only once Runs, wakes and actors are all in, which may be after its line shows.
      await expect.poll(() => clear.innerText()).toMatch(/^All clear\.\s+Nothing waits on you\.\s+3 working\s+1 with nobody on it$/);
      const today = page.locator("[data-board-metrics]");
      expect(await today.innerText()).toMatch(/^Today\s+Closed$/);
      expect(await today.getByRole("button").count()).toBe(1);
      expect(await page.locator("[data-board-overview]").innerText()).not.toMatch(/Waiting for|No next action|—/);

      const groups = working.locator("[data-home-group]");
      expect((await groups.getByRole("heading").allInnerTexts()).toSorted()).toEqual([channel, "#harbour-lights"].toSorted());
      expect(await working.locator(".overview-home").count()).toBe(0);

      const line = (ref: string) => page.locator(".overview-line").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
      expect(await line(lamp.ref).locator(".overview-status").innerText()).toMatch(/^Drew it, draft PR #7, and then/);
      expect(await line(quay.ref).locator(".overview-badge").innerText()).toBe("1 new");
      // Nothing was said and no tool tells more than that it works: Working says that already.
      expect((await line(rope.ref).locator(".overview-status > .sr-only").count())).toBe(1);
      for (const { ref } of [idle, lamp, quay, rope]) {
        const box = async (cell: string) => (await line(ref).locator(cell).boundingBox())!;
        const [title, who, status, number] = [await box("[data-task-card]"), await box(".overview-who"), await box(".overview-status"), await box(".overview-ref")];
        expect([title.x, who.x], ref).toEqual([16, 16]);
        expect(title.width, ref).toBe(358);
        expect(who.y, ref).toBeGreaterThanOrEqual(title.y + title.height);
        expect(status.height, ref).toBeLessThanOrEqual(20);
        expect(status.x + status.width, ref).toBeLessThanOrEqual(number.x);
      }
      for (const words of [clear.getByText("All clear."), today.getByText("Today", { exact: true }), page.getByRole("heading", { name: /^Working/ }), groups.getByRole("heading").first()]) {
        const x = await words.evaluate((element) => { const range = element.ownerDocument.createRange(); range.selectNodeContents(element); return range.getBoundingClientRect().x; });
        expect(x).toBeCloseTo(16, 0);
      }
      expect(await page.locator("[data-board-desk]").evaluate((desk) => desk.scrollWidth <= desk.clientWidth)).toBe(true);

      // Once something waits on the reader it leads, and nothing says that all is clear.
      const questions = ["Which color?", "Which wall?", "Which day?"].map((text) => ({ text, options: [{ text: "The first" }, { text: "The second" }] }));
      for (const { ref } of [idle, lamp]) {
        await api("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: "answer", waiting_note: "Which color?", waiting_questions: questions }, workspace.agent.token);
        await api("POST", `/api/conversations/${ref}/messages`, { content: "The colors are in the brief.", force: true }, workspace.agent.token);
      }
      runs.shift();
      await page.reload({ waitUntil: "networkidle" });
      const asked = page.locator('[data-desk-section="requests"]');
      await line(lamp.ref).getByText("Answer 3 questions").waitFor();
      expect(await clear.count()).toBe(0);
      expect((await asked.boundingBox())!.y).toBeLessThan((await today.boundingBox())!.y);
      // Several questions and an unread count leave the Home of each whole, on the narrowest phone too.
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        for (const [ref, home] of [[idle.ref, channel], [lamp.ref, "#harbour-lights"]] as const) {
          for (const [cell, words] of [[".overview-home", home], [".overview-status", "Answer 3 questions"], [".overview-badge", /^\d new$/]] as const) {
            const shown = line(ref).locator(cell);
            expect(await shown.innerText(), `${ref} at ${width}px`).toMatch(words);
            expect(await shown.evaluate((element) => element.scrollWidth <= element.clientWidth), `${cell} of ${ref} at ${width}px`).toBe(true);
          }
        }
        expect(await page.locator("[data-board-desk]").evaluate((desk) => desk.scrollWidth <= desk.clientWidth)).toBe(true);
      }
    } finally {
      await context.close();
    }
  });
});
