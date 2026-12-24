/**
 * End-to-end WebKit verification for personal sidebar DM / agent pins (T-163):
 *
 * 1. Desktop sidebar lets users pin/unpin both agents and human peers with the same gesture and
 *    `Pinned` section as channels (interleaved by `pinned_at` ascending, removed from `Direct messages`,
 *    preserving keyboard focus across section moves).
 * 2. Shared DM conversation header provides the touch/desktop `Pin` / `Pinned` control for both agent
 *    DMs and human DMs (which have no `AgentDetails`), with zero horizontal overflow on 375x812 phones.
 * 3. Cross-device live sync (`actors:updated` + `inbox:updated`): pinning an older unread DM pushed
 *    outside the newest-200 `GET /api/inbox` window immediately surfaces its unread badge and hoists it
 *    into `Active` on another connected device without reloading, and unpinning drops it live.
 */

import { expect } from "vitest";

import { readStates } from "../packages/server/src/db/schema.ts";
import { createActor, startRun, type TestActor } from "../packages/server/src/db/testing.ts";
import { seedUnreadTasks } from "../packages/server/src/docs/testing.ts";
import type { DocResponse, SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Personal sidebar DM and agent pins in WebKit", () => {
  let reader: TestActor;
  let colleague: TestActor;
  let quietAgent: TestActor;

  it.beforeAll(async ({ web }) => {
    const { database, workspace } = web;
    const seeded = await database.db.transaction(async (tx) => {
      const r = await createActor(tx, "human", { role: "member" });
      const c = await createActor(tx, "human", { role: "member", displayName: "Alex Chen" });
      const a = await createActor(tx, "agent", {
        defaultRunnerId: workspace.runnerId,
        runtime: "claude",
        displayName: "Scout",
      });
      return { r, c, a };
    });
    reader = seeded.r;
    colleague = seeded.c;
    quietAgent = seeded.a;
  }, 60_000);

  it("keeps usage, pin and details aligned and operable in the agent header", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { handle } = quietAgent;
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/@${handle}/messages`, { content: "Check the layout." });
    await database.db.transaction((tx) => startRun(tx, workspace, {
      agentId: quietAgent.id, targetConversationId: message.conversation_id, status: "stopped", inputTokens: 12_200_000, outputTokens: 1000,
    }));

    for (const width of [375, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 812 }, isMobile: width === 375, hasTouch: width === 375 });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/dm/${handle}`);
        const header = page.locator("main header");
        const usage = header.getByRole("button", { name: /^Agents' usage here/ });
        const pin = header.getByRole("button", { name: `Pin @${handle}`, exact: true });
        const details = header.getByRole("button", { name: "Details", exact: true });
        await usage.waitFor();
        for (const button of [usage, pin, details]) {
          expect(await button.evaluate((el) => ({
            height: el.getBoundingClientRect().height,
            border: el.ownerDocument.defaultView?.getComputedStyle(el).borderTopWidth,
            icon: el.querySelector("svg")?.getBoundingClientRect().height,
          }))).toEqual({ height: 28, border: "0px", icon: 16 });
        }
        await details.locator('[data-pier-icon="info"]').waitFor();
        await usage.press("Enter");
        const dialog = page.getByRole("dialog", { name: "Agents' usage here" });
        await dialog.waitFor();
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await expect.poll(() => usage.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true);
        await pin.press("Space");
        const pinned = header.getByRole("button", { name: `Unpin @${handle}`, exact: true });
        await pinned.locator('[data-pier-icon="pinned"]').waitFor();
        await pinned.press("Space");
        await pin.locator('[data-pier-icon="pin"]').waitFor();
        await details.press("Enter");
        await page.getByRole("tablist", { name: "Agent details sections" }).waitFor();
        await page.keyboard.press("Escape");
        await expect.poll(() => details.getAttribute("aria-pressed")).toBe("false");
        if (width === 375) continue;

        // Beside the widest pane the name stays whole and the buttons in reach, all in one line.
        const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Plan", content: "First things first." });
        await page.setViewportSize({ width: 1177, height: 812 });
        await page.evaluate(`localStorage.setItem("pier.sidePaneLayout", "docked"); localStorage.setItem("pier.sidePaneWidth", "4000"); location.hash = ${JSON.stringify(`#/dm/${handle}?pane=${encodeURIComponent(`/d/${doc.ref}`)}`)}`);
        await page.reload();
        const narrow = header.filter({ hasText: "Scout" });
        await narrow.getByText("12.2M tokens").waitFor();
        await page.locator("[data-side-pane] h2").filter({ hasText: doc.ref }).waitFor();
        const { width: room, height } = (await narrow.boundingBox())!;
        expect([room, height]).toEqual([320, 52]);
        expect(await narrow.getByRole("heading").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
        // A click goes to the middle of a button, and fails where something else lies over it.
        await pin.click();
        await pinned.click();
        await details.click();
        await page.getByRole("tablist", { name: "Agent details sections" }).waitFor();
      } finally {
        await context.close();
      }
    }
  }, 45_000);

  it("pins agent and human DMs via desktop sidebar and shared mobile DM header, syncs live, and surfaces >200-cap unread DMs via inbox:updated", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;

    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });

    const dPage = await desktopContext.newPage();
    const mPage = await mobileContext.newPage();
    try {
      await signIn(dPage, reader.token);
      await signIn(mPage, reader.token);

      const dNav = dPage.locator('nav[aria-label="Conversations"]');
      const mNav = mPage.locator('nav[aria-label="Conversations"]');
      const dPinnedPanel = dNav.locator("#sidebar-section-pinned");
      const dDmsPanel = dNav.locator("#sidebar-section-dms");

      // 1) Pin a channel first, then pin a never-messaged agent from the desktop sidebar.
      await dNav.locator(`button[data-channel-pin="${workspace.channelId}"]`).click({ force: true });
      await dPinnedPanel.locator(`a[href="#/c/${workspace.channelName}"]`).waitFor();

      // A direct message with nothing new waits behind the fold row (T-693).
      await dNav.locator("button[data-dm-fold]").click();
      const dAgentPin = dDmsPanel.locator(`button[data-dm-pin="${quietAgent.id}"]`);
      await dAgentPin.click({ force: true });
      await dPinnedPanel.locator(`a[href="#/dm/${quietAgent.handle}"]`).waitFor();
      expect(await dDmsPanel.locator(`a[href="#/dm/${quietAgent.handle}"]`).count()).toBe(0);

      // Keyboard focus stays on the moved pin button in `Pinned`.
      expect(await dPage.evaluate('document.activeElement?.getAttribute("data-dm-pin") ?? null')).toBe(quietAgent.id);

      // Mobile home `#/` receives live `actors:updated`: quiet pinned agent is in `Pinned` and removed from `directMessages`.
      await mPage.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      const mPinnedPanel = mNav.locator("#sidebar-section-pinned");
      await mPinnedPanel.locator(`a[href="#/dm/${quietAgent.handle}"]`).waitFor();
      expect(await mNav.locator(`[data-mobile-dm-tile="${quietAgent.handle}"]`).count()).toBe(0);
      expect((await mPage.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);

      // Mobile Pinned aligns pinned agent avatar with pinned channel icon (36x36, same left edge, text start, and row height).
      const mPinnedBoxes = await mPinnedPanel.locator("a").evaluateAll((links) =>
        links.map((a) => {
          const row = a.children.item(0);
          const icon = row?.children.item(0);
          const label = row?.children.item(1);
          if (icon == null || label == null) throw new Error(`Missing icon or label inside ${a.getAttribute("href")}`);
          const aRect = a.getBoundingClientRect();
          const iRect = icon.getBoundingClientRect();
          const lRect = label.getBoundingClientRect();
          return {
            href: a.getAttribute("href"),
            rowHeight: Math.round(aRect.height),
            iconLeft: Math.round(iRect.left),
            iconWidth: Math.round(iRect.width),
            iconHeight: Math.round(iRect.height),
            iconCenterY: Math.round(iRect.top + iRect.height / 2 - aRect.top),
            textLeft: Math.round(lRect.left),
            textCenterY: Math.round(lRect.top + lRect.height / 2 - aRect.top),
          };
        }),
      );
      expect(mPinnedBoxes).toHaveLength(2);
      const [mChannelBox, mAgentBox] = mPinnedBoxes;
      expect(mAgentBox).toMatchObject({
        rowHeight: mChannelBox!.rowHeight,
        iconLeft: mChannelBox!.iconLeft,
        iconWidth: 36,
        iconHeight: 36,
        iconCenterY: mChannelBox!.iconCenterY,
        textLeft: mChannelBox!.textLeft,
        textCenterY: mChannelBox!.textCenterY,
      });

      // 2) Mobile pins a human DM (which has no `AgentDetails`) via the shared DM conversation header button.
      await mPage.goto(`${server.url}/#/dm/${colleague.handle}`, { waitUntil: "networkidle" });
      const mHumanHeaderPin = mPage.locator(`header button[data-dm-header-pin="${colleague.id}"]`);
      await mHumanHeaderPin.waitFor();
      expect((await mPage.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);
      await mHumanHeaderPin.click();
      await expect.poll(async () => await mHumanHeaderPin.getAttribute("aria-pressed")).toBe("true");

      // Desktop receives live sync and interleaves channel -> agent -> human in `Pinned` order without duplicates.
      await dPinnedPanel.locator(`a[href="#/dm/${colleague.handle}"]`).waitFor();
      expect(await dDmsPanel.locator(`a[href="#/dm/${colleague.handle}"]`).count()).toBe(0);
      const pinnedHrefs = await dPinnedPanel.locator("a").evaluateAll((links) => links.map((a) => a.getAttribute("href")));
      expect(pinnedHrefs).toEqual([
        `#/c/${workspace.channelName}`,
        `#/dm/${quietAgent.handle}`,
        `#/dm/${colleague.handle}`,
      ]);

      // Desktop keeps one 16px icon column for channels and both kinds of direct messages, pinned or not.
      const measureDesktopRows = (panel: ReturnType<typeof dNav.locator>) =>
        panel.locator("a").evaluateAll((links) =>
          links.map((a) => {
            const icon = a.children.item(0);
            const label = a.children.item(1);
            if (icon == null || label == null) throw new Error(`Missing icon or label inside ${a.getAttribute("href")}`);
            const aRect = a.getBoundingClientRect();
            const iRect = icon.getBoundingClientRect();
            const lRect = label.getBoundingClientRect();
            return {
              href: a.getAttribute("href"),
              rowHeight: Math.round(aRect.height),
              iconLeft: Math.round(iRect.left),
              iconWidth: Math.round(iRect.width),
              iconHeight: Math.round(iRect.height),
              iconCenterY: Math.round(iRect.top + iRect.height / 2 - aRect.top),
              textLeft: Math.round(lRect.left),
              textCenterY: Math.round(lRect.top + lRect.height / 2 - aRect.top),
            };
          }),
        );
      const dPinnedBoxes = await measureDesktopRows(dPinnedPanel);
      const [dChannelBox, dAgentBox, dHumanBox] = dPinnedBoxes;
      const dUnpinnedDmBoxes = await measureDesktopRows(dDmsPanel);
      expect(dUnpinnedDmBoxes.length).toBeGreaterThan(0);
      for (const dmBox of [dAgentBox, dHumanBox, ...dUnpinnedDmBoxes]) {
        expect(dmBox).toMatchObject({
          rowHeight: dChannelBox!.rowHeight,
          iconLeft: dChannelBox!.iconLeft,
          iconWidth: 16,
          iconHeight: 16,
          iconCenterY: dChannelBox!.iconCenterY,
          textLeft: dChannelBox!.textLeft,
          textCenterY: dChannelBox!.textCenterY,
        });
      }

      // Agent DM header on mobile also offers the shared pin button alongside `Details` with zero horizontal overflow.
      await mPage.goto(`${server.url}/#/dm/${quietAgent.handle}`, { waitUntil: "networkidle" });
      const mAgentHeaderPin = mPage.locator(`header button[data-dm-header-pin="${quietAgent.id}"]`);
      await mAgentHeaderPin.waitFor();
      expect(await mAgentHeaderPin.getAttribute("aria-pressed")).toBe("true");
      expect((await mPage.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);

      // 3) Overflow unread DM (> 200 inbox cap): send unread DM from workspace.agent, push it past 200 unread Tasks. Put off
      // with Later, as one that needs the reader is listed past the cap (T-1186).
      const { message: older } = await api<SendMessageResponse>(
        "POST", `/api/conversations/@${reader.handle}/messages`, { content: "Older unread agent DM" }, workspace.agent.token,
      );
      const putOff = { laterUntil: new Date(Date.now() + 3_600_000), laterSeq: older.conv_seq };
      await database.db.insert(readStates).values({ actorId: reader.id, targetKind: "conv", targetId: older.conversation_id, following: true, ...putOff })
        .onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: putOff });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await seedUnreadTasks(database.db, reader.id, workspace.agentId, 202);

      // Navigate mobile back to `#/` and reload both pages so inbox reflects the >200 cap seeded directly in DB.
      await mPage.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      await mPage.reload({ waitUntil: "networkidle" });
      await dPage.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "networkidle" });
      await dPage.reload({ waitUntil: "networkidle" });
      await mNav.locator('button[data-sidebar-section="dms"]').click();
      await mNav.locator(`[data-mobile-dm-tile="${workspace.agent.handle}"]`).waitFor();
      expect(await mNav.locator(`[data-mobile-active-item="dm:${workspace.agentId}"]`).count()).toBe(0);

      // Desktop pins `workspace.agent` -> mobile receives `actors:updated` + `inbox:updated` live and hoists it into `Active` with unread count 1.
      // Past the inbox cap the desktop does not know this DM is unread, so it waits behind the fold row (T-693).
      await dNav.locator("button[data-dm-fold]").click();
      await dDmsPanel.locator(`button[data-dm-pin="${workspace.agentId}"]`).click({ force: true });
      const dPinnedOverflowRow = dPinnedPanel.locator(`a[href="#/dm/${workspace.agent.handle}"]`);
      await dPinnedOverflowRow.waitFor();
      await expect.poll(async () => (await dPinnedOverflowRow.textContent()) ?? "").toContain("1");

      const mActiveOverflowRow = mNav.locator(`[data-mobile-active-item="dm:${workspace.agentId}"]`);
      await mActiveOverflowRow.waitFor();
      await expect.poll(async () => (await mActiveOverflowRow.textContent()) ?? "").toContain("Older unread agent DM");

      // Unpin from desktop -> mobile drops it live from `Active` and returns it to `directMessages`.
      await dPinnedPanel.locator(`button[data-dm-pin="${workspace.agentId}"]`).click({ force: true });
      await expect.poll(async () => await mNav.locator(`[data-mobile-active-item="dm:${workspace.agentId}"]`).count()).toBe(0);
      await mNav.locator(`[data-mobile-dm-tile="${workspace.agent.handle}"]`).waitFor();
    } finally {
      await desktopContext.close();
      await mobileContext.close();
    }
  }, 60_000);
});
