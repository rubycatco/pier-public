import { expect } from "vitest";

import { conversationMembers } from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import type { AskOwnerResponse, MessageDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Someday on Decisions", () => {
  it("keeps decisions in reach beside a question, one approval and an empty queue, then restores the whole conversation", { timeout: 90_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { agent, owner } = workspace;
    const channel = `#${workspace.channelName}`;
    const topic = (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Who reviews the release?" })).message;
    const thread = `${channel}:${topic.conv_seq}`;
    const asks: MessageDto[] = [];
    for (const handle of ["east", "west"]) {
      const admin = await database.db.transaction(async (tx) => {
        const actor = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
        await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: actor.id });
        return actor;
      });
      // Two agents ask in the same thread. The second has seen the first request.
      const response = await fetch(`${server.url}/api/conversations/${encodeURIComponent(thread)}/requests`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json", "x-pier-seen-seq": String(asks.at(-1)?.conv_seq ?? 0) },
        body: JSON.stringify({
          action: { kind: "create_agent", handle, runtime: "claude", runner: `laptop-${owner.handle}` },
          reason: "Review the release.",
        }),
      });
      expect(response.status).toBe(201);
      asks.push(((await response.json()) as AskOwnerResponse).message);
    }
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Choose the format", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_for: owner.handle, waiting_on: "answer", waiting_note: "Which format?",
      waiting_options: ["Text", "HTML", "Markdown", "PDF"].map(text => ({ text })),
    }, agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      // Tasks can arrive before the inbox. Open the approval by id instead of assuming it was selected.
      await page.goto(`${server.url}/#/board`);
      const first = asks[0]!.id;
      await page.locator(`[data-waiting-request="${first}"] .overview-subject a`).click();
      const saved = page.getByRole("region", { name: /Someday/ });
      const later = (id: string) => page.locator(`[data-decision="${id}"] .decision-top [data-later-menu]`);
      const someday = page.getByRole("menuitem", { name: /Someday/ });
      await later(first).waitFor();
      await page.getByRole("navigation", { name: "Decision queue" }).getByRole("button", { name: /Create agent @west/ }).click();
      await later(asks[1]!.id).click();
      await page.getByText("All 2 approvals here").waitFor();
      await someday.click();
      // The reader chose Later. A withdrawal from another page would keep the selected request in place.
      await page.locator(`[data-decision="${task.ref}"]`).waitFor();
      expect(await page.locator("[data-request-left]").count()).toBe(0);
      await expect.poll(() => saved.getByRole("link").count()).toBe(2);
      for (const message of asks) {
        await saved.locator(`a[href$="?m=${message.conv_seq}"]`).waitFor();
      }
      const heading = saved.getByRole("heading");
      const box = (await heading.boundingBox())!;
      expect(box.y + box.height).toBeLessThan(900);
      expect(box.x).toBeGreaterThan((await page.locator(".decision-material").boundingBox())!.x);
      await later(task.ref).click();
      await someday.click();
      const harbor = page.locator('[data-all-clear="hero"]');
      await harbor.getByText("All clear.", { exact: true }).waitFor();
      await expect.poll(() => saved.getByRole("link").count()).toBe(3);
      expect(await saved.innerText()).toContain(task.title);
      expect(await page.locator("[data-decision]").count()).toBe(0);
      const checkSaved = async (phone: boolean) => {
        const picture = (await harbor.boundingBox())!;
        const title = (await heading.boundingBox())!;
        expect(title.y + title.height).toBeLessThan(page.viewportSize()!.height);
        if (phone) expect(title.y).toBeGreaterThanOrEqual(picture.y + picture.height);
        else expect(title.x).toBeGreaterThan(picture.x + picture.width / 2);
      };
      await checkSaved(false);
      await page.setViewportSize({ width: 375, height: 812 });
      await checkSaved(true);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole("group", { name: "Board view" }).getByRole("button", { name: "Overview", exact: true }).click();
      const upcoming = page.locator("#board-column-upcoming-list");
      await expect.poll(() => upcoming.getByText("Someday", { exact: true }).count()).toBe(3);
      expect(await upcoming.getByRole("button", { name: /Bring back all/ }).count()).toBe(2);
      expect(await upcoming.locator('time[datetime^="9999"], [title*="9999"]').count()).toBe(0);
      await page.goto(`${server.url}/#/board?view=decisions`);
      await page.reload();
      await saved.getByRole("button", { name: /Bring back all/ }).first().click();
      await expect.poll(() => saved.getByRole("link").count()).toBe(1);
      const switches = page.getByRole("navigation", { name: "Switch requests" });
      await expect.poll(() => switches.innerText()).toContain("of 2");
      await page.locator('[data-waiting-request] [data-request-option="declined"]').click();
      await expect.poll(() => switches.innerText()).toContain("of 1");
      const request = (await page.locator("[data-waiting-requests]").boundingBox())!;
      expect((await heading.boundingBox())!.x).toBeGreaterThan(request.x + request.width);
      await page.setViewportSize({ width: 375, height: 812 });
      await expect.poll(async () => (await heading.boundingBox())!.y).toBeGreaterThan((await page.locator("[data-waiting-requests]").boundingBox())!.y);
      await saved.getByRole("button", { name: `Bring back ${task.ref} now` }).click();
      await saved.waitFor({ state: "detached" });
      await expect.poll(() => switches.innerText()).toContain("of 2");

      // Picking a Task from the queue and putting it off also moves straight to the remaining approval.
      await page.getByRole("navigation", { name: "Decision queue" }).getByRole("button", { name: /Choose the format/ }).click();
      await later(task.ref).click();
      await someday.click();
      await saved.getByRole("link", { name: /Choose the format/ }).waitFor();
      await page.locator("[data-waiting-requests]").waitFor();
      expect(await page.locator("[data-request-left]").count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});
