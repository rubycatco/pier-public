/**
 * End-to-end verification of `#` channel completion across message composers
 * and Doc comment/reply boxes in WebKit at desktop (`1280x800`) and phone
 * (`375x812`) viewports (T-182).
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describeWeb("# channel completion in WebKit (T-182)", () => {
  const memberHandle = "alice";
  let memberToken = "";
  let generalName = "";
  let docRef = "";

  it.beforeAll(async ({ web: { api: apiCall, database, workspace } }) => {
    const alice = await database.db.transaction(async (tx) => {
      const created = await createActor(tx, "human", {
        handle: memberHandle,
        displayName: "Alice Lin",
        role: "member",
      });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: created.id,
      });
      return created;
    });
    memberToken = alice.token;
    // The seeded home channel is named `channel-<8 hex digits>`, which matches queries such as `#de` and `#12` as a
    // substring about once in twenty runs. A fixed name keeps every list asserted below independent of that draw.
    generalName = "general";
    await apiCall("PATCH", `/api/channels/${encodeURIComponent(workspace.channelName)}`, { name: generalName });

    // Joined public and private channels for alice.
    await apiCall("POST", "/api/channels", { name: "design", private: false, members: [memberHandle] });
    await apiCall("POST", "/api/channels", { name: "vault-alice", private: true, members: [memberHandle] });

    // Unjoined visible public channels (including a pure-numeric valid channel name `#123`).
    await apiCall("POST", "/api/channels", { name: "dev", private: false, members: [] });
    await apiCall("POST", "/api/channels", { name: "123", private: false, members: [] });

    // Hidden private channel (alice is not a member) and an archived channel (excluded from open channels).
    await apiCall("POST", "/api/channels", { name: "secret-owner", private: true, members: [] });
    await apiCall("POST", "/api/channels", {
      name: "archived-ops",
      private: false,
      members: [memberHandle],
    });
    const allChannels = await apiCall<{ channels: { id: string; name: string | null }[] }>("GET", "/api/channels");
    const archivedId = allChannels.channels.find((ch) => ch.name === "archived-ops")?.id;
    if (archivedId === undefined) throw new Error("Expected archived-ops channel to exist");
    await apiCall("POST", `/api/channels/${encodeURIComponent(archivedId)}/archive`);

    // Seed a couple of messages in the primary channel so the screen has realistic context.
    await apiCall("POST", `/api/conversations/${encodeURIComponent(`#${generalName}`)}/messages`, {
      content: "Welcome to the workspace. Reference channels with #name to link them.",
    });

    // Seed a Doc visible to everyone to test `#` completion in Doc comment and reply inputs.
    const createdDoc = await apiCall<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Channel Completion Notes",
      content: "# Channel Completion Notes\n\nDiscuss where to post updates across channels.",
    });
    docRef = createdDoc.doc.ref;
  }, 60_000);

  it("completes visible channels (joined first), respects boundaries, navigates by keyboard, and works in Doc comments on desktop", async ({ web: { browser, server, signIn } }) => {
    const screenshotDir = process.env.PIER_T182_SCREENSHOT_DIR;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();

    try {
      await signIn(page, memberToken);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(generalName)}`, { waitUntil: "networkidle" });

      const composer = page.locator("div[data-composer-box] textarea");
      const composerBoxEl = page.locator("div[data-composer-box]");
      const channelList = page.locator('ul[role="listbox"][aria-label="Channel"]:not([hidden])');
      const mentionList = page.locator('ul[role="listbox"][aria-label="Mention"]:not([hidden])');

      await composer.waitFor();
      await composer.click();
      await page.keyboard.type("#");
      await channelList.waitFor();

      // Popup matches composer width and renders a single flat list without section headers.
      const composerBox = await composerBoxEl.boundingBox();
      const listBox = await channelList.boundingBox();
      expect(composerBox).not.toBeNull();
      expect(listBox).not.toBeNull();
      expect(Math.abs((listBox?.x ?? 0) - (composerBox?.x ?? -999))).toBeLessThanOrEqual(1);
      expect(Math.abs((listBox?.width ?? 0) - (composerBox?.width ?? -999))).toBeLessThanOrEqual(1);
      expect(await channelList.locator("li[data-mention-section]").count()).toBe(0);

      // Visible channels only, joined ranked ahead of unjoined, alphabetical within each group.
      const expectedJoined = ["design", generalName, "vault-alice"].toSorted((a, b) => a.localeCompare(b));
      const expectedOrder = [...expectedJoined, "123", "dev"];
      const actualOrder = await channelList.locator('li[role="option"]').evaluateAll((items) =>
        items.map((el) => el.getAttribute("data-channel-option")),
      );
      expect(actualOrder).toEqual(expectedOrder);

      if (screenshotDir !== undefined && screenshotDir !== "") {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({ path: join(screenshotDir, "desktop-channel-completion.png") });
      }

      // ArrowDown / ArrowUp move selection; Escape dismisses the popup.
      expect(await channelList.locator('li[role="option"]').nth(0).getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("ArrowDown");
      expect(await channelList.locator('li[role="option"]').nth(1).getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("ArrowUp");
      expect(await channelList.locator('li[role="option"]').nth(0).getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("Escape");
      await expect.poll(async () => channelList.count()).toBe(0);

      // Regression checks: heading `# 标题`, `##`, CJK-glued `见#dev`, and Markdown code must NOT open the popup.
      for (const nonTrigger of ["# 标题", "##", "见#dev", "`echo #de"]) {
        await composer.fill("");
        await composer.click();
        await page.keyboard.type(nonTrigger);
        expect(await channelList.count()).toBe(0);
      }
      await composer.fill("");
      await composer.click();
      await page.keyboard.type("```sh");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("echo #de");
      expect(await channelList.count()).toBe(0);

      // CJK punctuation before `#` (`见：#dev`) opens completion; Enter inserts `#dev `.
      await composer.fill("");
      await composer.click();
      await page.keyboard.type("见：#dev");
      await channelList.waitFor();
      expect(
        await channelList.locator('li[role="option"]').evaluateAll((items) =>
          items.map((el) => el.getAttribute("data-channel-option")),
        ),
      ).toEqual(["dev"]);
      await page.keyboard.press("Enter");
      await expect.poll(async () => channelList.count()).toBe(0);
      expect(await composer.inputValue()).toBe("见：#dev ");

      // Numeric valid channel `#123` is also completable via Tab.
      await page.keyboard.type("and #12");
      await channelList.waitFor();
      expect(
        await channelList.locator('li[role="option"]').evaluateAll((items) =>
          items.map((el) => el.getAttribute("data-channel-option")),
        ),
      ).toEqual(["123"]);
      await page.keyboard.press("Tab");
      await expect.poll(async () => channelList.count()).toBe(0);
      expect(await composer.inputValue()).toBe("见：#dev and #123 ");

      // Send the message: `#dev` renders as a clickable channel link while `#123` stays plain text.
      await page.keyboard.press("Enter");
      const devLink = page.locator('a[data-pier-ref="#dev"]').last();
      await devLink.waitFor();
      expect(await devLink.getAttribute("href")).toBe("#/c/dev");
      expect(await page.locator('a[data-pier-ref="#123"]').count()).toBe(0);
      await page.getByText("and #123").waitFor();

      // Existing `@` completion after CJK (`请@`) still works.
      await composer.click();
      await page.keyboard.type("请@");
      await mentionList.waitFor();
      await page.keyboard.press("Escape");
      await expect.poll(async () => mentionList.count()).toBe(0);
      await composer.fill("");

      // Clicking `#dev` navigates to `#/c/dev`.
      await devLink.click();
      await page.waitForURL("**/c/dev");

      // Doc comment box and reply box share `useMentions` and support `#` channel completion too.
      await page.goto(`${server.url}/#/d/${encodeURIComponent(docRef)}`, { waitUntil: "networkidle" });
      const commentBox = page.locator('textarea[aria-label="New comment"]');
      await commentBox.waitFor();
      await commentBox.click();
      await page.keyboard.type("Compare with #de");
      await channelList.waitFor();
      // Joined `design` ranks ahead of unjoined `dev`.
      expect(
        await channelList.locator('li[role="option"]').evaluateAll((items) =>
          items.map((el) => el.getAttribute("data-channel-option")),
        ),
      ).toEqual(["design", "dev"]);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect(await commentBox.inputValue()).toBe("Compare with #dev ");
      await page.getByRole("button", { name: /^Comment$/i }).click();
      await page.locator('aside[aria-label="Comments"] a[data-pier-ref="#dev"]').waitFor();

      // Reply input in Doc comments also supports `#` completion.
      await page.locator('aside[aria-label="Comments"]').getByRole("button", { name: /^Reply$/i }).click();
      const replyBox = page.locator('aside[aria-label="Comments"] input[role="combobox"]');
      await replyBox.waitFor();
      await page.keyboard.type("#va");
      await channelList.waitFor();
      expect(
        await channelList.locator('li[role="option"]').evaluateAll((items) =>
          items.map((el) => el.getAttribute("data-channel-option")),
        ),
      ).toEqual(["vault-alice"]);
      await page.keyboard.press("Tab");
      expect(await replyBox.inputValue()).toBe("#vault-alice ");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("opens full-width without overflow and inserts #channel on tap in mobile viewport", async ({ web: { browser, server, signIn } }) => {
    const screenshotDir = process.env.PIER_T182_SCREENSHOT_DIR;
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
      await signIn(page, memberToken);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(generalName)}`, { waitUntil: "networkidle" });

      const composer = page.locator("div[data-composer-box] textarea");
      const composerBoxEl = page.locator("div[data-composer-box]");
      const channelList = page.locator('ul[role="listbox"][aria-label="Channel"]:not([hidden])');

      await composer.waitFor();
      await composer.tap();
      await page.keyboard.type("See #");
      await channelList.waitFor();

      // Full-width alignment with composer and zero horizontal overflow on 375px phone width.
      const composerBox = await composerBoxEl.boundingBox();
      const listBox = await channelList.boundingBox();
      expect(composerBox).not.toBeNull();
      expect(listBox).not.toBeNull();
      expect(Math.abs((listBox?.x ?? 0) - (composerBox?.x ?? -999))).toBeLessThanOrEqual(1);
      expect(Math.abs((listBox?.width ?? 0) - (composerBox?.width ?? -999))).toBeLessThanOrEqual(1);

      const overflow = (await page.evaluate(`({
        clientWidth: document.documentElement.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      })`)) as { clientWidth: number; docScrollWidth: number; bodyScrollWidth: number };
      expect(overflow.clientWidth).toBe(375);
      expect(overflow.docScrollWidth).toBeLessThanOrEqual(375);
      expect(overflow.bodyScrollWidth).toBeLessThanOrEqual(375);

      if (screenshotDir !== undefined && screenshotDir !== "") {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({ path: join(screenshotDir, "mobile-channel-completion.png") });
      }

      await channelList.locator('li[data-channel-option="dev"]').tap();
      await expect.poll(async () => channelList.count()).toBe(0);
      expect(await composer.inputValue()).toBe("See #dev ");
    } finally {
      await context.close();
    }
  }, 60_000);
});
