/**
 * What was approved or declined on a Task, in its panel (T-2417): one line for each however long the request was, opened
 * in its place to all of it as it was written, by pointer and by keyboard, in the side pane, on the Task's page and on a phone.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

const LONG = `May I switch on page options, for your account only? Approve, and I do it once the release is live.\n\n${[
  "**What it allows:** you ask for two or three versions, and switch between them in the preview.",
  "**What it cannot do:** nothing goes to production while options are still open, whatever the switch says.",
  "**Way back:** if something breaks, I switch it off without asking and say so here.",
].map((line) => `- ${line}`).join("\n")}`;

async function decide(api: WebApi, agent: { token: string }, ref: string, request: string, choice: "approve" | "decline", note?: string) {
  const { task } = await api<TaskResponse>("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: "approval", waiting_note: request }, agent.token);
  await api("POST", `/api/tasks/${ref}/${choice}`, { waiting_event_id: task.waiting_event_id, ...(note === undefined ? {} : { note }) });
}

const newTask = async (api: WebApi, agent: { handle: string; token: string }) => {
  const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Page options", assignee: agent.handle });
  await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
  return task.ref;
};

const lines = (page: Page) => page.getByRole("list", { name: "Decisions" }).locator(":scope > li");
const heights = (page: Page) => lines(page).evaluateAll((all) => all.map((each) => each.getBoundingClientRect().height));

describeWeb("Decisions on a Task (T-2417)", () => {
  it("shows a long request on one line and opens it as it was written, with what was added", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, owner } },
  }) => {
    const ref = await newTask(api, agent);
    await decide(api, agent, ref, LONG, "approve");
    await decide(api, agent, ref, `May I delete the old copy?\n\n${LONG}`, "decline", "Keep it for **a week**.");
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      for (const hash of [`#/t/${ref}`, `#/board?task=${ref}`]) {
        await page.goto(`${server.url}/${hash}`);
        await expect.poll(() => lines(page).count()).toBe(2);
        // One line where there is room, two of small text beside a long name in a pane.
        expect(Math.max(...(await heights(page)))).toBeLessThanOrEqual(hash.startsWith("#/t/") ? 28 : 40);
        const [approved, declined] = [lines(page).nth(0), lines(page).nth(1)];
        expect(await approved.innerText()).toContain("May I switch on page options, for your account only?");
        expect(await approved.innerText()).not.toContain("+ note");
        expect(await declined.innerText()).toMatch(new RegExp(`${owner.handle}\\s+declined[^]*May I delete the old copy\\?[^]*\\+ note`));

        const button = declined.getByRole("button", { expanded: false });
        await button.press("Enter");
        const details = declined.locator("[data-decision-details]");
        // What was decided on is on record as it was seen, marks included (T-2710), and so is what was added.
        await details.getByText("- **What it cannot do:** nothing goes to production").waitFor();
        expect(await details.locator("strong, li").count()).toBe(0);
        const shown = (await details.innerText()).replaceAll("\u00a0", " ");
        for (const line of LONG.split("\n").filter(Boolean)) expect(shown).toContain(line);
        expect(shown).toContain("Keep it for **a week**.");
        expect(shown).toContain(`${owner.handle} added`);
        // The other one stays as it was, and the same key closes this one again.
        expect(await approved.locator("[data-decision-details]").count()).toBe(0);
        await declined.getByRole("button", { expanded: true }).press("Enter");
        await details.waitFor({ state: "detached" });
        expect(Math.max(...(await heights(page)))).toBeLessThanOrEqual(40);
      }
    } finally {
      await context.close();
    }
  });

  it("keeps requests apart in the narrowest side pane, beside a long name and a note", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const ref = await newTask(api, agent);
    const numbers = [311, 312, 313];
    for (const number of numbers) {
      await decide(api, agent, ref, `May I merge PR #${number} (https://github.com/keel/harbor/pull/${number}) once its CI is green?\n\nIt is one of three.`, "approve", "Once CI is green.");
    }
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board?task=${ref}`);
      await expect.poll(() => lines(page).count()).toBe(3);
      const handle = page.getByRole("separator", { name: "Resize side panel" });
      for (let press = 0; press < 10; press += 1) await handle.press("ArrowRight");
      await expect.poll(async () => Math.round((await page.locator("[data-side-pane]").boundingBox())!.width)).toBe(320);
      // What can be read of each request, up to where it is cut, holds its number. The time ends before the arrow.
      const read = await lines(page).evaluateAll((all) => all.map((line) => {
        const words = line.ownerDocument.createTreeWalker(line, 4);
        let text = words.nextNode()!;
        while (!text.textContent!.includes("PR #")) text = words.nextNode()!;
        const range = line.ownerDocument.createRange();
        const start = text.textContent!.indexOf("PR #");
        range.setStart(text, start);
        range.setEnd(text, start + 7);
        const box = text.parentElement!.getBoundingClientRect();
        // The three dots take about ten pixels of what is cut.
        const shown = range.getBoundingClientRect().right <= box.right - 10 ? range.toString() : "cut";
        const [time, arrow] = [line.querySelector("time")!, line.querySelector("button")!.lastElementChild!].map((each) => each.getBoundingClientRect());
        return { shown, clear: time!.right <= arrow!.left };
      }));
      expect(read).toEqual(numbers.map((number) => ({ shown: `PR #${number}`, clear: true })));
      expect(await heights(page)).toEqual([38, 38, 38]);
    } finally {
      await context.close();
    }
  });

  it("puts earlier decisions away on a phone, with lines tall enough to tap", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent } },
  }) => {
    const ref = await newTask(api, agent);
    for (const version of [1, 2, 3, 4]) await decide(api, agent, ref, `Ship 0.1.${version}?`, "approve");
    await decide(api, agent, ref, LONG, "approve", "Only for me.");
    const context = await browser.newContext({ serviceWorkers: "block", isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${ref}`);
      await expect.poll(() => lines(page).count()).toBe(3);
      expect(await lines(page).first().innerText()).toContain("Ship 0.1.3?");
      expect(await heights(page)).toEqual([40, 40, 40]);
      const last = lines(page).last();
      await last.getByRole("button").tap();
      await last.getByText("Only for me.", { exact: true }).waitFor();
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(true);
      await page.getByRole("button", { name: "Show 2 earlier decisions" }).tap();
      await expect.poll(() => lines(page).count()).toBe(5);
      expect(await lines(page).first().innerText()).toContain("Ship 0.1.1?");
      // What was open stays open.
      expect(await last.locator("[data-decision-details]").count()).toBe(1);
      await page.getByRole("button", { name: "Show less" }).first().tap();
      await expect.poll(() => lines(page).count()).toBe(3);
    } finally {
      await context.close();
    }
  });
});
