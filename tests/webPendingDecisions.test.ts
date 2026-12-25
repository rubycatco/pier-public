import { expect } from "vitest";

import { createActor } from "../packages/server/src/db/testing.ts";
import type { AskOwnerResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Answering while the list still shows the old request", () => {
  it("keeps old Task choices disabled after success", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Pick a layout", assignee: agent.handle });
    const path = `/api/tasks/${task.ref}`;
    const started = await api<TaskResponse>("PATCH", path, { status: "in_progress" }, agent.token);
    await api("PATCH", path, {
      status: "waiting", waiting_for: owner.handle, waiting_note: "Which layout?", waiting_on: "answer",
      waiting_options: [{ text: "List" }, { text: "Grid" }],
    }, agent.token);
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/inbox`, { waitUntil: "networkidle" });
      // The POST succeeds while the list still returns the earlier snapshot. No socket event will rescue it.
      await page.route(`**${path}/answer`, route => route.fulfill({ json: started }), { times: 1 });
      const button = page.getByRole("button", { name: "Answer: Grid" });
      // It has only just come: `networkidle` can be over before the list is drawn (T-1810).
      await button.waitFor();
      await page.waitForTimeout(600);
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/inbox");
      await button.click();
      await refreshed;
      await expect.poll(() => button.isDisabled()).toBe(true);
      expect(await page.getByRole("button", { name: "Other…", exact: true }).isDisabled()).toBe(true);
    } finally {
      await page.context().close();
      await api("PATCH", path, { status: "in_progress" }, agent.token);
    }
  });

  it("keeps a message request disabled if the inbox has not caught up with the decision", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, database, signIn, workspace } = web;
    const admin = await database.db.transaction(tx =>
      createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" }),
    );
    const { message } = await api<AskOwnerResponse>("POST", `/api/conversations/@${workspace.owner.handle}/requests`, {
      action: { kind: "create_agent", handle: "review-one", runtime: "claude", runner: `laptop-${workspace.owner.handle}` },
      reason: "Review the release.",
    }, admin.token);
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board?view=decisions`, { waitUntil: "networkidle" });
      const card = page.locator(`[data-waiting-request="${message.id}"]`);
      await page.route(`**/api/messages/${message.id}/decline`, route => route.fulfill({ json: {} }));
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/inbox");
      await card.locator('[data-request-option="declined"]').click();
      await refreshed;
      await expect.poll(() => card.locator("[data-request-option]:disabled").count()).toBe(2);
    } finally {
      await page.context().close();
    }
  });
});
