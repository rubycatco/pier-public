import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import { taskReportHelpers, THREADS_HASH } from "./web/taskReports.ts";

describeWeb("Task reports on channel reply bars in WebKit", () => {
  it("reads nothing out of view or scrolled past, nor what a reply joins before its time is up", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = taskReportHelpers(api, agent, channel);
    const above = await post(channel, "Far above.");
    const aboveRef = await makeTask(above.conv_seq, "Far above");
    for (let n = 0; n < 30; n += 1) await post(channel, `Filler ${n}\n\nwith a second paragraph.`);
    const last = await post(channel, "At the end.");
    const lastRef = await makeTask(last.conv_seq, "At the end");

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 700 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const line = (seq: number) => page.locator(`a[data-reply-bar="${seq}"] [data-task-report]`);
      await update(aboveRef, { status: "done", result: "Above is in." });
      await update(lastRef, { status: "done", result: "The end is in." });
      await line(last.conv_seq).waitFor();
      // A reply comes within the second: the thread is then read by opening it.
      await post(`${channel}:${last.conv_seq}`, "One more thing.", agent.token);
      await expect.poll(() => page.locator(`a[data-reply-bar="${last.conv_seq}"]`).textContent()).toContain("One more thing.");
      await page.waitForTimeout(2_000);
      expect(await unreadOf(last.conv_seq)).toBeGreaterThanOrEqual(1);
      expect(await unreadOf(above.conv_seq)).toBe(1);

      await line(above.conv_seq).scrollIntoViewIfNeeded();
      await expect.poll(() => unreadOf(above.conv_seq), { timeout: 10_000 }).toBe(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("drops a reopened Task from a thread preview even when the board lists omit it", async ({
    web: { api, browser, server, signIn, workspace: { agent, channelName } },
  }) => {
    const channel = `#${channelName}`;
    const { post, update, makeTask } = taskReportHelpers(api, agent, channel);
    const root = await post(channel, "How did the build go?");
    const thread = `${channel}:${root.conv_seq}`;
    const reply = await post(thread, "I will check.", agent.token);
    // The channel does not contain the Task's origin message or its projections.
    const ref = await makeTask(reply.conv_seq, "Check the build", thread);
    await update(ref, { status: "done", result: "It passed." });
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      // Leave lookups by origin and reference intact, but omit the Task from both board lists.
      await page.route(/\/api\/tasks\?status=(backlog|done)[^&]*&limit=/, (route) =>
        route.fulfill({ json: { tasks: [], truncated: true } }));
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const bar = page.locator(`[data-reply-bar="${root.conv_seq}"]`);
      const reports = () => bar.locator("[data-task-report]").allTextContents();
      await expect.poll(reports).toEqual([`${ref} is done: It passed.`]);
      await update(ref, { status: "todo" });
      await expect.poll(reports).toEqual([]);
      expect(await bar.textContent()).toContain("I will check.");

      // A subsequent completion arrives via the live preview request, not the initial page.
      await update(ref, { status: "in_progress" });
      await update(ref, { status: "done", result: "Passed again." });
      await expect.poll(reports).toEqual([`${ref} is done: Passed again.`]);
      await update(ref, { status: "todo" });
      await expect.poll(reports).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps a Task result unread behind a floating thread until the channel is uncovered", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = taskReportHelpers(api, workspace.agent, channel);
    const other = await post(channel, "Open this thread.");
    const thread = `${channel}:${other.conv_seq}`;
    await post(thread, "Stay here.", workspace.agent.token);
    const { conv_seq: seq } = await post(channel, "How did the checks go?");
    const ref = await makeTask(seq, "Run the checks");
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1279, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(thread)}`);
      await page.locator('[data-side-pane="floating"]').waitFor();
      await update(ref, { status: "done", result: "All checks passed." });
      const bar = page.locator(`a[data-reply-bar="${seq}"]`);
      await bar.locator("[data-task-report]").filter({ hasText: "All checks passed." }).waitFor();
      await expect.poll(() => bar.getAttribute("data-thread-tone")).toBe("unread");
      // The row intersects the viewport, but the pane covers it for longer than the read delay.
      await page.waitForTimeout(1_500);
      expect(await unreadOf(seq)).toBe(1);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator('[data-side-pane="docked"]').waitFor();
      await expect.poll(() => unreadOf(seq), { timeout: 10_000 }).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("addresses each waiting report only to the person being asked in a shared channel", async ({
    web: { api, database, browser, server, signIn, workspace },
  }) => {
    const member = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "human", { role: "member" });
      await tx.insert(schema.conversationMembers).values({ conversationId: workspace.channelId, actorId: actor.id });
      return actor;
    });
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask } = taskReportHelpers(api, workspace.agent, channel);
    const root = await post(channel, "Check the phone layout before release.", member.token);
    const target = `${channel}:${root.conv_seq}`;
    const question = await makeTask(root.conv_seq, "Check the header");
    const approval = await makeTask(root.conv_seq, "Release the header");
    await update(question, { status: "waiting", waiting_on: "answer", waiting_for: member.handle, waiting_note: "Is the first line visible?" });
    await update(approval, { status: "waiting", waiting_on: "approval", waiting_for: workspace.owner.handle, waiting_note: "May I ship?" });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page, member.token);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const bar = page.locator(`a[data-reply-bar="${root.conv_seq}"]`);
      const expected = [
        `${question} waits for your answer: Is the first line visible?`,
        `${approval} waits for approval: May I ship?`,
      ];
      await expect.poll(() => bar.locator("[data-task-report]").allTextContents()).toEqual(expected);
      expect(await bar.getAttribute("aria-label")).toContain(expected.join(", "));
      // Only the reader's question and waiting mark get the attention color, not the Task ref or its neighbor.
      const mine = bar.locator(".text-you");
      expect(await mine.allTextContents()).toEqual(["waits for your answer: Is the first line visible?"]);
      expect(await mine.locator('[data-you-dot]').count()).toBe(1);

      // Keep Threads narrow so it does not open and read the first thread before we check Activity.
      for (const [hash, attr] of [[THREADS_HASH, "data-thread-row"], ["#/activity", "data-activity-target"]] as const) {
        await page.goto(`${server.url}/${hash}`);
        const lines = page.locator(`a[${attr}="${target}"] [data-task-report]`);
        await expect.poll(() => lines.allTextContents(), { timeout: 10_000, message: hash }).toEqual(expected);
        expect(await lines.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("title")))).toEqual(expected);
        expect(await lines.locator(".text-you").allTextContents()).toEqual(["waits for your answer: Is the first line visible?"]);
      }
    } finally {
      await context.close();
    }
  }, 90_000);
});
