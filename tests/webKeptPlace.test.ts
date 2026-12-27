import { expect } from "vitest";
import type { Page } from "playwright";

import type { TaskResponse, TasksResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import { A_CHANNEL, hold, kept, PHONE, putAway, signInAndReload, textIn } from "./web/kept.ts";

describeWeb("Where Pier opens with what the browser kept (T-2117)", () => {
  it("draws the likely place at the same address, and goes where the server's lists say unless the reader took it over", { timeout: 120_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, owner } } = web;
    // One decision alone decides where the page goes: what a first try of this test left waiting is dropped.
    for (const { ref } of (await api<TasksResponse>("GET", "/api/tasks?waiting_for=me")).tasks) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Choose the flag", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    const ask = (): Promise<unknown> =>
      api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I hoist it?" }, agent.token);
    await ask();
    const context = await newContextOnDisk(PHONE);
    const card = (page: Page) => page.locator(`[data-decision="${task.ref}"]`);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      await card(page).waitFor();
      await kept(page, '["tasks","waiting on me"]', '["inbox"]', '["channels"]');
      await page.close();

      // Still waiting: the Board is there at once, and the address follows with the answer.
      let answer = await hold(context, "**/api/me");
      page = await context.newPage();
      await page.goto(server.url);
      await card(page).waitFor();
      expect(await page.evaluate("location.hash")).toBe("");
      await answer();
      await page.waitForURL("**/#/board?view=decisions");
      await card(page).waitFor();
      await page.close();

      // Decided elsewhere meanwhile, and the reader has the page in hand: it stays theirs, and says how things are now.
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      answer = await hold(context, "**/api/me");
      page = await context.newPage();
      await page.goto(server.url);
      await card(page).waitFor();
      await page.keyboard.press("Shift");
      await page.waitForURL("**/#/board?view=decisions");
      await answer();
      await card(page).waitFor({ state: "detached" });
      await page.waitForTimeout(500);
      expect(await page.evaluate("location.hash")).toBe("#/board?view=decisions");
      await page.close();

      // Asked and decided again, and nobody touches it: the page ends where it would without anything kept.
      await ask();
      page = await context.newPage();
      await page.goto(server.url);
      await card(page).waitFor();
      await page.waitForURL("**/#/board?view=decisions");
      await expect.poll(() => textIn(page), { timeout: 10_000 }).toContain("May I hoist it?");
      await page.waitForTimeout(600);
      await putAway(page);
      await page.close();
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
      answer = await hold(context, "**/api/me");
      page = await context.newPage();
      await page.goto(server.url);
      await card(page).waitFor();
      await answer();
      await card(page).waitFor({ state: "detached" });
      await page.waitForTimeout(500);
      expect(await page.evaluate("location.hash")).not.toContain("decisions");
    } finally {
      await context.close();
    }
  });

  it("offline stays on what it kept, and offers the drafts of a place it did not keep", { timeout: 60_000 }, async ({ web }) => {
    const { api, newContextOnDisk, server, signIn, workspace: { agent, channelName } } = web;
    await api("POST", `/api/conversations/%23${channelName}/messages`, { content: "Read me at sea." }, agent.token);
    const context = await newContextOnDisk(PHONE);
    try {
      let page = await context.newPage();
      await signInAndReload(page, signIn);
      await page.goto(`${server.url}/#/dm/${agent.handle}`);
      await page.locator(`textarea[aria-label="Message @${agent.handle}"]`).fill("Only here");
      await page.goto(`${server.url}/#/c/${channelName}`);
      await page.getByText("Read me at sea.").first().waitFor();
      await kept(page, A_CHANNEL);
      await page.close();

      await context.route("**/api/**", (route) => route.abort());
      page = await context.newPage();
      await page.goto(`${server.url}/#/c/${channelName}`);
      await page.getByText("Read me at sea.").first().waitFor();
      const drafts = page.getByRole("button", { name: "Open saved drafts" });
      await drafts.waitFor();
      expect(await page.getByText("Read me at sea.").count()).toBeGreaterThan(0);
      await drafts.tap();
      await page.getByRole("button", { name: "Reconnect" }).waitFor();
      expect(await page.locator("body").innerText()).toContain(agent.handle);

      page = await context.newPage();
      await page.goto(`${server.url}/#/dm/${agent.handle}`);
      await page.getByRole("button", { name: "Reconnect" }).waitFor();
      const inputs = await page.locator("textarea").evaluateAll((all) => all.map((each) => each.value));
      expect(inputs).toContain("Only here");
    } finally {
      await context.close();
    }
  });
});
