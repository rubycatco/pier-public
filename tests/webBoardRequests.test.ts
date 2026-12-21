import { expect } from "vitest";

import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Desktop Board requests (T-1096)", () => {
  it("keeps the full question beside one-click answers and separates a Later answer from the reminder", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, owner } },
  }) => {
    const note = "When should we switch to the new export format? We have checked the sample output and can switch today or wait for the next scheduled run. The switch affects all reports.";
    for (let i = 1; i <= 7; i++) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: `Choose the export date for group ${i}`, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: note,
        waiting_options: [{ text: "Today" }, { text: "Later" }],
      }, agent.token);
    }

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1475, height: 803 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const requests = page.locator('[data-desk-section="requests"]');
      const rows = requests.getByRole("listitem");
      await rows.nth(6).waitFor();
      expect(await requests.getByRole("heading").innerText()).toMatch(/Decisions\s*7/);
      const last = (await rows.last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(803);

      expect(await requests.locator("[data-later-menu], a.overview-ref").count()).toBe(0);
      const row = rows.nth(2);
      const ref = await row.locator("[data-task-card]").getAttribute("data-task-card");
      expect(await row.locator(`[data-who="${agent.handle}"]`).count()).toBe(1);
      const prompt = (await row.locator(".overview-note").boundingBox())!;
      const title = (await row.locator("[data-task-card]").boundingBox())!;
      expect(prompt.y + prompt.height).toBeLessThanOrEqual(title.y);
      const next = await rows.nth(3).locator("[data-task-card]").getAttribute("data-task-card");
      await row.locator("[data-task-card]").click();
      const current = page.locator(`[data-decision="${ref}"]`);
      const question = current.locator(".decision-note");
      expect(await question.innerText()).toBe(note);
      expect(await question.evaluate((node) => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      const later = current.getByRole("button", { name: "Answer: Later" });
      const reminder = current.getByRole("button", { name: `Later: put off ${ref}` });
      await later.waitFor();
      expect(await current.getByText("Preset replies send immediately.").isVisible()).toBe(true);
      const first = (await current.getByRole("button", { name: "Answer: Today" }).boundingBox())!;
      const second = (await later.boundingBox())!;
      expect(first.y + first.height).toBeLessThan(second.y);
      expect(second.y + second.height).toBeLessThan((await current.getByRole("button", { name: "Other…" }).boundingBox())!.y);
      expect((await reminder.boundingBox())!.y).toBeLessThan((await question.boundingBox())!.y);
      expect((await question.boundingBox())!.x).toBeLessThan((await later.boundingBox())!.x);
      await reminder.click();
      await page.getByRole("menuitem", { name: "1 hour" }).waitFor();
      await page.keyboard.press("Escape");
      await later.click();
      await page.locator(`[data-decision="${next}"]`).waitFor();
      expect(await page.getByRole("navigation", { name: "Other requests" }).getByRole("button").count()).toBe(5);
      await page.getByRole("button", { name: "Overview", exact: true }).click();
      await expect.poll(() => rows.count()).toBe(6);
      const { task } = await api<TaskResponse>("GET", `/api/tasks/${ref}`);
      expect(task.status).toBe("in_progress");
    } finally {
      await context.close();
    }
  });

  it("keeps each request's title, Home, unread count and age apart at every width (T-1336)", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, channelName, owner } },
  }) => {
    // Two Homes, so each line names its own, and a reply on each, so each has an unread count.
    await api("POST", "/api/channels", { name: "harbour-release-planning", private: false, members: [agent.handle] });
    const refs: string[] = [];
    for (const home of ["#harbour-release-planning", `#${channelName}`]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Group the board by assignee or by status by default?", assignee: agent.handle, home });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, {
        status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Answer 3 questions about the default grouping.",
        waiting_options: [{ text: "Assignee" }, { text: "Status" }],
      }, agent.token);
      await api("POST", `/api/conversations/${task.ref}/messages`, { content: "The questions are in the brief." }, agent.token);
      refs.push(task.ref);
    }
    // The overview 896px wide (two columns, the left one 572px), 848px (one column), and 480px; a laptop's, where the
    // left column is 760px; and a phone's.
    const sizes = [
      { width: 1224, height: 800, tiers: 3 }, { width: 1176, height: 800, tiers: 2 }, { width: 504, height: 800, tiers: 3 },
      { width: 1475, height: 803, tiers: 2 }, { width: 390, height: 844, tiers: 3, isMobile: true, hasTouch: true },
    ];
    for (const { tiers, ...size } of sizes) {
      const { width, height, ...touch } = size;
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height }, ...touch });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        const requests = page.locator('[data-desk-section="requests"]');
        for (const ref of refs) {
          const row = requests.getByRole("listitem").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
          await row.waitFor();
          const box = async (selector: string) => {
            const found = await row.locator(selector).first().boundingBox();
            if (found === null) throw new Error(`${selector} should show at ${width}px`);
            return found;
          };
          const line = await box(".overview-line");
          const cells = {
            title: await box("[data-task-card]"), home: await box(".overview-home"), badge: await box(".overview-badge"),
            who: await box(".overview-who"), status: await box(".overview-status"), since: await box(".overview-since"),
          };
          const { title, who } = cells;
          const label = `${width}px: ${JSON.stringify(cells)}`;
          // A readable title, and nothing drawn over anything else or out of the line.
          expect(title.width, label).toBeGreaterThanOrEqual(Math.min(160, line.width / 3));
          const entries = Object.entries(cells);
          for (const [i, [a, first]] of entries.entries()) {
            expect(first.x + first.width, `${a} at ${label}`).toBeLessThanOrEqual(line.x + line.width + 0.5);
            for (const [b, second] of entries.slice(i + 1)) {
              const apart = first.x + first.width <= second.x + 0.5 || second.x + second.width <= first.x + 0.5
                || first.y + first.height <= second.y + 0.5 || second.y + second.height <= first.y + 0.5;
              expect(apart, `${a} and ${b} at ${label}`).toBe(true);
            }
          }
          // Where the column is narrow, the Task has a line of its own between the question and who asks.
          expect(title.y + title.height <= who.y + 0.5, label).toBe(tiers === 3);
        }
        // The one that has waited longest, wherever it is in the list, opens from the title of what waits (T-1192).
        const listed = await requests.locator("[data-task-card]").evaluateAll((links) => links.map((link) => link.getAttribute("data-task-card") ?? ""));
        const waits = await Promise.all(listed.map(async (ref) => ({ ref, at: Date.parse((await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.waiting_since ?? "") })));
        const longest = waits.reduce((a, b) => (b.at < a.at ? b : a));
        const oldest = page.locator("[data-board-oldest]");
        expect(await oldest.innerText()).toMatch(new RegExp(`^Oldest .+ · ${longest.ref}$`));
        expect(await oldest.getAttribute("href")).toBe(`#/t/${longest.ref}`);
      } finally {
        await context.close();
      }
    }
  });
});
