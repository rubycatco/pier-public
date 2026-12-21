/**
 * End-to-end verification of highlighted and clickable `@mention` rendering across
 * channels, threads, DMs, Tasks, and Docs in WebKit at desktop (`1280x800`) and
 * phone (`375x812`) viewports (T-152).
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { Page } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

async function installClipboardSpy(page: Page): Promise<void> {
  await page.addInitScript(`(() => {
    const copied = [];
    window.__copiedHandles = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          copied.push(text);
        },
      },
    });
  })()`);
}

async function readCopiedHandles(page: Page): Promise<string[]> {
  return (await page.evaluate("Array.from(window.__copiedHandles ?? [])")) as string[];
}

describeWeb("highlighted and clickable @mentions in WebKit (T-152)", () => {
  const colleagueHandle = "alice";
  const outsiderHandle = "bob";
  let generalChannel = "";
  let rootSeq = 0;
  let taskRef = "";
  let docRef = "";

  it.beforeAll(async ({ web: { api: apiCall, database, workspace } }) => {
    const colleague = await database.db.transaction(async (tx) => {
      const alice = await createActor(tx, "human", { handle: colleagueHandle, displayName: "Alice Chen", role: "member" });
      await createActor(tx, "human", { handle: outsiderHandle, displayName: "Bob Outside", role: "member" });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: alice.id,
      });
      return alice;
    });

    generalChannel = `#${workspace.channelName}`;
    const ownerHandle = workspace.owner.handle;
    const agentHandle = workspace.agent.handle;
    const upperAgentHandle = agentHandle.toUpperCase();

    // 1. Channel root message with self mention, mixed-case other mention, and non-mention tokens.
    const rootMsg = await apiCall<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(generalChannel)}/messages`,
      {
        content: [
          `Hey @${ownerHandle} and @${upperAgentHandle}, please review this update.`,
          `Plain tokens stay plain: @typo, email@${agentHandle}.com, @@${agentHandle}, and \`@${agentHandle}\`.`,
          `Author link stays intact: [@${agentHandle}](https://example.com/@${agentHandle}).`,
          "",
          `> Quoted @${agentHandle} and @${ownerHandle} stay plain.`,
          "",
          "```sh",
          `pier send @${agentHandle} hi`,
          "```",
        ].join("\n"),
      },
      colleague.token,
    );
    rootSeq = rootMsg.message.conv_seq;

    // 2. Thread reply under root message.
    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(`${generalChannel}:${rootSeq}`)}/messages`,
      { content: `Thread follow-up for @${ownerHandle} and @${agentHandle}.` },
      colleague.token,
    );

    // 3. Direct message from agent to owner mentioning both owner and an outsider not in this DM.
    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(`@${ownerHandle}`)}/messages`,
      { content: `DM check for @${ownerHandle}; outsider @${outsiderHandle} is not in this DM.` },
      workspace.agent.token,
    );

    // 4. Task conversation with a message mentioning both owner and agent.
    const createdTask = await apiCall<{ task: { ref: string } }>("POST", "/api/tasks", {
      title: "Verify mention highlighting in Task workrooms",
      home: generalChannel,
      assignee: agentHandle,
    });
    taskRef = createdTask.task.ref;
    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(taskRef)}/messages`,
      { content: `Task note for @${ownerHandle} and @${agentHandle}.` },
      colleague.token,
    );

    // 4b. Normal channel message (no self-mention tint) mentioning colleague alongside a Task ref.
    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(generalChannel)}/messages`,
      { content: `Looping in @${colleagueHandle} on ${taskRef} for final sign-off.` },
    );

    // 5. Doc with @mentions in both its body (plain) and its Doc conversation (highlighted).
    const createdDoc = await apiCall<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Mentions Guide",
      content: `# Mentions Guide\n\nDoc prose mentions @${ownerHandle} and @${agentHandle} without highlighting.`,
    });
    docRef = createdDoc.doc.ref;
    await apiCall(
      "POST",
      `/api/conversations/${encodeURIComponent(docRef)}/messages`,
      { content: `Doc discussion pinging @${agentHandle} and @${ownerHandle}.` },
      colleague.token,
    );
  }, 60_000);

  it("highlights counted mentions on desktop, supports mouse + keyboard activation, and scopes to message streams", async ({ web: { browser, server, signIn, workspace } }) => {
    const screenshotDir = process.env.PIER_T152_SCREENSHOT_DIR;
    const ownerHandle = workspace.owner.handle;
    const agentHandle = workspace.agent.handle;
    const upperAgentHandle = agentHandle.toUpperCase();

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    await installClipboardSpy(page);

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });

      const selfBtn = page.locator('button[data-pier-mention="self"]');
      const agentBtn = page.locator(`button[data-pier-mention="other"][data-finger-trigger="${agentHandle}"]`);
      const colleagueBtn = page.locator(`button[data-pier-mention="other"][data-finger-trigger="${colleagueHandle}"]`);
      await selfBtn.waitFor();
      await agentBtn.waitFor();
      await colleagueBtn.waitFor();

      // Only the prose occurrences highlight; blockquote, code, typo, email, and author link do not.
      expect(await selfBtn.count()).toBe(1);
      expect(await page.locator('button[data-pier-mention="other"]').count()).toBe(2);
      expect(await selfBtn.textContent()).toBe(`@${ownerHandle}`);
      expect(await selfBtn.getAttribute("title")).toContain(`@${ownerHandle}`);
      expect(await agentBtn.textContent()).toBe(`@${upperAgentHandle}`);
      expect(await colleagueBtn.textContent()).toBe(`@${colleagueHandle}`);
      expect(await colleagueBtn.getAttribute("title")).toBe(`Inspect Alice Chen (@${colleagueHandle})`);
      const authorLink = page.locator(`a[href="https://example.com/@${agentHandle}"]`);
      expect(await authorLink.count()).toBe(1);
      expect(await authorLink.getAttribute("data-pier-mention")).toBeNull();

      // Keyboard focus & activation on self mention pill opens the finger card with a Copy action (macOS WebKit uses Alt+Tab).
      const focusNextKey = process.platform === "darwin" ? "Alt+Tab" : "Tab";
      await page.keyboard.press(focusNextKey);
      for (let step = 0; step < 80; step += 1) {
        const isSelf = await selfBtn.evaluate((el) => el.ownerDocument.activeElement === el);
        if (isSelf) break;
        await page.keyboard.press(focusNextKey);
      }
      expect(await selfBtn.evaluate((el) => el.ownerDocument.activeElement === el)).toBe(true);
      expect(await selfBtn.evaluate((el) => el.matches(":focus-visible"))).toBe(true);

      if (screenshotDir !== undefined && screenshotDir !== "") {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({ path: join(screenshotDir, "desktop-light-focus.png") });
      }

      await page.keyboard.press("Enter");
      const selfCard = page.locator(`[data-finger-card="${ownerHandle}"]`);
      await selfCard.waitFor();
      await selfCard.locator('button[data-finger-action="copy-handle"]').click();
      await page.getByText(`Copied @${ownerHandle}`).waitFor();
      expect(await readCopiedHandles(page)).toEqual([`@${ownerHandle}`]);

      // Activate the other-actor mention pill via keyboard Enter to inspect and jump to DM.
      await agentBtn.focus();
      await page.keyboard.press("Enter");
      const agentCard = page.locator(`[data-finger-card="${agentHandle}"]`);
      await agentCard.waitFor();
      await agentCard.locator('a[data-finger-action="dm"]').click();
      await page.waitForURL(`**/#/dm/${encodeURIComponent(agentHandle)}`);

      // In the 2-person DM, self mention highlights while outsider @bob stays plain (not in message.mentions).
      const dmSelf = page.locator('button[data-pier-mention="self"]');
      await dmSelf.waitFor();
      expect(await dmSelf.count()).toBe(1);
      expect(await page.locator('button[data-pier-mention="other"]').count()).toBe(0);
      await page.getByText(`outsider @${outsiderHandle} is not in this DM.`).waitFor();

      // Return to channel and verify pointer click on other mention opens the finger card and links to DM.
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      await agentBtn.waitFor();
      await agentBtn.click();
      await page.locator(`[data-finger-card="${agentHandle}"] a[data-finger-action="dm"]`).click();
      await page.waitForURL(`**/#/dm/${encodeURIComponent(agentHandle)}`);

      // Dark color-scheme context renders dark mention pills cleanly.
      const darkContext = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        colorScheme: "dark",
        serviceWorkers: "block",
      });
      try {
        const darkPage = await darkContext.newPage();
        await signIn(darkPage);
        await darkPage.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, {
          waitUntil: "networkidle",
        });
        await darkPage.locator('button[data-pier-mention="self"]').waitFor();
        await darkPage.locator(`button[data-pier-mention="other"][data-finger-trigger="${colleagueHandle}"]`).waitFor();
        if (screenshotDir !== undefined && screenshotDir !== "") {
          await darkPage.screenshot({ path: join(screenshotDir, "desktop-dark.png") });
        }
      } finally {
        await darkContext.close();
      }

      // Thread view: both RootMessage card and thread reply highlight valid mentions.
      await page.goto(
        `${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${rootSeq}`)}`,
        { waitUntil: "networkidle" },
      );
      const rootCard = page.locator(`[data-thread-root-card="${rootSeq}"]`);
      await rootCard.waitFor();
      expect(await rootCard.locator('button[data-pier-mention="self"]').count()).toBe(1);
      expect(await rootCard.locator('button[data-pier-mention="other"]').count()).toBe(1);
      // Total mentions in thread pane = 2 self (root + reply) and 2 other (root + reply).
      expect(await page.locator('button[data-pier-mention="self"]').count()).toBeGreaterThanOrEqual(2);
      expect(await page.locator('button[data-pier-mention="other"]').count()).toBeGreaterThanOrEqual(2);

      // Task conversation highlights valid mentions.
      await page.goto(`${server.url}/#/t/${encodeURIComponent(taskRef)}`, { waitUntil: "networkidle" });
      await page.locator('button[data-pier-mention="self"]').waitFor();
      expect(await page.locator('button[data-pier-mention="other"]').count()).toBe(1);

      // Doc conversation highlights valid mentions, whereas Doc prose reading page keeps @mentions plain.
      await page.goto(`${server.url}/#/t/${encodeURIComponent(docRef)}`, { waitUntil: "networkidle" });
      await page.locator('button[data-pier-mention="self"]').waitFor();
      expect(await page.locator('button[data-pier-mention="other"]').count()).toBe(1);

      await page.goto(`${server.url}/#/d/${encodeURIComponent(docRef)}`, { waitUntil: "networkidle" });
      await page.getByText(`Doc prose mentions @${ownerHandle} and @${agentHandle} without highlighting.`).waitFor();
      expect(await page.locator("[data-pier-mention]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("supports tapping self and other mentions on phone width without overflow or triggering the touch action bar", async ({ web: { browser, server, signIn, workspace } }) => {
    const screenshotDir = process.env.PIER_T152_SCREENSHOT_DIR;
    const ownerHandle = workspace.owner.handle;
    const agentHandle = workspace.agent.handle;

    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent: IPHONE_USER_AGENT,
    });
    const page = await context.newPage();
    await installClipboardSpy(page);

    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });

      const selfBtn = page.locator('button[data-pier-mention="self"]');
      const otherBtn = page.locator(`button[data-pier-mention="other"][data-finger-trigger="${agentHandle}"]`);
      await selfBtn.waitFor();
      await otherBtn.waitFor();

      const overflow = (await page.evaluate(`({
        clientWidth: document.documentElement.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      })`)) as { clientWidth: number; docScrollWidth: number; bodyScrollWidth: number };
      expect(overflow.clientWidth).toBe(375);
      expect(overflow.docScrollWidth).toBeLessThanOrEqual(375);
      expect(overflow.bodyScrollWidth).toBeLessThanOrEqual(375);

      // Tap self mention: opens the finger card with Copy action without revealing the row touch action bar.
      await selfBtn.tap();
      const selfCard = page.locator(`[data-finger-card="${ownerHandle}"]`);
      await selfCard.waitFor();
      expect(await page.locator("[data-touch-action-row]").count()).toBe(0);
      await selfCard.locator('button[data-finger-action="copy-handle"]').tap();
      await page.getByText(`Copied @${ownerHandle}`).waitFor();
      expect(await readCopiedHandles(page)).toEqual([`@${ownerHandle}`]);

      if (screenshotDir !== undefined && screenshotDir !== "") {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({ path: join(screenshotDir, "mobile-light-copied.png") });
      }

      // Tap other mention: opens finger card and links straight to DM.
      await otherBtn.tap();
      const agentCard = page.locator(`[data-finger-card="${agentHandle}"]`);
      await agentCard.waitFor();
      await agentCard.locator('a[data-finger-action="dm"]').tap();
      await page.waitForURL(`**/#/dm/${encodeURIComponent(agentHandle)}`);
    } finally {
      await context.close();
    }
  }, 60_000);
});

describeWeb("agent details in mention suggestions (T-1379)", () => {
  const description = "Checks releases and reviews code. " + "核对部署步骤和回滚说明。".repeat(10);
  let memberToken: string;

  it.beforeAll(async ({ web: { database, workspace } }) => {
    memberToken = await database.db.transaction(async (tx) => {
      const reader = await createActor(tx, "human", { handle: "reviewer", displayName: "Jo" });
      const idle = await createActor(tx, "agent", { handle: "review", description: "  " });
      await createActor(tx, "agent", {
        handle: "review-builds", description, runtime: "codex", defaultRunnerId: workspace.runnerId,
      });
      for (const actorId of [reader.id, idle.id]) {
        await tx.insert(schema.conversationMembers).values({ conversationId: workspace.channelId, actorId });
      }
      return reader.token;
    });
  });

  it("keeps names and join warnings readable, and loads computer status once without moving the keyboard choice", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({
      viewport: { width: 320, height: 700 }, hasTouch: true, isMobile: true, serviceWorkers: "block",
    });
    const gate = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      let reads = 0;
      await page.route("**/api/runners", async (route) => {
        reads++;
        await gate.promise;
        await route.continue();
      });
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const field = page.locator("div[data-composer-box] textarea").first();
      await field.tap();
      expect(reads).toBe(0);
      await page.keyboard.type("@");
      const list = page.getByRole("listbox", { name: "Mention" });
      const options = list.getByRole("option");
      await list.getByText(description).waitFor();
      await page.keyboard.type("review");
      await expect.poll(() => options.count()).toBe(3);
      expect(await options.first().innerText()).toContain("agent");
      expect(await list.getByRole("option", { name: "@reviewer Jo", exact: true }).count()).toBe(1);
      const builds = options.last();
      expect(await builds.innerText()).toContain("+ Adds to channel");
      expect(await list.getByText("Computer offline").count()).toBe(0);
      await page.keyboard.press("ArrowUp");
      expect(await builds.getAttribute("aria-selected")).toBe("true");
      gate.resolve();
      await builds.getByText("Computer offline").waitFor();
      expect(await list.getByText("Computer offline").count()).toBe(1);
      expect(await field.getAttribute("aria-activedescendant")).toBe(await builds.getAttribute("id"));
      expect(await builds.evaluate((el) => {
        const bounds = el.parentElement!.getBoundingClientRect();
        const row = el.getBoundingClientRect();
        return row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1;
      })).toBe(true);
      expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await builds.getByText("@review-builds").evaluate((el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth)).toBe(true);
      expect(await builds.getByText(description).evaluate((el) => el.scrollWidth > el.clientWidth && el.clientWidth > 0)).toBe(true);
      await page.keyboard.press("Enter");
      expect(await field.inputValue()).toBe("@review-builds ");
      expect(reads).toBe(1);
    } finally {
      gate.resolve();
      await context.close();
    }
  }, 30_000);

  it("lets a member pick an agent by its description without requesting computer access", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({ hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page, memberToken);
      const reads: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/runners") reads.push(request.url());
      });
      await page.goto(`${server.url}/#/c/${workspace.channelName}`);
      const field = page.locator("div[data-composer-box] textarea").first();
      await field.tap();
      await page.keyboard.type("@review-b");
      const list = page.getByRole("listbox", { name: "Mention" });
      await list.getByText(description).waitFor();
      expect(await list.getByText("Computer offline").count()).toBe(0);
      await list.getByText(description).tap();
      expect(await field.inputValue()).toBe("@review-builds ");
      expect(reads).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
});
