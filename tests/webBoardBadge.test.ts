import { expect } from "vitest";

import type { InboxResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Board navigation (T-1372)", () => {
  it("counts decisions on desktop and phone, leaving an unread Backlog mention in Activity after both decisions", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace: { agent, channelName, owner } },
  }) => {
    const make = async (title: string, home?: string) =>
      (await api<TaskResponse>("POST", "/api/tasks", { title, home, assignee: agent.handle })).task.ref;
    const backlog = await make("Plan the upgrade");
    await api("PATCH", `/api/tasks/${backlog}`, { status: "backlog" });
    await api("POST", `/api/conversations/${backlog}/messages`, { content: `@${owner.handle} which version?`, force: true }, agent.token);
    const ask = async (kind: "answer" | "approval") => {
      const ref = await make(`Wait for an ${kind}`, kind === "answer" ? `#${channelName}` : undefined);
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${ref}`, {
        status: "waiting", waiting_on: kind, waiting_for: owner.handle,
        ...(kind === "approval" ? {
          waiting_note: "Can we ship?",
          waiting_options: [{ text: "Ship", decision: "approved" }, { text: "Hold", decision: "declined" }],
        } : {
          waiting_note: "Choose the release plan.",
          waiting_questions: [
            { text: "When?", options: [{ text: "Today" }, { text: "Tomorrow" }] },
            { text: "Which build?", options: [{ text: "Stable" }, { text: "Beta" }] },
          ],
        }),
      }, agent.token);
      return ref;
    };
    const question = await ask("answer");
    const approval = await ask("approval");
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board?home=${channelName}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Overview", exact: true }).click();
      const board = page.locator('a[data-sidebar-row][href^="#/board"]');
      const badge = board.locator(".action-badge");
      const requests = page.locator('[data-desk-section="requests"]');
      await requests.locator(`[data-task-card="${question}"]`).waitFor();
      // A channel counts its own decisions. The navigation link always leads to the global list.
      expect(await requests.getByRole("listitem").count()).toBe(1);
      expect(await page.getByRole("button", { name: "Decisions 1" }).isVisible()).toBe(true);
      expect(await badge.innerText()).toMatch(/^Decisions\s*2$/);
      expect(await board.getAttribute("href")).toBe("#/board?view=decisions");
      await board.dblclick();
      const decision = requests.locator("[data-decision]");
      await decision.waitFor();
      const first = await decision.getAttribute("data-decision");
      const second = first === approval ? question : approval;
      expect(await decision.getByText("1 of 2", { exact: true }).isVisible()).toBe(true);
      // A mouse click can leave focus on the sidebar link instead of the decision title.
      await board.focus();
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => decision.getAttribute("data-decision")).toBe(second);
      await page.keyboard.press("ArrowUp");
      await expect.poll(() => decision.getAttribute("data-decision")).toBe(first);
      expect(await page.getByRole("button", { name: "Decisions 2" }).isVisible()).toBe(true);

      await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).click();
      await page.getByRole("option", { name: "Nobody's" }).click();
      await requests.getByText("No requests in this view.").waitFor();
      await board.click();
      await decision.getByText("1 of 2", { exact: true }).waitFor();
      if (await decision.getAttribute("data-decision") !== question) await decision.getByRole("button", { name: "Next request" }).click();
      await page.getByRole("radio", { name: "Today" }).click();
      await page.getByRole("radio", { name: "Stable" }).click();
      await page.getByRole("button", { name: "Send answers" }).click();
      await expect.poll(() => badge.innerText(), { timeout: 3000 }).toMatch(/^Decisions\s*1$/);
      await page.locator(`[data-decision="${approval}"]`).waitFor();

      await page.setViewportSize({ width: 390, height: 844 });
      const phone = page.locator('[data-mobile-nav="board"]');
      await phone.waitFor();
      expect(await phone.getAttribute("aria-label")).toBe("Board, Decisions, 1");
      await page.getByRole("button", { name: "Overview", exact: true }).click();
      await requests.locator(`[data-task-card="${approval}"]`).waitFor();
      expect(await phone.getAttribute("href")).toBe("#/board?view=decisions");
      await phone.dblclick();
      await page.getByRole("button", { name: "Approve: Ship" }).waitFor();
      expect((await api<TaskResponse>("GET", `/api/tasks/${approval}`)).task.status).toBe("waiting");
      await page.getByRole("button", { name: "Approve: Ship" }).click();
      await expect.poll(() => phone.getAttribute("aria-label"), { timeout: 3000 }).toBe("Board");
      await page.getByText("All clear.", { exact: true }).waitFor();
      expect(await phone.getAttribute("href")).toBe("#/board");
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(await board.getAttribute("href")).toBe("#/board");
      expect(await badge.count()).toBe(0);
      expect((await api<InboxResponse>("GET", "/api/inbox")).board?.needs_me).toBe(1);
      await page.goto(`${server.url}/#/activity`);
      await page.locator(`[data-request-target="${backlog}"]`).waitFor();
    } finally {
      await context.close();
    }
  });
});
