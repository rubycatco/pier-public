/** WebKit coverage of the phone conversation list, its responsive DM grid and the separate desktop layout. */

import { expect } from "vitest";

import type { InboxResponse, ReadMessagesResponse } from "../packages/shared/src/protocol/index.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, startRun, type TestActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const INSPECT_MOBILE_FIT_SCRIPT = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const overflowing = [];
  for (const element of document.querySelectorAll("*")) {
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

describeWeb("mobile conversation list in WebKit (T-150, T-458)", () => {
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
    // 2. taskBusyAgent running on a Task (0 unread in DM -> shown working in DM grid, NOT polluting Active DM).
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

  it("hoists active conversations with previews, lays out 13 agents in a responsive grid, keeps a single working shortcut, filters cleanly, and preserves desktop", async ({ web: { browser, server, signIn, workspace } }) => {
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

    const assertMobileFit = async (label: string, width = 375) => {
      const fit = (await page.evaluate(INSPECT_MOBILE_FIT_SCRIPT)) as {
        clientWidth: number;
        docScrollWidth: number;
        bodyScrollWidth: number;
        visualScale: number;
        overflowing: string[];
        undersized: string[];
        zoomed: string[];
      };
      expect(fit.clientWidth, label).toBe(width);
      expect(fit.docScrollWidth, `${label}: docScrollWidth`).toBeLessThanOrEqual(width);
      expect(fit.bodyScrollWidth, `${label}: bodyScrollWidth`).toBeLessThanOrEqual(width);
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

      // 1. Runs shares the active heading even when the number of active conversations differs from the run count.
      const headerBox = await sidebar.locator("[data-mobile-conversations-header]").boundingBox();
      expect(headerBox?.height).toBe(56);
      const workingPill = sidebar.locator("[data-mobile-working-pill]");
      await workingPill.waitFor();
      expect((await workingPill.textContent())?.trim()).toBe("2 runs");
      const heading = sidebar.getByRole("heading", { name: "Active conversations" });
      await heading.waitFor();
      const headingBox = (await heading.boundingBox())!;
      const linkBox = (await workingPill.boundingBox())!;
      expect(Math.abs(headingBox.y + headingBox.height / 2 - linkBox.y - linkBox.height / 2)).toBeLessThan(1);
      expect(linkBox.height).toBeGreaterThanOrEqual(44);
      expect(await workingPill.getAttribute("aria-label")).toContain("in this workspace");
      expect(await workingPill.getAttribute("href")).toBe("#/runs");
      expect(await sidebar.locator('a[href="#/threads"]').count()).toBe(0);

      const filterInput = sidebar.getByRole("searchbox", { name: "Filter conversations" });
      await filterInput.waitFor();
      expect((await filterInput.boundingBox())!.width).toBeGreaterThan(250);
      const nav = page.locator("[data-mobile-bottom-nav]");
      expect(await nav.locator("[data-mobile-nav=more]").getAttribute("aria-label")).toBe("More");
      expect(await nav.locator("[data-mobile-nav=more]").innerText()).toBe("More");
      expect(await nav.locator("[data-tab-indicator]").count()).toBe(1);
      expect(await nav.locator("[data-mobile-nav=channels] [data-tab-indicator]").count()).toBe(1);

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

      expect(await activeSection.locator('a[href="#/c/dogfooding"]').getByRole("img", { name: "Pinned" }).count()).toBe(1);
      expect(await activeSection.locator('a[href="#/c/alerts"] [data-pier-icon="lock"]').count()).toBe(1);
      const gull = activeSection.locator('a[href="#/c/dev"] .mobile-sigil');
      expect(await gull.evaluate('(icon) => getComputedStyle(icon, "::after").backgroundImage')).not.toBe("none");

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

      // 3. The three reorderable sections follow Active in the same order as on desktop.
      expect(await sidebar.locator("section").evaluateAll((sections) => sections.map((section) =>
        section.hasAttribute("data-mobile-active-section") ? "active" : section.querySelector("button")?.dataset.sidebarSection,
      ))).toEqual(["active", "pinned", "channels", "dms"]);
      expect(await sidebar.getByRole("button", { name: "Reorder sidebar" }).isVisible()).toBe(true);
      const grid = sidebar.locator("[data-mobile-dm-grid]");
      const tiles = grid.locator("a[data-mobile-dm-tile]");
      // Direct messages fold into one row (T-693): the ones with something new are already in Active above.
      const dms = sidebar.locator('button[data-sidebar-section="dms"]');
      expect(await dms.getAttribute("aria-expanded")).toBe("false");
      expect(await dms.innerText()).not.toMatch(/working/i);
      expect(await dms.locator(".bg-working").count()).toBe(0);
      expect(await tiles.count()).toBe(0);
      expect(await activeSection.locator(`a[href="#/dm/${dmUnreadAgent.handle}"]`).count()).toBe(1);
      await dms.click();
      expect(await dms.getAttribute("aria-expanded")).toBe("true");
      await grid.waitFor();
      expect(await tiles.count()).toBe(13);
      const order = await tiles.evaluateAll((els) => els.map((el) => el.getAttribute("data-mobile-dm-tile")));
      expect(order[0]).toBe(dmUnreadAgent.handle);
      expect(order.slice(1, 3)).toEqual([workingChannelAgent.handle, taskBusyAgent.handle].toSorted());
      expect(await tiles.first().getAttribute("aria-label")).toContain("1 unread");
      expect(await tiles.nth(1).getAttribute("aria-label")).toContain("working");
      const assertGrid = async (columns: number) => {
        const positions = await tiles.evaluateAll((links) => links.map((link) => {
          const { x, y, right, height } = link.getBoundingClientRect();
          return { x, y, right, height, overflow: link.scrollWidth - link.clientWidth };
        }));
        const bounds = (await grid.boundingBox())!;
        for (const [index, tile] of positions.entries()) {
          expect(tile.x).toBe(positions[index % columns]!.x);
          expect(tile.y).toBe(positions[0]!.y + Math.floor(index / columns) * tile.height);
          expect(tile.right).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
          expect(tile.overflow).toBeLessThanOrEqual(1);
          expect(tile.height).toBeGreaterThanOrEqual(44);
        }
        expect(new Set(positions.map((tile) => tile.x)).size).toBe(columns);
      };
      await assertGrid(3);

      // 4. Quiet rows reserve room for one preview so the list does not move when it arrives.
      const sectionHeaderBox = await sidebar.locator('button[data-sidebar-section="channels"]').boundingBox();
      expect(sectionHeaderBox?.height).toBe(40);
      const quietRow = sidebar.locator('#sidebar-section-channels a[href="#/c/ops"]');
      expect((await quietRow.boundingBox())?.height).toBe(56);

      // 5. Verify zero horizontal overflow & valid >=16px inputs without iOS zoom.
      await assertMobileFit("Mobile conversation list");
      await page.setViewportSize({ width: 320, height: 568 });
      expect((await quietRow.boundingBox())?.height).toBe(52);
      await assertGrid(2);
      await assertMobileFit("Narrow phone with long handles", 320);
      // A pasted URL with no spaces must leave the empty state and the full-search link on screen.
      await filterInput.fill("https://example.com/" + "x".repeat(200));
      await sidebar.locator("[data-mobile-search-link]").waitFor();
      expect(await sidebar.locator(".mobile-fishing").isVisible()).toBe(true);
      await assertMobileFit("Long filter with no matches", 320);
      await filterInput.press("Escape");
      await grid.waitFor();
      await page.setViewportSize({ width: 375, height: 812 });

      // 6. Quick filter narrows across channels and DMs, and clears cleanly.
      await filterInput.fill("ops");
      await sidebar.locator("[data-mobile-filter-results]").waitFor();
      expect(await sidebar.locator('[data-mobile-filter-results] a[href="#/c/ops"]').count()).toBe(1);
      expect(await sidebar.locator('[data-mobile-filter-results] a[href="#/c/random"]').count()).toBe(0);
      await assertMobileFit("Mobile conversation list while filtering");

      await sidebar.getByRole("button", { name: "Clear filter" }).click();
      await sidebar.locator("[data-mobile-active-section]").waitFor();

      // The return from Runs reuses the list's history entry and keeps the expanded grid.
      const entries = await page.evaluate<number>("history.length");
      await workingPill.tap();
      await page.waitForURL("**/#/runs");
      await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
      await page.getByRole("link", { name: "Back to all conversations" }).tap();
      await grid.waitFor();
      expect(await page.evaluate<number>("history.length")).toBe(entries + 1);

      // 7. Tapping an avatar tile in the DM grid opens that DM directly.
      await grid.locator(`a[data-mobile-dm-tile="${taskBusyAgent.handle}"]`).tap();
      await page.waitForURL(`**/#/dm/${taskBusyAgent.handle}`);
      await expect.poll(() => nav.locator("[data-mobile-nav=more]").getAttribute("aria-label")).toContain("at work");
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
      expect(await dSidebar.locator("[data-mobile-dm-grid]").count()).toBe(0);
      // The desktop sidebar has no Activity row (T-1206); Threads leads its places.
      expect(await dSidebar.locator('a[href="#/activity"]').count()).toBe(0);
      expect(await dSidebar.locator('a[href="#/threads"]').isVisible()).toBe(true);
      expect(await dSidebar.locator('#sidebar-section-pinned a[href="#/c/dogfooding"]').count()).toBe(1);
      expect(await dSidebar.locator('#sidebar-section-channels a[href="#/c/ops"]').count()).toBe(1);
      // A direct message with nothing new waits behind the fold row (T-693).
      expect(await dSidebar.locator(`#sidebar-section-dms a[href="#/dm/${taskBusyAgent.handle}"]`).count()).toBe(0);
      await dSidebar.locator("button[data-dm-fold]").click();
      expect(await dSidebar.locator(`#sidebar-section-dms a[href="#/dm/${taskBusyAgent.handle}"]`).count()).toBe(1);
    } finally {
      await desktopContext.close();
    }
  }, 60_000);

  it("previews caught-up conversations without marking them read and follows messages and reads from another device", async ({ web: { api, browser, server, workspace } }) => {
    const dm = extraAgents[5]!;
    const direct = `/api/conversations/@${dm.handle}`;
    await api("POST", `${direct}/pin`, { pinned: true });
    await api("POST", `${direct}/messages`, { content: "Here is the **draft**." });
    await api("POST", "/api/conversations/%23design/messages", { content: "Ready for the design review." });
    const ops = "/api/conversations/%23ops";
    const peek = () => api<ReadMessagesResponse>("GET", `${ops}/messages?peek=true&limit=1`);
    const before = await peek();
    const context = await browser.newContext({
      viewport: { width: 390, height: 770 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      const reads: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (!url.pathname.startsWith("/api/conversations/")) return;
        if (url.pathname.endsWith("/read") || (url.pathname.endsWith("/messages") && url.searchParams.get("peek") !== "true")) {
          reads.push(url.pathname);
        }
      });
      await page.goto(`${server.url}/#/`);
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      const pins = page.locator("#sidebar-section-pinned");
      await pins.locator('a[href="#/c/design"]').filter({ hasText: "Ready for the design review." }).waitFor();
      const pin = pins.locator(`a[href="#/dm/${dm.handle}"]`);
      await pin.filter({ hasText: "Here is the draft." }).waitFor();
      await api("POST", `${direct}/messages`, { content: "The draft is ready to send." });
      await pin.filter({ hasText: "The draft is ready to send." }).waitFor();

      // A fresh message supersedes a cached peek. Only the other device advances the read cursor.
      const sent = await api<{ message: { conv_seq: number } }>(
        "POST", `${ops}/messages`, { content: "The rollout is complete." }, extraAgents[0]!.token,
      );
      const active = page.locator('[data-mobile-active-section] a[href="#/c/ops"]');
      await active.filter({ hasText: "The rollout is complete." }).waitFor();
      expect((await peek()).last_read_seq).toBe(before.last_read_seq);
      expect((await api<InboxResponse>("GET", "/api/inbox")).entries.find((entry) => entry.conversation.target === "#ops")?.unread).toBe(1);
      await api("POST", `${ops}/read`, { up_to_seq: sent.message.conv_seq });
      const quiet = page.locator('#sidebar-section-channels a[href="#/c/ops"]');
      await quiet.filter({ hasText: "The rollout is complete." }).waitFor();
      expect(await active.count()).toBe(0);
      expect(reads).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
});
