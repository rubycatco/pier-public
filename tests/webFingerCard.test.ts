/**
 * End-to-end WebKit verification of UNIX `finger` / `.plan` member popover cards
 * opened from message sender headers in `MessageList` and valid `@mention` pills
 * in `Markdown`, across desktop (`1280x800`) and phone (`375x812`) viewports (T-174).
 */

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { acknowledgeDeliveries } from "../packages/server/src/runs/runLifecycle.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describeWeb("UNIX finger / .plan member popover cards in WebKit (T-174)", () => {
  const busyAgentHandle = "keel";
  const idleAgentHandle = "sam";
  let runnerName = "";
  let taskRef = "";
  let rootSeq = 0;

  it.beforeAll(async ({ web: { api: apiCall, database, workspace } }) => {
    runnerName = `laptop-${workspace.owner.handle}`;
    const { keel, sam } = await database.db.transaction(async (tx) => {
      const busyAgent = await createActor(tx, "agent", {
        handle: busyAgentHandle,
        displayName: "Keel Harbor",
        role: "admin",
        runtime: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        description: "Keeps the harbor chart tidy and reviews UI craft.",
        defaultRunnerId: workspace.runnerId,
      });
      const idleAgent = await createActor(tx, "agent", {
        handle: idleAgentHandle,
        displayName: "Sam Idle",
        role: "member",
        runtime: "codex",
        defaultRunnerId: workspace.runnerId,
      });
      await tx.insert(schema.conversationMembers).values([
        { conversationId: workspace.channelId, actorId: busyAgent.id },
        { conversationId: workspace.channelId, actorId: idleAgent.id },
      ]);
      return { keel: busyAgent, sam: idleAgent };
    });

    const channel = `#${workspace.channelName}`;
    const createdTask = await apiCall<{ task: { id: string; ref: string; workroom_conversation_id: string } }>(
      "POST",
      "/api/tasks",
      {
        title: "Polish harbor member cards",
        home: channel,
        assignee: busyAgentHandle,
      },
    );
    taskRef = createdTask.task.ref;

    // Give the primary agent an active `running` Run on `taskRef` started 4 minutes ago.
    await database.db.insert(schema.runs).values({
      agentId: keel.id,
      taskId: createdTask.task.id,
      targetConversationId: createdTask.task.workroom_conversation_id,
      runnerId: workspace.runnerId,
      runtime: "claude",
      model: "claude-opus-4-6",
      status: "running",
      startedAt: new Date(Date.now() - 4 * 60_000),
      leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
    });

    const root = await apiCall<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: `Checking in with @${busyAgentHandle} on ${taskRef}.` },
    );
    rootSeq = root.message.conv_seq;

    const looping = await apiCall<{ message: { id: string; conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: `Looping in @${idleAgentHandle} for visibility.` },
    );

    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: `Status update from @${busyAgentHandle}.`, force: true },
      keel.token,
    );

    // Have `sam` read the mention, and a turn of its given it (reading alone settles nothing, T-1136), so it has no
    // queued wake and reports `Idle`.
    await apiCall(
      "GET",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      undefined,
      sam.token,
    );
    const seq = looping.message.conv_seq;
    await database.db.transaction((tx) =>
      acknowledgeDeliveries(tx, sam.id, { [workspace.channelId]: { delivered: seq, shown: [{ id: looping.message.id, delivery: seq }] } }, { markRead: true }),
    );

    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: `Idle agent check-in.` },
      sam.token,
    );

    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(`${channel}:${rootSeq}`)}/messages`,
      { content: `Thread note pinging @${busyAgentHandle}.` },
    );
  }, 60_000);

  it("opens finger cards from sender headers and mention pills, lazily loads agent details, and dismisses cleanly on Escape and outside click", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const agentRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/agents/")) {
        agentRequests.push(url.pathname);
      }
    });

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });

      // Clicking the owner's own sender header opens a compact human finger card without fetching `/api/agents/*`.
      const ownerHandle = workspace.owner.handle;
      const humanHeaderTrigger = page.locator(`button[data-finger-trigger="${ownerHandle}"]`).first();
      await humanHeaderTrigger.waitFor();
      await humanHeaderTrigger.click();
      const humanCard = page.locator(`[data-finger-card="${ownerHandle}"]`);
      await humanCard.waitFor();
      expect(await humanCard.textContent()).toContain(`finger @${ownerHandle}`);
      expect(await humanCard.textContent()).toContain("owner");
      expect(await humanCard.locator("[data-finger-host]").count()).toBe(0);
      expect(await humanCard.locator("[data-finger-plan]").count()).toBe(0);
      expect(agentRequests).toEqual([]);

      // Dismissing via outside click closes the card cleanly.
      await page.mouse.click(20, 20);
      await humanCard.waitFor({ state: "hidden" });

      // Clicking an active agent's sender header lazily fetches `/api/agents/:handle` and shows host, runtime/model, live duty, .plan, and quick links.
      const agentHeaderTrigger = page
        .locator(`li button[data-finger-trigger="${busyAgentHandle}"]:not([data-pier-mention])`)
        .first();
      await agentHeaderTrigger.waitFor();
      await agentHeaderTrigger.click();
      const agentCard = page.locator(`[data-finger-card="${busyAgentHandle}"]`);
      await agentCard.waitFor();
      await expect
        .poll(() => agentCard.locator("[data-finger-host]").textContent())
        .toBe(runnerName);
      expect(agentRequests).toContain(`/api/agents/${busyAgentHandle}`);
      expect(await agentCard.locator("[data-finger-runtime]").textContent()).toContain(
        "Claude Code · claude-opus-4-6 (high)",
      );
      const dutyText = (await agentCard.locator('[data-finger-duty="working"]').textContent()) ?? "";
      expect(dutyText).toContain(`Working on ${taskRef}`);
      expect(await agentCard.locator("[data-finger-plan]").textContent()).toBe(
        "Keeps the harbor chart tidy and reviews UI craft.",
      );
      expect(await agentCard.locator('a[data-finger-action="dm"]').getAttribute("href")).toBe(
        `#/dm/${busyAgentHandle}`,
      );
      expect(await agentCard.locator('a[data-finger-action="details"]').getAttribute("href")).toBe(
        `#/dm/${busyAgentHandle}?details=1`,
      );

      // Escape closes the popover and restores focus to the trigger.
      await page.keyboard.press("Escape");
      await agentCard.waitFor({ state: "hidden" });
      expect(await agentHeaderTrigger.evaluate((el) => el.ownerDocument.activeElement === el)).toBe(true);

      // Idle agent without a description renders `Idle` and `No plan.` when opened from its mention pill via keyboard.
      const idleMention = page
        .locator(`button[data-pier-mention="other"][data-finger-trigger="${idleAgentHandle}"]`)
        .first();
      await idleMention.focus();
      await page.keyboard.press("Enter");
      const idleCard = page.locator(`[data-finger-card="${idleAgentHandle}"]`);
      await idleCard.waitFor();
      expect(await idleCard.locator('[data-finger-duty="idle"]').textContent()).toContain("Idle");
      expect(await idleCard.locator("[data-finger-plan]").textContent()).toBe("No plan.");
      await page.keyboard.press("Escape");
      await idleCard.waitFor({ state: "hidden" });

      // Clicking Agent details inside the card navigates to `#/dm/<handle>?details=1` and closes the popover.
      await agentHeaderTrigger.click();
      await agentCard.waitFor();
      await agentCard.locator('a[data-finger-action="details"]').click();
      await page.waitForURL(`**/#/dm/${encodeURIComponent(busyAgentHandle)}?details=1`);
      expect(await agentCard.count()).toBe(0);

      // Inside an open Thread side pane, pressing Escape dismisses ONLY the finger card while keeping the Thread pane open.
      await page.goto(
        `${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${rootSeq}`)}`,
        { waitUntil: "networkidle" },
      );
      const threadPane = page.locator('section[aria-label^="Thread"]');
      await threadPane.waitFor();
      const threadMention = threadPane
        .locator(`button[data-pier-mention="other"][data-finger-trigger="${busyAgentHandle}"]`)
        .last();
      await threadMention.click();
      await agentCard.waitFor();
      await page.keyboard.press("Escape");
      await agentCard.waitFor({ state: "hidden" });
      expect(await threadPane.isVisible()).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("clamps the finger card within a 375x812 phone viewport without horizontal overflow", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent: IPHONE_USER_AGENT,
    });
    const page = await context.newPage();

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });

      const avatarTrigger = page.locator(`button[data-finger-avatar-trigger="${busyAgentHandle}"]`).first();
      await avatarTrigger.waitFor();
      await avatarTrigger.tap();

      const card = page.locator(`[data-finger-card="${busyAgentHandle}"]`);
      await card.waitFor();
      await expect
        .poll(() => card.locator("[data-finger-host]").textContent())
        .toBe(runnerName);

      const bounds = await card.boundingBox();
      expect(bounds).not.toBeNull();
      if (bounds !== null) {
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.y).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(375);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(812);
      }

      const overflow = (await page.evaluate(`({
        clientWidth: document.documentElement.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      })`)) as { clientWidth: number; docScrollWidth: number; bodyScrollWidth: number };
      expect(overflow.clientWidth).toBe(375);
      expect(overflow.docScrollWidth).toBeLessThanOrEqual(375);
      expect(overflow.bodyScrollWidth).toBeLessThanOrEqual(375);

      await card.locator('button[aria-label="Close member card"]').tap();
      await card.waitFor({ state: "hidden" });
    } finally {
      await context.close();
    }
  }, 60_000);
});
