/**
 * High-density, focus-first mobile conversation list (`< 768px`) verified in WebKit
 * at `375x812` (iPhone) and `1280x800` (desktop) (T-150):
 * - Active / Unread / Mentioned / Working conversations hoisted with single-line message previews & short times.
 * - Compact horizontal `Direct messages` avatar rail (`snap-x`) preventing 12+ idle agents from flooding the screen.
 * - Compact single-line top bar (`40px`, `N working` capsule, `>= 16px` quick filter) and `32–36px` row/header density.
 * - Desktop (`>= 768px`) sidebar layout and pin controls remain untouched.
 */

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, startRun, type TestActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const INSPECT_MOBILE_FIT_SCRIPT = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const isInsideIntentionalHorizontalScroller = (element) => {
    let current = element;
    while (current !== null && current !== docEl) {
      if (current.classList.contains("snap-x")) return true;
      current = current.parentElement;
    }
    return false;
  };
  const overflowing = [];
  for (const element of document.querySelectorAll("*")) {
    if (isInsideIntentionalHorizontalScroller(element)) continue;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (style.textOverflow === "ellipsis" && style.overflowX === "hidden") continue;
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll" || element.tagName === "MAIN") &&
      element.clientWidth > 0 &&
      element.scrollWidth > element.clientWidth + 1
    ) {
      overflowing.push(element.tagName.toLowerCase() + "." + element.className);
    }
  }
  const undersized = [];
  const zoomed = [];
  for (const control of document.querySelectorAll(
    'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable="true"]'
  )) {
    const rect = control.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const fontSize = Number.parseFloat(getComputedStyle(control).fontSize);
    if (fontSize < 16) undersized.push(control.tagName.toLowerCase() + ":" + fontSize);
    control.focus();
    const scale = window.visualViewport?.scale ?? 1;
    if (scale !== 1) zoomed.push(control.tagName.toLowerCase() + ":" + scale);
  }
  return {
    clientWidth,
    docScrollWidth: docEl.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    visualScale: window.visualViewport?.scale ?? 1,
    overflowing,
    undersized,
    zoomed,
  };
})()`;

describeWeb("mobile high-density conversation list in WebKit (T-150)", () => {
  let extraAgents: TestActor[] = [];

  it.beforeAll(async ({ web: { api: apiCall, database, workspace } }) => {
    // Seed 12 extra agents so the DM list would normally exceed an entire mobile screen vertically.
    extraAgents = await database.db.transaction(async (tx) => {
      const created: TestActor[] = [];
      for (let i = 1; i <= 12; i += 1) {
        const actor = await createActor(tx, "agent", {
          displayName: `Agent ${i}`,
          role: "member",
          defaultRunnerId: workspace.runnerId,
          runtime: "claude",
        });
        await tx.insert(schema.conversationMembers).values({
          conversationId: workspace.channelId,
          actorId: actor.id,
        });
        created.push(actor);
      }
      return created;
    });

    // Create 8 channels: alerts (mentioned), dogfooding (unread), dev (working, 0 unread), plus quiet pinned & unpinned channels.
    const alertAgent = extraAgents[0]!;
    const workingChannelAgent = extraAgents[1]!;
    const dmUnreadAgent = extraAgents[2]!;
    const taskBusyAgent = extraAgents[3]!;

    for (const name of ["alerts", "dogfooding", "dev", "design", "ops", "releases", "notes", "random"]) {
      await apiCall("POST", "/api/channels", {
        name,
        private: name === "alerts",
        members: [alertAgent.handle, workingChannelAgent.handle, dmUnreadAgent.handle],
      });
    }

    // Pin #design (quiet) and #dogfooding (active/unread).
    await apiCall("POST", "/api/conversations/%23design/pin", { pinned: true });
    await apiCall("POST", "/api/conversations/%23dogfooding/pin", { pinned: true });

    // Unread message in #dogfooding, mentioned message in #alerts, and unread DM from dmUnreadAgent.
    await apiCall(
      "POST",
      "/api/conversations/%23dogfooding/messages",
      { content: "Compact mobile rows look crisp on 375px." },
      alertAgent.token,
    );
    await apiCall(
      "POST",
      "/api/conversations/%23alerts/messages",
      { content: `Urgent check @${workspace.owner.handle} on prod metrics` },
      alertAgent.token,
    );
    await apiCall(
      "POST",
      `/api/conversations/@${workspace.owner.handle}/messages`,
      { content: "DM preview without redundant handle prefix" },
      dmUnreadAgent.token,
    );

    // Start 2 active runs:
    // 1. workingChannelAgent running directly inside `#dev` (0 unread -> hoisted to Active as working).
    // 2. taskBusyAgent running on a Task (0 unread in DM -> shown working in DM rail, NOT polluting Active DM).
    const devChannel = (await apiCall<{ channels: { id: string; name: string }[] }>("GET", "/api/channels")).channels.find(
      (c) => c.name === "dev",
    )!;
    const taskCreated = await apiCall<{ task: { id: string; workroom_conversation_id: string } }>("POST", "/api/tasks", {
      title: "Background indexing task",
      home: "#design",
      assignee: taskBusyAgent.handle,
    });

    await database.db.transaction(async (tx) => {
      await startRun(tx, workspace, {
        agentId: workingChannelAgent.id,
        targetConversationId: devChannel.id,
        status: "running",
        runtime: "claude",
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
      await startRun(tx, workspace, {
        agentId: taskBusyAgent.id,
        targetConversationId: taskCreated.task.workroom_conversation_id,
        taskId: taskCreated.task.id,
        status: "running",
        runtime: "codex",
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
    });
  }, 60_000);

  it("hoists active conversations with previews, compacts 13 agents into a horizontal rail, enforces 32-36px density, filters cleanly, and preserves desktop", async ({ web: { browser, server, signIn, workspace } }) => {
    const alertAgent = extraAgents[0]!;
    const workingChannelAgent = extraAgents[1]!;
    const dmUnreadAgent = extraAgents[2]!;
    const taskBusyAgent = extraAgents[3]!;

    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent: IPHONE_USER_AGENT,
    });
    const page = await mobileContext.newPage();

    const assertMobileFit = async (label: string) => {
      const fit = (await page.evaluate(INSPECT_MOBILE_FIT_SCRIPT)) as {
        clientWidth: number;
        docScrollWidth: number;
        bodyScrollWidth: number;
        visualScale: number;
        overflowing: string[];
        undersized: string[];
        zoomed: string[];
      };
      expect(fit.clientWidth, label).toBe(375);
      expect(fit.docScrollWidth, `${label}: docScrollWidth`).toBeLessThanOrEqual(375);
      expect(fit.bodyScrollWidth, `${label}: bodyScrollWidth`).toBeLessThanOrEqual(375);
      expect(fit.overflowing, `${label}: overflowing`).toEqual([]);
      expect(fit.undersized, `${label}: undersized`).toEqual([]);
      expect(fit.zoomed, `${label}: zoomed`).toEqual([]);
      expect(fit.visualScale, `${label}: visualScale`).toBe(1);
    };

    try {
      await page.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForSelector('nav[aria-label="Conversations"]');

      const sidebar = page.locator('nav[aria-label="Conversations"]');
      await sidebar.locator("[data-mobile-conversations-header]").waitFor();
      await sidebar.locator("[data-mobile-active-section]").waitFor();

      // 1. Compact single-line top bar (<= 44px) with `2 working` capsule linking to `#/runs` and >=16px filter input.
      const headerBox = await sidebar.locator("[data-mobile-conversations-header]").boundingBox();
      expect(headerBox?.height).toBeLessThanOrEqual(44);
      const workingPill = sidebar.locator("[data-mobile-working-pill]");
      await workingPill.waitFor();
      expect((await workingPill.textContent())?.trim()).toBe("2 working");
      expect(await workingPill.getAttribute("href")).toBe("#/runs");

      const filterInput = sidebar.getByRole("searchbox", { name: "Filter conversations" });
      await filterInput.waitFor();

      // 2. Active section hoists mentioned #alerts, unread DM & #dogfooding, and working #dev — with previews & times.
      const activeSection = sidebar.locator("[data-mobile-active-section]");
      const activeItems = activeSection.locator("a[data-mobile-active-item]");
      await expect.poll(async () => activeItems.count()).toBe(4);
      const activeHrefs = await activeItems.evaluateAll((els) => els.map((el) => el.getAttribute("href")));
      expect(activeHrefs[0]).toBe("#/c/alerts"); // Mentioned comes first
      expect(activeHrefs).toContain(`#/dm/${dmUnreadAgent.handle}`);
      expect(activeHrefs).toContain("#/c/dogfooding");
      expect(activeHrefs).toContain("#/c/dev");
      // Agent busy on a Task (0 unread in DM) does NOT pollute Active.
      expect(activeHrefs).not.toContain(`#/dm/${taskBusyAgent.handle}`);

      const alertsText = (await activeSection.locator('a[href="#/c/alerts"]').textContent()) ?? "";
      expect(alertsText).toContain(`@${alertAgent.handle}:`);
      expect(alertsText).toContain("Urgent check");
      expect(alertsText).toMatch(/\b\d{2}:\d{2}\b/);

      const dmActiveText = (await activeSection.locator(`a[href="#/dm/${dmUnreadAgent.handle}"]`).textContent()) ?? "";
      expect(dmActiveText).toContain("DM preview without redundant handle prefix");
      expect(dmActiveText).not.toContain(`@${dmUnreadAgent.handle}:`);

      const devActiveText = (await activeSection.locator('a[href="#/c/dev"]').textContent()) ?? "";
      expect(devActiveText).toContain(`@${workingChannelAgent.handle} is working`);

      // Active channels are deduplicated out of quiet Pinned & Channels below; quiet #design stays in Pinned.
      expect(await sidebar.locator('#sidebar-section-pinned a[href="#/c/dogfooding"]').count()).toBe(0);
      expect(await sidebar.locator('#sidebar-section-pinned a[href="#/c/design"]').count()).toBe(1);
      expect(await sidebar.locator('#sidebar-section-channels a[href="#/c/alerts"]').count()).toBe(0);
      expect(await sidebar.locator('#sidebar-section-channels a[href="#/c/dev"]').count()).toBe(0);
      expect(await sidebar.locator('#sidebar-section-channels a[href="#/c/ops"]').count()).toBe(1);

      // 3. Compact horizontal DM rail fits 13 agents into a single compact strip (< 80px tall) instead of 570px+.
      const dmRail = sidebar.locator("[data-mobile-dm-rail]");
      await dmRail.waitFor();
      expect(await dmRail.locator("a[data-mobile-dm-tile]").count()).toBe(13);
      const dmRailBox = await dmRail.boundingBox();
      expect(dmRailBox?.height).toBeLessThan(80);

      // Unread DM agent is first, followed by working agents (`workingChannelAgent`, `taskBusyAgent`).
      const railOrder = await dmRail
        .locator("a[data-mobile-dm-tile]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-mobile-dm-tile")));
      expect(railOrder[0]).toBe(dmUnreadAgent.handle);
      expect(railOrder.slice(1, 3)).toEqual([workingChannelAgent.handle, taskBusyAgent.handle].toSorted());

      // 4. Compact 32-36px density for quiet rows & section headers (no 44px bloat).
      const sectionHeaderBox = await sidebar.locator('button[data-sidebar-section="channels"]').boundingBox();
      expect(sectionHeaderBox?.height).toBeGreaterThanOrEqual(28);
      expect(sectionHeaderBox?.height).toBeLessThanOrEqual(36);
      const quietRowBox = await sidebar.locator('#sidebar-section-channels a[href="#/c/ops"]').boundingBox();
      expect(quietRowBox?.height).toBeGreaterThanOrEqual(32);
      expect(quietRowBox?.height).toBeLessThanOrEqual(36);

      // 5. Verify zero horizontal overflow & valid >=16px inputs without iOS zoom.
      await assertMobileFit("Mobile high-density conversation list");

      // 6. Quick filter narrows across channels and DMs, and clears cleanly.
      await filterInput.fill("ops");
      await sidebar.locator("[data-mobile-filter-results]").waitFor();
      expect(await sidebar.locator('[data-mobile-filter-results] a[href="#/c/ops"]').count()).toBe(1);
      expect(await sidebar.locator('[data-mobile-filter-results] a[href="#/c/random"]').count()).toBe(0);
      await assertMobileFit("Mobile conversation list while filtering");

      await sidebar.getByRole("button", { name: "Clear filter" }).click();
      await sidebar.locator("[data-mobile-active-section]").waitFor();

      // 7. Tapping an avatar tile in the DM rail opens that DM directly.
      await dmRail.locator(`a[data-mobile-dm-tile="${taskBusyAgent.handle}"]`).click();
      await page.waitForURL(`**/#/dm/${taskBusyAgent.handle}`);
    } finally {
      await mobileContext.close();
    }

    // 8. Desktop (`1280x800`) keeps the original desktop sidebar intact.
    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
      serviceWorkers: "block",
    });
    const dPage = await desktopContext.newPage();
    try {
      await signIn(dPage);
      await dPage.waitForSelector('nav[aria-label="Conversations"]');

      const dSidebar = dPage.locator('nav[aria-label="Conversations"]');
      expect(await dSidebar.locator("[data-mobile-conversations-header]").count()).toBe(0);
      expect(await dSidebar.locator("[data-mobile-active-section]").count()).toBe(0);
      expect(await dSidebar.locator("[data-mobile-dm-rail]").count()).toBe(0);
      expect(await dSidebar.locator('a[href="#/activity"]').isVisible()).toBe(true);
      expect(await dSidebar.locator('#sidebar-section-pinned a[href="#/c/dogfooding"]').count()).toBe(1);
      expect(await dSidebar.locator('#sidebar-section-channels a[href="#/c/ops"]').count()).toBe(1);
      expect(await dSidebar.locator(`#sidebar-section-dms a[href="#/dm/${taskBusyAgent.handle}"]`).count()).toBe(1);
    } finally {
      await desktopContext.close();
    }
  }, 60_000);
});
