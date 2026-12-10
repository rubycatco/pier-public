/**
 * End-to-end WebKit verification for the layered Manage page (`#/manage`, T-159):
 * - Single-line Token usage entry link (`Token usage · ... in 14 days`) without redundant overview/nav chrome
 * - Compact first-screen Computer cards with folded Details (version, Pause, task slots, per-runtime slot breakdown),
 *   direct Resume banner when paused, and clickable agent-count filter shortcut into Agents
 * - Compact first-screen Agent rows with folded Filter bar, clickable header active/attention shortcuts, and
 *   expandable row details (distinct display name, description, joined #channel links)
 * - Collapsed-by-default Channels bar with direct `N archived` and `New channel` actions, no redundant `public` chip,
 *   immutable-id accordion stability across Rename, and direct `Open #channel` navigation
 * - Zero horizontal overflow and mobile acceptance on 375x812 coarse-pointer WebKit
 */

import { expect } from "vitest";

import { generateToken, hashToken } from "../packages/server/src/auth/tokens.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import {
  createActor,
  createConversation,
  firstRow,
  type TestActor,
} from "../packages/server/src/db/testing.ts";
import { CURRENT_PRICE_VERSION } from "../packages/server/src/usage/prices.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const INSPECT_HORIZONTAL_OVERFLOW = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const overflowing = [];
  for (const el of document.querySelectorAll("*")) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (style.textOverflow === "ellipsis" && style.overflowX === "hidden") continue;
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll" || el.tagName === "MAIN") &&
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 1
    ) {
      overflowing.push(el.tagName.toLowerCase() + "." + el.className + " (" + el.scrollWidth + " > " + el.clientWidth + ")");
    }
  }
  return {
    clientWidth,
    docScrollWidth: docEl.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    overflowing,
  };
})()`;

describeWeb("Manage layered first screen, folded details, and filters in WebKit (T-159)", () => {
  let adminAgent: TestActor;
  let uiAgent: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {

    const seeded = await database.db.transaction(async (tx) => {
      const localRunner = firstRow(
        await tx
          .insert(schema.runners)
          .values({
            name: "workstation-local",
            kind: "local_daemon",
            tokenHash: hashToken(generateToken("pier_rnr")),
            ownerActorId: workspace.ownerId,
            version: "0.2.0",
            buildSha: "ec4c050b581234567890",
            lastSeenAt: new Date(Date.now() - 120_000),
          })
          .returning({ id: schema.runners.id }),
      );

      const pick = await createActor(tx, "agent", {
        displayName: "Pick Coordinator",
        description: "Watches channels and compiles daily morning digests.",
        role: "admin",
        defaultRunnerId: workspace.runnerId,
        runtime: "claude",
        model: "claude-opus-5-5",
      });
      const max = await createActor(tx, "agent", {
        displayName: "Max UI Specialist",
        description: "Designs and polishes responsive Web UI workflows.",
        defaultRunnerId: localRunner.id,
        runtime: "antigravity",
        model: "gemini-4-carbon-high",
        effort: "high",
      });

      const now = Date.now();
      await tx.insert(schema.runs).values([
        {
          agentId: pick.id,
          targetConversationId: workspace.channelId,
          runnerId: workspace.runnerId,
          status: "running",
          runtime: "claude",
          model: "claude-opus-5-5",
          priceVersion: CURRENT_PRICE_VERSION,
          startedAt: new Date(now - 45_000),
          leaseExpiresAt: new Date(now + 300_000),
          inputTokens: 420_000,
          inputNewTokens: 120_000,
          cacheReadTokens: 300_000,
          cacheWriteTokens: null,
          outputTokens: 18_000,
          usageByModel: [
            {
              model: "claude-opus-5-5",
              input: 420_000,
              cache_read: 300_000,
              cache_write: null,
              output: 18_000,
            },
          ],
        },
      ]);

      await tx.insert(schema.credentialLimits).values({
        credentialKey: `${localRunner.id}/antigravity`,
        runnerId: localRunner.id,
        runtime: "antigravity",
        failure: "rate_limited",
        reason: "429 Too Many Requests",
        resetReported: false,
        since: new Date(now - 30_000),
        limitedUntil: new Date(now + 15 * 60_000),
        strikes: 1,
      });

      return { pick, max };
    });

    adminAgent = seeded.pick;
    uiAgent = seeded.max;

    // Seed channels, former_names via real rename, an archived channel, and a bound Guide Doc through the HTTP API.
    await api("POST", "/api/channels", {
      name: "engineering",
      private: false,
      members: [adminAgent.handle, uiAgent.handle],
    });
    await api("PATCH", "/api/channels/engineering", { name: "dev" });
    await api("POST", "/api/channels", {
      name: "ops-private",
      private: true,
      members: [adminAgent.handle],
    });
    await api("POST", "/api/channels", {
      name: "legacy-ops",
      private: true,
      members: [adminAgent.handle],
    });
    const allChannels = await api<{ channels: { id: string; name: string | null }[] }>("GET", "/api/channels");
    const legacyChannel = allChannels.channels.find((channel) => channel.name === "legacy-ops");
    if (legacyChannel === undefined) throw new Error("Expected legacy-ops channel");
    await api("POST", `/api/channels/${legacyChannel.id}/archive`);
    const createdDoc = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Engineering Workflow Guide",
      home: "#dev",
      content: "# Guide\nAlways test in an isolated worktree.",
    });
    await api("POST", "/api/channels/dev/guide", { doc: createdDoc.doc.ref });
  }, 60_000);

  it("renders a concise first screen, folds rare details, and preserves all Manage workflows on desktop (1280x800)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Manage")');

      // 1. Single-line Token usage entry link and zero redundant overview/nav chrome
      const usageLink = page.getByRole("link", { name: /^Token usage/ });
      await usageLink.waitFor();
      await expect
        .poll(async () => (await usageLink.textContent()) ?? "", { timeout: 5_000 })
        .toContain("438K in 14 days");
      expect(await page.getByRole("navigation", { name: "Manage sections" }).count()).toBe(0);
      expect(await page.getByRole("region", { name: "Workspace overview" }).count()).toBe(0);

      // 2. Computers: compact cards with Details folded by default; Add form opens above list
      const computersSection = page.locator("section#manage-computers");
      expect(await computersSection.locator('input[aria-label^="Task slots per runtime on "]').count()).toBe(0);
      expect(await computersSection.getByRole("button", { name: /^Pause / }).count()).toBe(0);
      expect((await computersSection.textContent()) ?? "").toContain("Antigravity rate limited until");

      await page.getByRole("button", { name: "Add a computer" }).click();
      const addComputerForm = page.getByRole("form", { name: "Add a computer" });
      await addComputerForm.waitFor();
      const addComputerBox = await addComputerForm.boundingBox();
      const firstComputerCardBox = await computersSection.locator("ul > li").first().boundingBox();
      expect(addComputerBox).not.toBeNull();
      expect(firstComputerCardBox).not.toBeNull();
      expect(addComputerBox!.y).toBeLessThan(firstComputerCardBox!.y);
      await addComputerForm.press("Escape");
      expect(await addComputerForm.count()).toBe(0);

      // Pause inside folded Details, then verify Resume surfaces directly on the first screen even when Details is closed
      const firstDetailsToggle = computersSection.locator('button[aria-label^="Details of "]').first();
      await firstDetailsToggle.click();
      expect(await computersSection.locator('input[aria-label^="Task slots per runtime on "]').count()).toBe(1);
      await computersSection.getByRole("button", { name: /^Pause / }).first().click();
      const pauseReasonInput = computersSection.locator('input[aria-label^="Reason for pausing "]').first();
      await pauseReasonInput.fill("Scheduled maintenance check");
      await computersSection.getByRole("button", { name: "Pause computer" }).click();
      await firstDetailsToggle.click();
      await expect
        .poll(async () => (await computersSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("Scheduled maintenance check");
      await computersSection.getByRole("button", { name: "Resume" }).click();
      await expect
        .poll(async () => computersSection.getByRole("button", { name: "Resume" }).count(), { timeout: 5_000 })
        .toBe(0);

      // Clicking "1 agent" on workstation-local jumps straight into the Agents computer filter
      const agentsSection = page.locator("section#manage-agents");
      await computersSection.getByRole("button", { name: /Filter agents on workstation-local/ }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${uiAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(3);
      // Close Filter bar to verify default folded state
      await agentsSection.getByRole("button", { name: "Filter agents" }).click();
      expect(await agentsSection.getByRole("searchbox", { name: "Filter agents" }).count()).toBe(0);

      // 3. Agents: compact rows fold description & joined channels until expanded; alert stays on first screen
      const collapsedAgentsText = (await agentsSection.textContent()) ?? "";
      expect(collapsedAgentsText).not.toContain("Pick Coordinator");
      expect(collapsedAgentsText).not.toContain("Watches channels and compiles daily morning digests.");
      expect(collapsedAgentsText).toContain("Rate limited");

      await agentsSection.getByRole("button", { name: `Details of @${adminAgent.handle}` }).click();
      const expandedAgentsText = (await agentsSection.textContent()) ?? "";
      expect(expandedAgentsText).toContain("Pick Coordinator");
      expect(expandedAgentsText).toContain("Watches channels and compiles daily morning digests.");
      expect(expandedAgentsText).toContain("#dev");

      await page.getByRole("button", { name: "Add an agent" }).click();
      const addAgentForm = page.getByRole("form", { name: "Add an agent" });
      await addAgentForm.waitFor();
      const addAgentBox = await addAgentForm.boundingBox();
      const firstAgentRowBox = await agentsSection.locator("ul > li").first().boundingBox();
      expect(addAgentBox!.y).toBeLessThan(firstAgentRowBox!.y);

      // Create an agent selecting #dev in addition to pre-selected #general
      await addAgentForm.getByLabel("Handle").fill("harbour-bot");
      await addAgentForm.getByRole("button", { name: "#dev" }).click();
      await addAgentForm.getByRole("button", { name: "Add agent" }).click();
      await expect
        .poll(async () => (await agentsSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("@harbour-bot");

      // Open folded Filter toolbar and search across description + channel
      await agentsSection.getByRole("button", { name: "Filter agents" }).click();
      const agentSearch = agentsSection.getByRole("searchbox", { name: "Filter agents" });
      await agentSearch.fill("polishes #dev");
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${uiAgent.handle}`);

      await agentsSection.getByRole("button", { name: "Reset filters" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(4);

      const statusGroup = agentsSection.getByRole("group", { name: "Filter agents by status" });
      await statusGroup.getByRole("button", { name: /Admins/ }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${adminAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();

      // 4. Channels: collapsed by default; direct `1 archived` and `New channel` actions work in 1 click
      const channelsSection = page.locator("section#manage-channels");
      expect(await channelsSection.locator("#manage-channels-body").count()).toBe(0);

      // Direct `1 archived` button expands Channels straight into the Archived filter
      await channelsSection.getByRole("button", { name: "1 archived" }).click();
      await channelsSection.locator("#manage-channels-body").waitFor();
      expect(await channelsSection.locator("ul > li").count()).toBe(1);
      expect((await channelsSection.locator("ul > li").first().textContent()) ?? "").toContain("legacy-ops");

      // Switch back to All open channels and confirm redundant `public` chip is gone
      await channelsSection.getByRole("button", { name: "Reset filters" }).click();
      expect((await channelsSection.locator("ul > li").first().textContent()) ?? "").not.toContain("public");

      // New channel opens above list
      await page.getByRole("button", { name: "New channel" }).click();
      const newChannelForm = page.getByRole("form", { name: "New channel" });
      await newChannelForm.waitFor();
      const newChannelBox = await newChannelForm.boundingBox();
      const firstChannelRowBox = await channelsSection.locator("ul > li").first().boundingBox();
      expect(newChannelBox!.y).toBeLessThan(firstChannelRowBox!.y);
      await newChannelForm.getByRole("button", { name: "Cancel" }).click();

      // Filter channels by former name `#engineering`
      const channelSearch = channelsSection.getByRole("searchbox", { name: "Filter channels" });
      await channelSearch.fill("#engineering");
      expect(await channelsSection.locator("ul > li").count()).toBe(1);
      expect((await channelsSection.locator("ul > li").first().textContent()) ?? "").toContain("dev");

      // Expand #dev, rename it to #product-dev, and verify the accordion remains expanded via immutable channel.id
      await channelSearch.fill("");
      const channelVisibility = channelsSection.getByRole("group", { name: "Filter channels by visibility" });
      await channelVisibility.getByRole("button", { name: /With guide/ }).click();
      expect(await channelsSection.locator("ul > li").count()).toBe(1);

      const expandDevButton = channelsSection.locator("ul > li button[aria-expanded]").first();
      await expandDevButton.click();
      expect(await expandDevButton.getAttribute("aria-expanded")).toBe("true");
      expect((await channelsSection.textContent()) ?? "").toContain("Formerly #engineering");

      await channelsSection.getByRole("button", { name: "Rename" }).click();
      await channelsSection.locator("input#channel-rename").fill("product-dev");
      await channelsSection.getByRole("button", { name: "Rename", exact: true }).click();
      await expect
        .poll(async () => (await channelsSection.textContent()) ?? "", { timeout: 5_000 })
        .toContain("Open #product-dev");
      expect(await channelsSection.locator("ul > li button[aria-expanded]").first().getAttribute("aria-expanded")).toBe(
        "true",
      );

      // Direct jump via "Open" link
      await channelsSection.getByRole("link", { name: "Open #product-dev" }).first().click();
      await expect.poll(() => new URL(page.url()).hash, { timeout: 5_000 }).toBe("#/c/product-dev");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("fits 375x812 coarse-pointer mobile WebKit, surfaces attention filter shortcuts, and expands cleanly with zero overflow", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();

    const assertMobileFit = async (label: string) => {
      const check = (await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW)) as {
        clientWidth: number;
        docScrollWidth: number;
        bodyScrollWidth: number;
        overflowing: string[];
      };
      expect(check.clientWidth, label).toBe(375);
      expect(check.docScrollWidth, `${label}: docScrollWidth`).toBeLessThanOrEqual(375);
      expect(check.bodyScrollWidth, `${label}: bodyScrollWidth`).toBeLessThanOrEqual(375);
      expect(check.overflowing, `${label}: overflowing containers`).toEqual([]);
    };

    try {
      // Simulate online runners so only the rate-limited agent triggers "1 limited" (matching real workspace state).
      await page.route("**/api/runners", async (route) => {
        const resp = await route.fetch();
        const json = (await resp.json()) as { runners: Record<string, unknown>[] };
        await route.fulfill({
          response: resp,
          json: {
            runners: json.runners.map((runner) => ({
              ...runner,
              online: true,
              accepts_work: true,
              speaks: true,
              runtimes: { claude: { status: "ok", models: [] }, antigravity: { status: "ok", models: [] } },
            })),
          },
        });
      });

      await signIn(page);
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Manage")');
      await assertMobileFit("Manage concise first screen");

      // Token usage row & collapsed Channels toggle meet >= 44px touch targets on coarse pointers.
      const usageRowBox = await page.getByRole("link", { name: /^Token usage/ }).boundingBox();
      expect(usageRowBox?.height).toBeGreaterThanOrEqual(44);

      const channelsHeaderToggle = page.locator('section#manage-channels button[aria-controls="manage-channels-body"]');
      expect((await channelsHeaderToggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);

      // Computer row shows "Account limits" (distinct from Token usage).
      await page.locator('section#manage-computers button[aria-label^="Account limits on "]').first().waitFor();

      // Tapping "1 limited" after scoping to another computer resets prior filters and isolates the limited agent.
      await page.locator("section#manage-computers").getByRole("button", { name: /Filter agents on laptop-/ }).click();
      const agentsSection = page.locator("section#manage-agents");
      await agentsSection.getByRole("button", { name: "1 limited" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${uiAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();

      // Tapping "1 working" isolates the active agent.
      await agentsSection.getByRole("button", { name: "1 working" }).click();
      expect(await agentsSection.locator("ul > li").count()).toBe(1);
      expect((await agentsSection.locator("ul > li").first().textContent()) ?? "").toContain(`@${adminAgent.handle}`);
      await agentsSection.getByRole("button", { name: "Reset filters" }).click();

      // Expand Channels and verify >= 44px channel rows and compact Open link.
      await channelsHeaderToggle.click();
      const openChannelLinkBox = await page.getByRole("link", { name: /^Open #/ }).first().boundingBox();
      expect(openChannelLinkBox?.height).toBeGreaterThanOrEqual(22);
      expect(openChannelLinkBox?.height).toBeLessThanOrEqual(30);

      const channelRowToggle = page.locator("section#manage-channels ul > li button[aria-expanded]").first();
      expect((await channelRowToggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);

      // Open all inline creation forms + folded details on 375px and verify zero horizontal overflow.
      await page.getByRole("button", { name: "Add a computer" }).click();
      await page.locator('section#manage-computers button[aria-label^="Details of "]').first().click();
      await page.getByRole("button", { name: "Add an agent" }).click();
      await page.locator('section#manage-agents button[aria-label^="Details of "]').first().click();
      await page.getByRole("button", { name: "New channel" }).click();
      await channelRowToggle.click();
      await assertMobileFit("Manage with all forms & folded details expanded on 375px");

      // Time zone section fits mobile width cleanly with >= 44px trigger and searchable popover.
      const tzTrigger = page.locator("section#manage-time-zone").getByRole("button", { name: "Time zone" });
      await tzTrigger.scrollIntoViewIfNeeded();
      expect((await tzTrigger.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await tzTrigger.click();
      await page.getByRole("searchbox", { name: "Search time zones" }).waitFor();
      await assertMobileFit("Manage with Time zone picker open on 375px");
      await page.keyboard.press("Escape");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("changes displayed times, day dividers, receipt tooltips, and usage tz live across tabs via Manage Time zone", async ({
    web: { browser, database, server, signIn, workspace },
  }) => {
    // Seed two messages 1h45m apart that share a day in America/Los_Angeles (Jun 15 08:30 & 10:15 PDT)
    // but cross midnight in Asia/Shanghai (Jun 15 23:30 & Jun 16 01:15 CST).
    const firstAt = new Date("2026-06-15T15:30:00.000Z");
    const secondAt = new Date("2026-06-15T17:15:00.000Z");

    const tzChannel = await database.db.transaction(async (tx) => {
      const conv = await createConversation(
        tx,
        { kind: "channel", name: "tz-check", lastSeq: 2, lastChatSeq: 2 },
        [workspace.ownerId, adminAgent.id],
      );
      await tx.insert(schema.messages).values({
        conversationId: conv.id,
        convSeq: 1,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "TZ-CHECK-FIRST message before Shanghai midnight",
        mentions: [],
        createdAt: firstAt,
      });
      const [msg2] = await tx
        .insert(schema.messages)
        .values({
          conversationId: conv.id,
          convSeq: 2,
          senderId: workspace.ownerId,
          kind: "chat",
          content: "TZ-CHECK-SECOND message after Shanghai midnight",
          mentions: [adminAgent.id],
          createdAt: secondAt,
        })
        .returning({ id: schema.messages.id });
      await tx.insert(schema.messageReceipts).values({
        messageId: msg2!.id,
        actorId: adminAgent.id,
        receivedAt: secondAt,
        readAt: secondAt,
      });
      return conv;
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      timezoneId: "America/Los_Angeles",
      locale: "en-US",
    });

    const chatPage = await context.newPage();
    const managePage = await context.newPage();
    const requestedUsageTzs: string[] = [];

    try {
      managePage.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/usage") {
          const tz = url.searchParams.get("tz");
          if (tz !== null) requestedUsageTzs.push(tz);
        }
      });

      await signIn(chatPage);
      await chatPage.goto(`${server.url}/#/c/${encodeURIComponent(tzChannel.name!)}`, { waitUntil: "networkidle" });
      await chatPage.getByText("TZ-CHECK-SECOND message after Shanghai midnight").waitFor();

      await managePage.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await managePage.waitForSelector('h1:has-text("Manage")');

      const tzSection = managePage.locator("section#manage-time-zone");
      expect(await tzSection.textContent()).toContain("Applies to this browser.");
      const tzTrigger = tzSection.getByRole("button", { name: "Time zone" });
      expect(await tzTrigger.textContent()).toContain("Browser default (America/Los_Angeles)");

      // In America/Los_Angeles both messages fall on Jun 15, so no day divider appears before the second message.
      const secondRow = chatPage.locator("li", { hasText: "TZ-CHECK-SECOND message after Shanghai midnight" });
      const firstRowEl = chatPage.locator("li", { hasText: "TZ-CHECK-FIRST message before Shanghai midnight" });
      const secondTimeLa = (await secondRow.locator("time").first().textContent())?.trim() ?? "";
      const firstTimeLa = (await firstRowEl.locator("time").first().textContent())?.trim() ?? "";
      const receiptTitleLa =
        (await secondRow.locator('[data-message-receipts="inline"]').getAttribute("title")) ?? "";
      expect(firstTimeLa).toContain("Jun 15");
      expect(secondTimeLa).toContain("Jun 15");
      expect(receiptTitleLa).toContain("Jun 15");
      expect(await chatPage.locator("[data-day-divider]").count()).toBe(0);

      // Pick Asia/Shanghai in Manage (Tab B); Tab A updates live via StorageEvent without reload.
      await tzTrigger.click();
      const search = managePage.getByRole("searchbox", { name: "Search time zones" });
      await search.fill("shanghai");
      await managePage.getByRole("option", { name: "Asia/Shanghai" }).click();

      expect(await tzTrigger.textContent()).toContain("Asia/Shanghai");
      expect(await managePage.evaluate(() => localStorage.getItem("pier.displayTimeZone"))).toBe("Asia/Shanghai");

      // Tab A now splits Jun 15 and Jun 16 with a day divider, updates times and inline receipt hover title.
      await chatPage.locator("[data-day-divider]").first().waitFor();
      const secondTimeSh = (await secondRow.locator("time").first().textContent())?.trim() ?? "";
      const receiptTitleSh =
        (await secondRow.locator('[data-message-receipts="inline"]').getAttribute("title")) ?? "";
      expect(secondTimeSh).toContain("Jun 16");
      expect(secondTimeSh).not.toBe(secondTimeLa);
      expect(receiptTitleSh).toContain("Jun 16");
      expect(receiptTitleSh).not.toBe(receiptTitleLa);

      // Workspace usage page requests and renders the selected time zone.
      await managePage.goto(`${server.url}/#/manage/usage`, { waitUntil: "networkidle" });
      await managePage.getByText("Runs count on the day they started in").waitFor();
      expect(requestedUsageTzs).toContain("Asia/Shanghai");
      expect(await managePage.locator("code", { hasText: "Asia/Shanghai" }).first().isVisible()).toBe(true);

      // Selecting Browser default clears localStorage and reverts Tab A back to Los Angeles.
      await managePage.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await tzTrigger.click();
      await managePage.getByRole("option", { name: /^Browser default/ }).click();
      expect(await managePage.evaluate(() => localStorage.getItem("pier.displayTimeZone"))).toBeNull();
      await expect.poll(() => chatPage.locator("[data-day-divider]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 45_000);
});
