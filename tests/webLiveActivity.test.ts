import { expect } from "vitest";

import type { RunDto, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("What Activity lists (T-547)", () => {
  it("pins a request until it is answered and lists a read Task again only when something new comes in", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { agent, owner } = workspace;
    const waitingTask = async (title: string, waiting: Record<string, string>) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", ...waiting }, agent.token);
      return task;
    };
    const ci = await waitingTask("Ship the fix", { waiting_on: "external", waiting_note: "CI on PR #348" });
    const ask = await waitingTask("Choose the target", { waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Where should this go?" });
    await api("POST", "/api/inbox/read", { kind: "task" });
    const post = (to: string, content: string, token?: string) =>
      api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(to)}/messages`, { content }, token);
    const root = await post(`#${workspace.channelName}`, "Review the upgrade");
    const thread = `#${workspace.channelName}:${root.message.conv_seq}`;
    await post(thread, "Read this first.", agent.token);
    // A Run in a read Task does not bring it back: the Board shows what is running.
    const runs: RunDto[] = [{
      agent_handle: agent.handle, id: crypto.randomUUID(), runner_id: workspace.runnerId, runner_name: "mini",
      runtime: "claude", for_task: true, status: "running", started_at: new Date().toISOString(), side_question: { available: true },
      conversation: { id: ci.workroom_conversation_id, kind: "task", name: null, target: ci.ref },
    }];
    const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, queued: [] } }));
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const row = (target: string) => page.locator(`[data-activity-target="${target}"]`);
      const requests = page.getByRole("region", { name: "Waiting on you" });
      await requests.locator(`[data-activity-target="${ask.ref}"]`).waitFor();
      await row(thread).waitFor();
      expect(await row(ci.ref).count()).toBe(0);
      expect(await page.getByRole("group", { name: "Filter live activity" }).count()).toBe(0);
      expect(await page.locator("[data-activity-target]").count()).toBe(2);

      // One click brings back what was read, in the timeline and by time, not under a group of its own.
      const unread = page.getByRole("button", { name: /Unread & waiting/ });
      expect(await unread.getAttribute("aria-pressed")).toBe("true");
      await unread.click();
      await page.locator(`section[data-activity-day="Today"] [data-activity-target="${ci.ref}"]`).waitFor();
      await unread.click();
      await expect.poll(() => row(ci.ref).count()).toBe(0);

      await post(ci.ref, "CI passed on PR #348.", agent.token);
      const fresh = page.locator(`section[data-activity-day="Today"] [data-activity-target="${ci.ref}"]`);
      await fresh.waitFor();

      // The list uses the available pane width. Only a split moves the preview below the title.
      const title = fresh.getByText("Ship the fix", { exact: true });
      const preview = fresh.getByText("CI on PR #348", { exact: true });
      const list = page.getByRole("region", { name: "Today", exact: true }).getByRole("list");
      const main = page.locator("main header").first();
      const fullWidth = (await main.boundingBox())!.width;
      expect((await list.boundingBox())!.width).toBeGreaterThanOrEqual(fullWidth - 40);
      const titleBox = (await title.boundingBox())!;
      expect((await preview.boundingBox())!.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
      await fresh.click();
      await page.locator('[data-side-pane="docked"]').getByText("CI passed on PR #348.", { exact: true }).waitFor();
      // The header narrows when the page has drawn the two panes.
      await expect.poll(async () => (await main.boundingBox())!.width, { timeout: 15_000 }).toBeLessThan(fullWidth);
      const splitWidth = (await main.boundingBox())!.width;
      expect((await list.boundingBox())!.width).toBeGreaterThanOrEqual(splitWidth - 40);
      const stacked = (await title.boundingBox())!;
      expect((await preview.boundingBox())!.y).toBeGreaterThanOrEqual(stacked.y + stacked.height);

      // Read now, it stays while open beside the list, and goes once the pane closes.
      await fresh.locator(".activity-unread").waitFor({ state: "detached" });
      await page.keyboard.press("Escape");
      await expect.poll(() => row(ci.ref).count()).toBe(0);

      // A request stays pinned though read (all Tasks were marked read above), until it is answered.
      await requests.locator(`[data-activity-target="${ask.ref}"]`).waitFor();
      await api("PATCH", `/api/tasks/${ask.ref}`, { status: "in_progress" }, agent.token);
      await expect.poll(() => requests.locator(`[data-activity-target="${ask.ref}"]`).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
