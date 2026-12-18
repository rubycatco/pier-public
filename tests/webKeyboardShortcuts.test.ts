/**
 * End-to-end WebKit verification for Pier's web keyboard shortcuts (T-75):
 * 1. Layer-by-layer `Escape` dismissal with focus restoration and draft preservation
 *    (`Board → Task → Answer`, `Task → Ask`, `Thread → ImagePreview`, `Thread → MessageTracePane`,
 *    `@` mention suggestions, Channel `Details`, and DM `AgentDetails`), both with focus inside
 *    and outside the active sidebar.
 * 2. `TaskDecisionForm` & `Composer` `Enter` / `Shift+Enter` / `⌘·Ctrl+Enter` behavior across
 *    desktop and touch (`pointer: coarse`), including Chinese IME candidate selection (`isComposing`,
 *    `keyCode === 229`, and Safari's `compositionend`-before-`keydown` sequence), `event.repeat`
 *    long-press protection on empty approvals, and blank-answer gating.
 * 3. Keyboard Shortcuts reference dialog via `?` (outside editable fields only) and the sidebar button.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import type { Browser } from "playwright";
import { expect } from "vitest";

import { startDaemon, type Daemon } from "../packages/daemon/src/daemon.ts";
import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { scriptedDriver } from "../packages/daemon/src/runtime/testing.ts";
import {
  setAgentRuntime,
  startRun,
} from "../packages/server/src/db/testing.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

const activeElementText = (page: Awaited<ReturnType<Browser["newPage"]>>): Promise<string | undefined> =>
  page.evaluate("document.activeElement?.textContent?.trim()") as Promise<string | undefined>;

const activeElementAttr = (
  page: Awaited<ReturnType<Browser["newPage"]>>,
  attr: string,
): Promise<string | null | undefined> =>
  page.evaluate(`document.activeElement?.getAttribute(${JSON.stringify(attr)})`) as Promise<string | null | undefined>;

function buildSolidPng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes: Buffer): number => {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBytes = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBytes, data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, tail]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const offset = y * rowStride;
    raw[offset] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[offset + 1 + x * 3] = 0x1e;
      raw[offset + 2 + x * 3] = 0x3a;
      raw[offset + 3 + x * 3] = 0x5f;
    }
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describeWeb("web keyboard shortcuts in WebKit", () => {
  let daemon: Daemon;

  let channel = "";
  let dmTarget = "";
  let rootMessageSeq = 0;
  let answerTaskRef = "";
  let approvalTaskRef = "";
  let touchTaskRef = "";
  let docRef = "";

  it.beforeAll(async ({ web }) => {
    const { api, database, server, tempRoot, workspace } = web;
    await setAgentRuntime(database.db, workspace.agentId, "claude", "claude-opus-4-6-20261101-thinking-preview");

    daemon = await startDaemon({
      serverUrl: server.url,
      runnerToken: workspace.runnerToken,
      pierHome: join(tempRoot, "pier"),
      cliEntry: join(repositoryRoot, "packages/cli/src/main.ts"),
      version: "test",
      loadDriver: async () => ({
        ...scriptedDriver(async () => undefined),
        listModels: async () => ({ status: "ok" as const, models: [], side_question: true }),
      }),
      runHeartbeatMs: 60_000,
      killGraceMs: 300,
    });

    channel = `#${workspace.channelName}`;
    dmTarget = `@${workspace.agent.handle}`;

    // Upload a PNG attachment and post a channel message + thread reply containing the image.
    const pngBytes = buildSolidPng(240, 120);
    const attachQuery = new URLSearchParams({ to: channel, name: "thread_diagram.png" });
    const attachResponse = await fetch(`${server.url}/api/attachments?${attachQuery.toString()}`, {
      method: "POST",
      headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "image/png" },
      body: new Uint8Array(pngBytes),
    });
    if (!attachResponse.ok) throw new Error(`Attachment upload failed: ${attachResponse.status}`);
    const attached = (await attachResponse.json()) as { attachment: { markdown: string } };

    const rootMsg = await api<{ message: { id: string; conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: "Root message for keyboard shortcut tests." },
    );
    rootMessageSeq = rootMsg.message.conv_seq;

    const threadTarget = `${channel}:${rootMessageSeq}`;
    await api("POST", `/api/conversations/${encodeURIComponent(threadTarget)}/messages`, {
      content: `Screenshot inside thread:\n\n${attached.attachment.markdown}`,
    });

    // Task 1: waiting on owner's answer, with a live Run in its workroom so `Ask @agent` is ready.
    const t1 = await api<{ task: { id: string; ref: string; workroom_conversation_id: string } }>("POST", "/api/tasks", {
      title: "Keyboard Esc stack and Answer draft task",
      assignee: workspace.agent.handle,
      home: channel,
      from_message: { target: channel, seq: rootMessageSeq },
    });
    answerTaskRef = t1.task.ref;
    await api("PATCH", `/api/tasks/${answerTaskRef}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${answerTaskRef}`, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: workspace.owner.handle,
      waiting_note: "Should Esc close one layer at a time?",
    });

    await database.db.transaction(async (tx) => {
      await startRun(tx, workspace, {
        taskId: t1.task.id,
        targetConversationId: t1.task.workroom_conversation_id,
        status: "idle",
        runtime: "claude",
        model: "claude-opus-4-6-20261101-thinking-preview",
        runtimeSessionId: "sess-t75-ask",
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
    });

    // Task 2: waiting on owner's approval (for empty-note Enter & repeat-Enter protection).
    const t2 = await api<{ task: { id: string; ref: string } }>("POST", "/api/tasks", {
      title: "Approval Enter and repeat protection task",
      assignee: workspace.agent.handle,
      home: channel,
    });
    approvalTaskRef = t2.task.ref;
    await api("PATCH", `/api/tasks/${approvalTaskRef}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${approvalTaskRef}`, {
      status: "waiting",
      waiting_on: "approval",
      waiting_for: workspace.owner.handle,
      waiting_note: "Approve deploying static assets?",
    });

    // Task 3: waiting on owner's answer (for touch `pointer: coarse` Return newline vs Cmd+Enter submit).
    const t3 = await api<{ task: { id: string; ref: string } }>("POST", "/api/tasks", {
      title: "Touch Return newline vs Cmd+Enter task",
      assignee: workspace.agent.handle,
      home: channel,
    });
    touchTaskRef = t3.task.ref;
    await api("PATCH", `/api/tasks/${touchTaskRef}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${touchTaskRef}`, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: workspace.owner.handle,
      waiting_note: "Confirm touch keyboard behavior?",
    });

    const createdDoc = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Keyboard Shortcuts Spec",
      content: "## Overview\nInitial Doc body.",
      home: channel,
    });
    docRef = createdDoc.doc.ref;
  }, 60_000);

  it.afterAll(async () => {
    await daemon?.close();
  });

  it("peels Board → Task → Answer and Ask one layer per Esc, restores focus, and preserves drafts even when focus is outside the sidebar", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });

      const cardSelector = `a[data-task-card="${answerTaskRef}"]`;
      const card = page.locator(cardSelector);
      await card.waitFor();
      await card.focus();
      await page.keyboard.press("Enter");

      const taskPane = page.locator(`section[aria-label="Task ${answerTaskRef}"]`);
      await taskPane.waitFor();

      // 1. Expand `Ask @agent`, write an unsent question, collapse via Esc (even with focus outside the sidebar), and verify draft retention.
      const askButton = taskPane.locator('button[aria-controls]').filter({ hasText: `Ask @${workspace.agent.handle}` });
      await askButton.waitFor();
      await askButton.click();
      const askBox = taskPane.locator(`textarea[aria-label="Question for @${workspace.agent.handle}"]`);
      await askBox.waitFor();
      await askBox.fill("Why did you pick a two-tier Escape stack?");

      // Move focus outside the Task sidebar onto the Board heading, then press Esc once.
      await page.locator('header h1:has-text("Board")').click();
      await page.keyboard.press("Escape");
      expect(await askBox.count()).toBe(0);
      expect(await taskPane.isVisible()).toBe(true);
      expect(await activeElementText(page)).toBe(`Ask @${workspace.agent.handle}`);

      // Reopen Ask: unsent question draft is preserved.
      await page.keyboard.press("Enter");
      await askBox.waitFor();
      expect(await askBox.inputValue()).toBe("Why did you pick a two-tier Escape stack?");
      // Collapse Ask with Esc from inside the textarea before testing Answer.
      await askBox.focus();
      await page.keyboard.press("Escape");
      expect(await askBox.count()).toBe(0);
      expect(await taskPane.isVisible()).toBe(true);

      // 2. Board → Task → Answer: two independent Esc presses restore focus to Answer… then to the original card, preserving draft.
      const answerButton = taskPane.getByRole("button", { name: "Answer…" });
      await answerButton.click();
      const answerBox = taskPane.locator('textarea[aria-label="Answer"]');
      await answerBox.waitFor();
      await answerBox.fill("Yes, peel strictly one layer at a time.");

      // 1st Esc: collapses Answer form, keeps TaskPane open, focuses Answer… button.
      await page.keyboard.press("Escape");
      expect(await answerBox.count()).toBe(0);
      expect(await taskPane.isVisible()).toBe(true);
      expect(await activeElementText(page)).toBe("Answer…");

      // The second Escape goes back through browser history before restoring focus to the Board card.
      await page.keyboard.press("Escape");
      await expect.poll(() => taskPane.count()).toBe(0);
      expect(await activeElementAttr(page, "data-task-card")).toBe(answerTaskRef);

      // Reopen from the focused card with Enter, then open Answer… -> draft is intact.
      await page.keyboard.press("Enter");
      await taskPane.waitFor();
      await taskPane.getByRole("button", { name: "Answer…" }).click();
      await answerBox.waitFor();
      expect(await answerBox.inputValue()).toBe("Yes, peel strictly one layer at a time.");

      // Also verify two Esc presses when focus moved outside the sidebar into the Board page.
      await page.locator('header h1:has-text("Board")').click();
      await page.keyboard.press("Escape");
      expect(await answerBox.count()).toBe(0);
      expect(await taskPane.isVisible()).toBe(true);
      await page.locator('header h1:has-text("Board")').click();
      await page.keyboard.press("Escape");
      await expect.poll(() => taskPane.count()).toBe(0);
      expect(await activeElementAttr(page, "data-task-card")).toBe(answerTaskRef);

      // Reopen once more to confirm Ask draft also survived closing and reopening the Task sidebar.
      await page.keyboard.press("Enter");
      await taskPane.waitFor();
      await taskPane.locator('button[aria-controls]').filter({ hasText: `Ask @${workspace.agent.handle}` }).click();
      await askBox.waitFor();
      expect(await askBox.inputValue()).toBe("Why did you pick a two-tier Escape stack?");
    } finally {
      await context.close();
    }
  }, 35_000);

  it("keeps Thread open when Esc dismisses an image preview, wake trace sidebar, or @ mention list, and opens ? shortcuts outside inputs", async ({ web }) => {
    const { browser, server, signIn, workspace } = web;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });

      // Open Thread from the channel message's thread link.
      const threadTrigger = page.locator(`a[data-thread-trigger="${rootMessageSeq}"]`);
      await threadTrigger.waitFor();
      await threadTrigger.click();

      const threadPane = page.locator(`section[aria-label="Thread under message ${rootMessageSeq} of ${channel}"]`);
      await threadPane.waitFor();

      // 1. Thread → ImagePreview: 1st Esc closes preview and keeps Thread visible.
      const imageThumb = threadPane.locator('button[title^="Preview "]');
      await imageThumb.waitFor();
      await imageThumb.click();
      const previewDialog = page.locator('[role="dialog"][aria-modal="true"]:not([data-closed])');
      await previewDialog.waitFor();

      await page.keyboard.press("Escape");
      await previewDialog.waitFor({ state: "detached" });
      expect(await threadPane.isVisible()).toBe(true);

      // 2. Thread → MessageTracePane (Debug): even with focus outside the sidebar, 1st Esc closes trace and reveals Thread.
      const threadMoreButton = threadPane.locator('button[aria-label^="More actions for message"]').first();
      await threadMoreButton.click();
      await page.getByRole("menuitem", { name: "Debug" }).click();

      const tracePane = page.locator('section[aria-label*="Debug wake timeline"]');
      await tracePane.waitFor();
      expect(await threadPane.isHidden()).toBe(true);

      // Click outside the right sidebar in the main channel header, then press Esc once.
      await page.locator(`header h1:has-text("${channel.slice(1)}")`).click();
      await page.keyboard.press("Escape");
      await expect.poll(() => tracePane.count()).toBe(0);
      expect(await threadPane.isVisible()).toBe(true);

      // 3. Thread Composer → @ Mention list: 1st Esc dismisses @ mentions only; 2nd Esc closes Thread and returns focus to thread trigger.
      const replyBox = threadPane.locator('textarea[aria-label="Reply…"]');
      await replyBox.click();
      await replyBox.fill("@");
      const mentionListbox = threadPane.locator('ul[role="listbox"][aria-label="Mention"]');
      await threadPane.locator('ul[role="listbox"][aria-label="Mention"]:not([hidden])').waitFor();

      await page.keyboard.press("Escape");
      expect(await mentionListbox.isHidden()).toBe(true);
      expect(await threadPane.isVisible()).toBe(true);
      expect(await replyBox.inputValue()).toBe("@");

      await page.keyboard.press("Escape");
      await expect.poll(() => threadPane.count()).toBe(0);
      expect(await activeElementAttr(page, "data-thread-trigger")).toBe(String(rootMessageSeq));

      // 4. Typing `?` inside a textarea enters `?` without opening Shortcuts; pressing `?` outside opens Shortcuts.
      const channelComposer = page.locator(`textarea[aria-label="Message ${channel}"]`);
      await channelComposer.click();
      await page.keyboard.type("?");
      expect(await channelComposer.inputValue()).toBe("?");
      expect(await page.getByRole("dialog", { name: "Keyboard shortcuts" }).count()).toBe(0);

      // Blur the composer and press `?` on the page.
      await page.locator(`header h1:has-text("${channel.slice(1)}")`).click();
      await page.keyboard.press("?");
      const shortcutsDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      await shortcutsDialog.waitFor();
      const shortcutsText = await shortcutsDialog.textContent();
      expect(shortcutsText).toContain("Board");
      expect(shortcutsText).toContain("H");
      expect(shortcutsText).toContain("Tab");
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        `document.querySelector('[role="dialog"][aria-modal="true"]:not([data-closed])') === null`,
      );

      // Open Settings by keyboard and return to the same thread through browser history.
      await page.locator(`[data-thread-trigger="${rootMessageSeq}"]`).click();
      await threadPane.waitFor();

      const accountButton = page
        .locator('nav[aria-label="Conversations"]')
        .getByRole("button", { name: `@${workspace.owner.handle}` });
      await accountButton.focus();
      await page.keyboard.press("Enter");
      const accountMenu = page.getByRole("menu");
      await accountMenu.waitFor();
      await accountMenu.getByRole("menuitem", { name: "Settings" }).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Change avatar" }).focus();
      await page.keyboard.press("Enter");
      const avatarDialog = page.getByRole("dialog", { name: "Your avatar" });
      await avatarDialog.waitFor();
      await expect.poll(() => page.evaluate(`Boolean(document.activeElement?.closest('[role="dialog"]'))`)).toBe(true);
      await page.keyboard.press("Escape");
      await avatarDialog.waitFor({ state: "detached" });
      await expect.poll(() => activeElementText(page)).toContain("Change avatar");
      await page.goBack();
      await threadPane.waitFor();

      await accountButton.click();
      await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).click();
      await shortcutsDialog.waitFor();
      await expect
        .poll(() => page.evaluate('Boolean(document.activeElement?.closest(\'[role="dialog"][aria-modal="true"]\'))'))
        .toBe(true);
      await page.keyboard.press("?");
      await shortcutsDialog.waitFor({ state: "detached" });
      await expect.poll(() => activeElementText(page)).toContain(`@${workspace.owner.handle}`);
      expect(await threadPane.isVisible()).toBe(true);

      await page.keyboard.press("Escape");
      await expect.poll(() => threadPane.count()).toBe(0);

      // 5. Channel Details & DM Agent Details also close via Esc and restore focus to their Details buttons.
      await page.getByRole("button", { name: "Details", exact: true }).click();
      const channelDetails = page.locator(`section[aria-label="Details of ${channel}"]`);
      await channelDetails.waitFor();
      await page.locator(`header h1:has-text("${channel.slice(1)}")`).click();
      await page.keyboard.press("Escape");
      await expect.poll(() => channelDetails.count()).toBe(0);
      expect(await activeElementText(page)).toBe("Details");

      await page.goto(`${server.url}/${hashForTarget(dmTarget)}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Details", exact: true }).click();
      const agentDetails = page.locator(`section[aria-label="Details of ${dmTarget}"]`);
      await agentDetails.waitFor();
      await agentDetails.getByRole("tab", { name: "Usage" }).click();
      await agentDetails.locator('section[aria-label="Usage"]').waitFor();

      // Opening a wake trace overlay above Agent Details peels cleanly on 1st Esc and restores the selected Usage tab.
      const dmMoreButton = page.locator('button[aria-label^="More actions for message"]').first();
      if ((await dmMoreButton.count()) > 0) {
        await dmMoreButton.click();
        await page.getByRole("menuitem", { name: "Debug" }).click();
        const dmTracePane = page.locator('section[aria-label*="Debug wake timeline"]');
        await dmTracePane.waitFor();
        expect(await agentDetails.isHidden()).toBe(true);
        await page.keyboard.press("Escape");
        await expect.poll(() => dmTracePane.count()).toBe(0);
        expect(await agentDetails.isVisible()).toBe(true);
        expect(await agentDetails.getByRole("tab", { name: "Usage" }).getAttribute("aria-selected")).toBe("true");
      }

      await page.keyboard.press("Escape");
      await expect.poll(() => agentDetails.count()).toBe(0);
      expect(await activeElementText(page)).toBe("Details");

      // 6. Doc Public preview closes on Esc while preserving unsaved title/byline/body edits across reopen.
      await page.goto(`${server.url}/#/d/${docRef}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: `More actions for ${docRef}` }).click();
      await page.getByRole("menuitem", { name: "Public preview" }).click();
      // The closing menu can still restore focus to its trigger and intercept Escape in WebKit.
      await page.locator('[role="menu"]').waitFor({ state: "detached" });
      const publicTitle = page.locator('input[aria-label="Public title"]');
      const publicByline = page.locator('input[aria-label="Public byline"]');
      const publicBody = page.locator('textarea[aria-label="Public Markdown body"]');
      await publicBody.waitFor();
      await publicTitle.fill("Unsaved External Title");
      await publicByline.fill("Pier Web Team");
      await publicBody.fill("## Overview\nUnsaved public body before Escape.");
      await publicBody.focus();

      await page.keyboard.press("Escape");
      expect(await publicBody.count()).toBe(0);
      expect(await page.evaluate("document.activeElement?.getAttribute('aria-label')")).toBe(`More actions for ${docRef}`);

      // Reopen Public preview: unsaved edits are still there.
      await page.keyboard.press("Enter");
      await page.getByRole("menuitem", { name: "Public preview" }).click();
      await publicBody.waitFor();
      expect(await publicTitle.inputValue()).toBe("Unsaved External Title");
      expect(await publicByline.inputValue()).toBe("Pier Web Team");
      expect(await publicBody.inputValue()).toBe("## Overview\nUnsaved public body before Escape.");
    } finally {
      await context.close();
    }
  }, 40_000);

  it("handles TaskDecisionForm Enter, Shift+Enter, WebKit IME candidate selection, repeat-Enter guard, blank Answer, and touch Return", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const desktop = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
      serviceWorkers: "block",
    });
    const page = await desktop.newPage();
    try {
      await signIn(page);

      // 1. Blank Answer gating, WebKit IME candidate confirmation (both W3C/229 and Safari compositionend-first), Shift+Enter, and Enter submit.
      await page.goto(`${server.url}/#/board?task=${answerTaskRef}`, { waitUntil: "networkidle" });
      const taskPane = page.locator(`section[aria-label="Task ${answerTaskRef}"]`);
      await taskPane.waitFor();
      await taskPane.getByRole("button", { name: "Answer…" }).click();
      const answerBox = taskPane.locator('textarea[aria-label="Answer"]');
      await answerBox.waitFor();
      await answerBox.fill("");

      // Blank Answer: Enter does not submit and does not insert a newline.
      await answerBox.focus();
      await page.keyboard.press("Enter");
      expect(await answerBox.inputValue()).toBe("");
      expect(await answerBox.isVisible()).toBe(true);

      // Simulate Chinese IME candidate confirmation in WebKit:
      // (a) W3C order (`compositionstart` -> `keydown(Enter, isComposing: true, keyCode: 229)` -> `compositionend`)
      // (b) Safari bug 165004 order (`compositionstart` -> `keydown('n', 229)` -> `compositionend` -> trailing `keydown(Enter, keyCode: 13)`)
      // (c) Standalone `keyCode === 229` Enter
      await answerBox.fill("你好");
      await answerBox.evaluate(`(element) => {
        element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        element.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }),
        );
        element.dispatchEvent(new CompositionEvent("compositionend", { data: "你好", bubbles: true }));

        element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        element.dispatchEvent(
          new KeyboardEvent("keydown", { key: "n", code: "KeyN", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }),
        );
        element.dispatchEvent(new CompositionEvent("compositionend", { data: "世界", bubbles: true }));
        element.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, isComposing: false, bubbles: true, cancelable: true }),
        );

        element.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229, isComposing: false, bubbles: true, cancelable: true }),
        );
      }`);
      // None of the IME confirmation events submitted the answer!
      expect(await answerBox.isVisible()).toBe(true);

      // Shift+Enter inserts a newline without submitting.
      await answerBox.focus();
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("第二行");
      expect(await answerBox.inputValue()).toBe("你好\n第二行");
      expect(await answerBox.isVisible()).toBe(true);

      // Plain non-composing Enter now submits the answer.
      await page.keyboard.press("Enter");
      await answerBox.waitFor({ state: "detached" });
      const answeredTask = await api<{ task: { status: string } }>("GET", `/api/tasks/${answerTaskRef}`);
      expect(answeredTask.task.status).toBe("in_progress");

      // 2. Also verify IME composition takes precedence before `@` mention completion in Composer.
      const composer = taskPane.locator(`textarea[aria-label="Message ${answerTaskRef}"]`);
      await composer.click();
      await composer.fill("@");
      await taskPane.locator('ul[role="listbox"][aria-label="Mention"]:not([hidden])').waitFor();
      await composer.evaluate(`(element) => {
        element.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229, isComposing: false, bubbles: true, cancelable: true }),
        );
      }`);
      expect(await composer.inputValue()).toBe("@");

      // 3. Approval box: holding Enter (`event.repeat === true`) must NOT auto-approve an empty note; a fresh Enter press approves.
      await page.goto(`${server.url}/#/t/${approvalTaskRef}`, { waitUntil: "networkidle" });
      const approveButton = page.getByRole("button", { name: "Approve…" });
      await approveButton.waitFor();
      await approveButton.click();

      const approvalBox = page.locator('textarea[aria-label="Note with the approval"]');
      await approvalBox.waitFor();
      await approvalBox.evaluate(`(element) => {
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            repeat: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      }`);
      // Still waiting: repeated Enter did not submit and did not insert a newline.
      expect(await approvalBox.isVisible()).toBe(true);
      expect(await approvalBox.inputValue()).toBe("");
      const stillWaiting = await api<{ task: { status: string } }>("GET", `/api/tasks/${approvalTaskRef}`);
      expect(stillWaiting.task.status).toBe("waiting");

      // Fresh Enter press with empty note approves immediately.
      await approvalBox.focus();
      await page.keyboard.press("Enter");
      await approvalBox.waitFor({ state: "detached" });
      const approvedTask = await api<{ task: { status: string; decisions: readonly { decision: string }[] } }>(
        "GET",
        `/api/tasks/${approvalTaskRef}`,
      );
      expect(approvedTask.task.status).toBe("in_progress");
      expect(approvedTask.task.decisions[0]?.decision).toBe("approved");
    } finally {
      await desktop.close();
    }

    // 4. Touch (`pointer: coarse`) WebKit: Return inserts a newline; external hardware Cmd+Enter submits.
    const touch = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });
    const touchPage = await touch.newPage();
    try {
      await signIn(touchPage);
      await touchPage.goto(`${server.url}/#/t/${touchTaskRef}`, { waitUntil: "networkidle" });
      await touchPage.getByRole("button", { name: "Answer…" }).click();
      const touchAnswerBox = touchPage.locator('textarea[aria-label="Answer"]');
      await touchAnswerBox.waitFor();
      await touchAnswerBox.click();
      await touchPage.keyboard.type("First touch line");
      await touchPage.keyboard.press("Enter");
      await touchPage.keyboard.type("Second touch line");
      expect(await touchAnswerBox.inputValue()).toBe("First touch line\nSecond touch line");
      expect(await touchAnswerBox.isVisible()).toBe(true);

      // Hardware keyboard Meta+Enter submits on touch devices.
      await touchPage.keyboard.press("Meta+Enter");
      await touchAnswerBox.waitFor({ state: "detached" });
      const answeredTouch = await api<{ task: { status: string } }>("GET", `/api/tasks/${touchTaskRef}`);
      expect(answeredTouch.task.status).toBe("in_progress");
    } finally {
      await touch.close();
    }
  }, 45_000);

  it("opens the Board New Task dialog from the header button, submits on Enter while keeping assignee/Home, keeps failures open for retry, and returns focus on Esc (T-155)", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const createdForBoard = await api<{ task: { ref: string } }>("POST", "/api/tasks", {
      title: "Sidebar stays open behind New Task dialog",
      home: channel,
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board?task=${createdForBoard.task.ref}`, { waitUntil: "networkidle" });

      const taskPane = page.locator(`section[aria-label="Task ${createdForBoard.task.ref}"]`);
      await taskPane.waitFor();
      await taskPane.getByRole("button", { name: "Show side by side" }).click();
      expect(await page.locator('input[aria-label="Title of the new Task"]').count()).toBe(0);

      // 1. Clicking "New Task" opens the dialog and focuses the title input; Esc closes only the dialog and returns focus to "New Task".
      const newTaskButton = page.locator("main header").getByRole("button", { name: "New Task" });
      await newTaskButton.click();
      const dialog = page.getByRole("dialog", { name: "New Task" });
      await dialog.waitFor();
      const titleInput = dialog.locator('input[aria-label="Title of the new Task"]');
      await expect.poll(async () => activeElementAttr(page, "aria-label")).toBe("Title of the new Task");

      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      expect(await taskPane.isVisible()).toBe(true);
      await expect.poll(async () => activeElementText(page)).toBe("New Task");

      // 2. Reopen from the focused button with Enter, choose assignee + Home, verify failed submit stays open for retry, then submit with Enter.
      await page.keyboard.press("Enter");
      await dialog.waitFor();
      await dialog.getByRole("combobox", { name: "Who the new Task is for" }).click();
      await page.getByRole("option", { name: `For ${workspace.agent.handle}` }).click();
      await dialog.getByRole("combobox", { name: "Home channel of the new Task" }).click();
      await page.getByRole("option", { name: `In ${channel}` }).click();

      let failNextCreate = true;
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() === "POST" && failNextCreate) {
          failNextCreate = false;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "INTERNAL", message: "Simulated transient failure" } }),
          });
          return;
        }
        await route.continue();
      });

      await titleInput.fill("First dialog Task");
      await page.keyboard.press("Enter");
      const alert = dialog.getByRole("alert");
      await alert.waitFor();
      expect((await alert.textContent()) ?? "").toContain("Not added: Simulated transient failure");
      expect(await titleInput.inputValue()).toBe("First dialog Task");
      await expect.poll(async () => activeElementAttr(page, "aria-label")).toBe("Title of the new Task");

      // Immediate retry via raw keyboard Enter (without re-focusing the input) succeeds, closes the dialog, and returns focus to "New Task".
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await expect.poll(async () => activeElementText(page)).toBe("New Task");
      const firstCard = page.locator("li").filter({ hasText: "First dialog Task" });
      await firstCard.waitFor();
      expect((await firstCard.textContent()) ?? "").toContain(workspace.agent.handle);
      // The desk's line says who has it; its Home is on the Task (T-1013).
      const firstRef = (await firstCard.locator("[data-task-card]").getAttribute("data-task-card")) ?? "";
      expect((await api<TaskResponse>("GET", `/api/tasks/${firstRef}`)).task.home?.target).toBe(channel);

      // 3. Reopening in the same Board session clears only the title while preserving the chosen assignee and Home channel.
      await page.keyboard.press("Enter");
      await dialog.waitFor();
      expect(await titleInput.inputValue()).toBe("");
      expect((await dialog.getByRole("combobox", { name: "Who the new Task is for" }).textContent()) ?? "").toContain(
        `For ${workspace.agent.handle}`,
      );
      expect((await dialog.getByRole("combobox", { name: "Home channel of the new Task" }).textContent()) ?? "").toContain(
        `In ${channel}`,
      );
      await titleInput.fill("Second dialog Task in same channel");
      await titleInput.press("Enter");
      await dialog.waitFor({ state: "detached" });
      const secondCard = page.locator("li").filter({ hasText: "Second dialog Task in same channel" });
      await secondCard.waitFor();
      expect((await secondCard.textContent()) ?? "").toContain(workspace.agent.handle);
      const secondRef = (await secondCard.locator("[data-task-card]").getAttribute("data-task-card")) ?? "";
      expect((await api<TaskResponse>("GET", `/api/tasks/${secondRef}`)).task.home?.target).toBe(channel);
    } finally {
      await context.close();
    }
  }, 35_000);
});
