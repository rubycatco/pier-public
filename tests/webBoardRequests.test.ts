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
      expect(await requests.getByRole("heading").innerText()).toMatch(/Waiting on you\s*7/);
      const last = (await rows.last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(803);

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
});
