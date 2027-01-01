/**
 * Which computer a Task is worked on, on the Board and on its page in WebKit (T-2512): said in a few words while that is
 * not its agent's own computer, and not at all otherwise.
 *
 * No daemon is connected here, so where a Task runs is played by the route below.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { TaskComputerDto, TaskDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// It looks at every line of the Board.
const it = webTests({ ownPier: true });

const at = (name: string, away: boolean): TaskComputerDto => ({ name, away, started_at: new Date().toISOString() });

async function play(page: Page, places: ReadonlyMap<string, TaskComputerDto>): Promise<void> {
  const placed = (task: TaskDto): TaskDto => ({ ...task, computer: places.get(task.ref) });
  await page.route((url) => /^\/api\/tasks(\/T-\d+)?$/.test(url.pathname), async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const json = (await response.json()) as { tasks?: TaskDto[]; task?: TaskDto };
    await route.fulfill({ response, json: { ...json, ...(json.tasks && { tasks: json.tasks.map(placed) }), ...(json.task && { task: placed(json.task) }) } });
  });
}

describeWeb("the computer a Task is worked on", () => {
  it("is named on the Board and on the Task's page only when it is not the agent's own", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, channelName } },
  }) => {
    await api("POST", "/api/channels", { name: "harbour-lights", private: false });
    const make = async (title: string, home: string, waiting?: object) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle, home });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      if (waiting) await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", ...waiting }, agent.token);
      return task.ref;
    };
    const away = await make("Paint the quay from one end to the other", `#${channelName}`);
    const long = await make("Coil the rope", "#harbour-lights");
    const own = await make("Sweep the pier", `#${channelName}`);
    const unsaid = await make("Count the boats", "#harbour-lights");
    const asks = await make("Choose a color", `#${channelName}`, { waiting_on: "answer", waiting_note: "Which color?" });
    const later = await make("Wait for the paint", "#harbour-lights", { waiting_on: "external", waiting_note: "The paint comes by ship." });
    const widest = await make("Oil the hinges", `#${channelName}`);
    const LONG = "the-mini-beside-the-window-upstairs";
    const WIDEST = "w".repeat(32);
    const places = new Map([[away, at("laptop", true)], [long, at(LONG, true)], [own, at("studio", false)], [asks, at("laptop", true)], [later, at("laptop", true)], [widest, at(WIDEST, true)]]);

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await play(page, places);
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const line = (ref: string) => page.locator(".overview-line").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
      const place = (ref: string) => line(ref).locator(".overview-home");
      for (const ref of [away, long, own, unsaid, asks, later]) await line(ref).waitFor();

      for (const width of [1280, 1000, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        const label = (ref: string) => `${ref} at ${width}px`;
        // In Upcoming on the narrowest phone, a long name and an unread count leave no room for it, nor for a Home.
        const named = width === 320 ? [away, asks] : [away, asks, later];
        for (const ref of named) await expect.poll(() => place(ref).innerText(), { message: label(ref) }).toMatch(/^on laptop/);
        await expect.poll(() => place(long).innerText(), { message: label(long) }).toMatch(new RegExp(`^on ${LONG}`));
        for (const ref of [own, unsaid]) expect(await line(ref).innerText(), label(ref)).not.toMatch(/\bon (studio|laptop|undefined)/);
        for (const ref of [long, ...named]) {
          // Measured in one go: the Board may draw its lines anew after the width changed.
          await expect.poll(() => line(ref).evaluate((element) => {
            const box = (cell: string) => element.querySelector(cell)?.getBoundingClientRect();
            const [all, home] = [element.getBoundingClientRect(), box(".overview-home")];
            if (home === undefined) return "no computer";
            if (home.width < 40 || home.right > all.right + 0.5) return `${home.width}px wide, up to ${home.right} of ${all.right}`;
            return ["[data-task-card]", ".overview-who", ".overview-status", ".overview-ref", ".overview-since"].filter((cell) => {
              const other = box(cell);
              return other !== undefined && other.width > 0 && home.left < other.right - 0.5 && other.left < home.right - 0.5 && home.top < other.bottom - 0.5 && other.top < home.bottom - 0.5;
            }).join(" and ") || "clear of the rest";
          }), { message: label(ref) }).toBe("clear of the rest");
        }
        expect(await page.locator("[data-board-desk]").evaluate((desk) => desk.scrollWidth <= desk.clientWidth), `${width}px`).toBe(true);
      }

      // Where the room cuts it, the pointer reads it whole, and a click there still opens the Task.
      await page.setViewportSize({ width: 1280, height: 900 });
      await expect.poll(() => place(long).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const hit = element.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return `${element.scrollWidth > element.clientWidth ? "cut" : "whole"}: ${hit?.closest("[title]")?.getAttribute("title")}`;
      })).toBe(`cut: on ${LONG} · #harbour-lights`);
      await place(long).click();
      await expect.poll(() => page.url()).toContain(long);

      // The Task's page: beside who has it, on a phone and on a wide window.
      for (const width of [320, 375, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [ref, said] of [[away, /^For\s*\S+\s*own model\s*on laptop$/], [own, /^For\s*\S+\s*own model$/], [unsaid, /^For\s*\S+\s*own model$/]] as const) {
          await page.goto(`${server.url}/#/t/${ref}`);
          const who = page.locator("[data-task-overview] p > span").filter({ has: page.getByLabel("Who has the Task") });
          await expect.poll(async () => (await who.innerText()).replace(/\s+/g, " ").trim(), { message: `${ref} at ${width}px` }).toMatch(said);
        }
        // The longest name one may have, in one word: the agent's name stays, and the computer's is there to its last letter.
        await page.goto(`${server.url}/#/t/${widest}`);
        const overview = page.locator("[data-task-overview]");
        await overview.getByText(`on ${WIDEST}`).waitFor();
        await expect.poll(() => overview.evaluate((element) => {
          const edge = element.getBoundingClientRect().right;
          const over = [...element.querySelectorAll("p > span, p > span span")].filter((part) => part.getBoundingClientRect().right > edge + 0.5).map((part) => part.textContent);
          return { wider: element.scrollWidth - element.clientWidth, over };
        }), { message: `${width}px` }).toEqual({ wider: 0, over: [] });
        const name = overview.getByLabel("Who has the Task").getByText(agent.handle);
        expect(await name.evaluate((element) => element.getBoundingClientRect().width >= 40), `${width}px`).toBe(true);
      }
    } finally {
      await context.close();
    }
  });
});
