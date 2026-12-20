/**
 * Mobile viewport check (375x812 iPhone in WebKit): verifies that none of the
 * web page's screens overflow horizontally and that editable controls compute
 * at 16px or above so iOS WebKit does not auto-zoom the page on focus
 * (keeping `visualViewport.scale === 1` while preserving desktop 14px / 12px sizing).
 * Put new mobile viewport tests in a file for their UI area and split an area file when it approaches one minute in CI.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

import { startDaemon, type Daemon } from "../packages/daemon/src/daemon.ts";
import { heldTurns, scriptedDriver } from "../packages/daemon/src/runtime/testing.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import {
  createActor,
  setAgentRuntime,
  startRun,
  type TestActor,
} from "../packages/server/src/db/testing.ts";
import type { RuntimeRelease } from "../packages/server/src/release.ts";
import type { TaskMergedPrDto } from "../packages/shared/src/protocol/index.ts";
import { hashForDoc, hashForTarget } from "../packages/web/src/routeHash.ts";

import { seedAgentMemory } from "./web/agentMemory.ts";
import { buildSolidPng } from "./web/png.ts";
import { describeWeb, webTests } from "./web/harness.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const TEST_COMMIT = "5436f5f3092672df83cc2b330fe26bfceabb33c6";
const TEST_PREVIOUS_COMMIT = "0ff8dcf374c8f9edb20278b0a8baa5959d5804fc";
const TEST_RELEASE: RuntimeRelease = {
  build: {
    version: `0.0.0-${TEST_COMMIT}`,
    commit: TEST_COMMIT,
    built_at: "2026-12-07T11:56:24.000Z",
  },
  repo: "rubycatco/pier",
  previous_commit: TEST_PREVIOUS_COMMIT,
  added_pr_count: 2,
  checkpoints: { [TEST_PREVIOUS_COMMIT]: 1 },
  pull_requests: [
    {
      number: 70,
      commit: TEST_PREVIOUS_COMMIT,
      notes: [{ text: "Discover an instance's API version anonymously and use the v1 HTTP contract.", audience: "agent" }],
    },
    {
      number: 72,
      commit: TEST_COMMIT,
      notes: [
        {
          text: "Display server version and changelog with long token https://pier.example.com/release/manifest_5436f5f3092672df83cc2b330fe26bfceabb33c6",
        },
        { text: "Read deployed release notes from GET /api/changelog.", audience: "agent" },
      ],
    },
  ],
};

const docFillerParagraphs = (tag: string): string =>
  Array.from({ length: 6 }, (_, idx) => `${tag} 段落 ${idx + 1}：用于真实滚屏高度验收的长文档正文内容。`).join("\n\n");

interface ViewportCheckResult {
  readonly clientWidth: number;
  readonly docScrollWidth: number;
  readonly bodyScrollWidth: number;
  readonly visualScale: number;
  readonly overflowingContainers: readonly string[];
  readonly undersizedControls: readonly string[];
  readonly zoomedControls: readonly string[];
}

/** Runs inside the browser page: inspects document & scroll-container widths and focuses editable controls. */
const INSPECT_VIEWPORT_SCRIPT = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;

  const isInsideIntentionalHorizontalScroller = (element) => {
    let current = element;
    while (current !== null && current !== docEl) {
      if (
        current.tagName === "PRE" ||
        current.tagName === "TABLE" ||
        current.classList.contains("doc-editor") ||
        current.classList.contains("cm-scroller") ||
        current.classList.contains("snap-x")
      ) {
        return true;
      }
      current = current.parentElement;
    }
    return false;
  };

  const overflowingContainers = [];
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
      overflowingContainers.push(
        element.tagName.toLowerCase() + "." + element.className + " (" + element.scrollWidth + " > " + element.clientWidth + ")"
      );
    }
  }

  const openMenu = document.querySelector('[role="menu"]');
  const editable = [
    ...document.querySelectorAll(
      'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable="true"]'
    ),
  ];
  const undersizedControls = [];
  const zoomedControls = [];
  for (const control of editable) {
    const rect = control.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const fontSize = Number.parseFloat(getComputedStyle(control).fontSize);
    const name =
      control.getAttribute("aria-label") ??
      control.getAttribute("placeholder") ??
      (control.id || control.tagName.toLowerCase());
    if (fontSize < 16) undersizedControls.push(name + " (" + fontSize + "px)");
    // Do not steal focus to a background field while a menu overlay is open; focusing outside dismisses Base UI menus.
    if (openMenu !== null && !openMenu.contains(control)) continue;
    control.focus();
    const scale = window.visualViewport?.scale ?? 1;
    if (scale !== 1) zoomedControls.push(name + " (scale=" + scale + ")");
  }

  return {
    clientWidth,
    docScrollWidth: docEl.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    visualScale: window.visualViewport?.scale ?? 1,
    overflowingContainers,
    undersizedControls,
    zoomedControls,
  };
})()`;

const it = webTests({ release: TEST_RELEASE });

describeWeb("mobile viewport in WebKit (375x812 iPhone)", () => {
  let longDisplayAgent: TestActor;
  let daemon: Daemon;
  const heldBusyTurns = heldTurns();

  let channel = "";
  let threadTarget = "";
  let dmTarget = "";
  let waitingTaskRef = "";
  let busyTaskRef = "";
  let busyAgentHandle = "";
  let docRef = "";
  let liveRunId = "";

  it.beforeAll(async ({ web }) => {
    const { api, database, memoryRoot, server, tempRoot, workspace } = web;
    await setAgentRuntime(database.db, workspace.agentId, "claude", "claude-opus-4-6-20261101-thinking-preview");

    longDisplayAgent = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "agent", {
        displayName: "Maximus_Frontend_Builder_Agent_With_Very_Long_Display_Name",
        defaultRunnerId: workspace.runnerId,
        runtime: "claude",
        model: "claude-opus-4-6-20261101-thinking-preview",
        description:
          "Verifies mobile WebKit layouts. Reference: https://pier.example.com/api/debug/traces?conversation_id=f47ac10b-58cc-4372-a567-0e02b2c3d479",
      });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: actor.id,
      });
      return actor;
    });

    await seedAgentMemory(tempRoot, memoryRoot, workspace);

    daemon = await startDaemon({
      serverUrl: server.url,
      runnerToken: workspace.runnerToken,
      pierHome: join(tempRoot, "pier"),
      cliEntry: join(repositoryRoot, "packages/cli/src/main.ts"),
      version: "test",
      loadDriver: async (runtime) =>
        runtime === "antigravity" ? heldBusyTurns.driver : scriptedDriver(async () => undefined),
      runHeartbeatMs: 60_000,
      killGraceMs: 300,
    });

    await database.db.transaction(async (tx) => {
      const live = await startRun(tx, workspace, {
        status: "running",
        runtime: "claude",
        model: "claude-opus-4-6-20261101-thinking-preview",
        priceVersion: "2026-12",
        inputTokens: 42_000,
        inputNewTokens: 4_000,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 8_000,
        outputTokens: 1_900,
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
      liveRunId = live.id;

      await tx.insert(schema.credentialLimits).values({
        credentialKey: `${workspace.runnerId}/codex`,
        runnerId: workspace.runnerId,
        runtime: "codex",
        failure: "quota",
        limitType: "five_hour_rolling_window_extended_quota",
        reason: "Reached usage limit on codex_account_with_a_very_long_unbroken_identifier_9876543210.",
        resetReported: true,
        limitedUntil: new Date(Date.now() + 3600_000),
        strikes: 1,
        since: new Date(Date.now() - 600_000),
      });

      await tx.insert(schema.wakes).values({
        agentId: workspace.agentId,
        conversationId: workspace.channelId,
        dueAt: new Date(Date.now() + 1800_000),
        reason: "Check https://github.com/rubycatco/pier/actions/runs/12345678901234567890/job/98765432109876543210",
        wakeDepth: 1,
        setSeq: 1,
      });
    });

    channel = `#${workspace.channelName}`;
    dmTarget = `@${workspace.agent.handle}`;

    const pngBytes = buildSolidPng(800, 200);
    const attachQuery = new URLSearchParams({ to: channel, name: "wide_800x200_attachment_image_check.png" });
    const attachResponse = await fetch(`${server.url}/api/attachments?${attachQuery.toString()}`, {
      method: "POST",
      headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "image/png" },
      body: new Uint8Array(pngBytes),
    });
    if (!attachResponse.ok) throw new Error(`Attachment upload failed: ${attachResponse.status}`);
    const attached = (await attachResponse.json()) as { attachment: { markdown: string } };

    const firstMessage = await api<{ message: { id: string; conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      {
        content: [
          `Testing mobile viewport with @${workspace.agent.handle}`,
          "",
          "Long URL: https://pier.example.com/api/conversations/very_long_unbroken_path_segment_without_spaces_0123456789abcdef0123456789abcdef/messages",
          "",
          "Long inline code: `super_long_identifier_without_any_spaces_that_exceeds_375px_viewport_width_easily_0123456789`",
          "",
          "```ts",
          "export const LONG_LINE = 'https://example.com/fenced/code/block/scrolls/inside/its/own/pre/container/without/widening/the/page';",
          "```",
          "",
          "| Column One | Column Two | Column Three | Column Four | Column Five |",
          "| --- | --- | --- | --- | --- |",
          "| `Composer.tsx` | `text-base sm:text-sm` | `375x812` | `visualViewport.scale === 1` | `scrollWidth <= clientWidth` |",
          "",
          "```mermaid",
          "flowchart LR",
          '  A["iPhone 375x812"] --> B["Focus >= 16px"] --> C["No Auto-Zoom"]',
          "```",
          "",
          attached.attachment.markdown,
        ].join("\n"),
      },
    );

    await api("GET", `/api/conversations/${encodeURIComponent(channel)}/messages?limit=50`, undefined, longDisplayAgent.token);
    await api(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: "Reply from an agent with an unbroken 58-character display name." },
      longDisplayAgent.token,
    );

    threadTarget = `${channel}:${firstMessage.message.conv_seq}`;
    await api("POST", `/api/conversations/${encodeURIComponent(threadTarget)}/messages`, {
      content:
        "Thread reply with long URL https://github.com/rubycatco/pier/pull/999/commits/0123456789abcdef0123456789abcdef and `long_thread_inline_token_0123456789`",
    });

    // Start a real non-Task Run for `@busyAgent` in `threadTarget` (`A`), then mention it in unassigned backlog Task (`B`) for T-78.
    const busyAgent = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "agent", {
        defaultRunnerId: workspace.runnerId,
        runtime: "antigravity",
      });
      await tx.insert(schema.conversationMembers).values({
        conversationId: workspace.channelId,
        actorId: actor.id,
      });
      return actor;
    });
    busyAgentHandle = busyAgent.handle;

    await api("POST", `/api/conversations/${encodeURIComponent(threadTarget)}/messages`, {
      content: `@${busyAgentHandle} please investigate this thread`,
    });
    await heldBusyTurns.untilTurn(1);

    const unassignedTask = await api<{ task: { ref: string } }>("POST", "/api/tasks", {
      title: "Unassigned backlog Task waiting on a busy non-Task Run",
      home: channel,
      backlog: true,
    });
    busyTaskRef = unassignedTask.task.ref;
    await api("POST", `/api/conversations/${encodeURIComponent(busyTaskRef)}/messages`, {
      content: `@${busyAgentHandle} can you check this after finishing the thread?`,
    });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const current = await api<{ queued?: readonly { agent_handle: string; reason: string }[] }>("GET", "/api/runs");
      if (current.queued?.some((wake) => wake.agent_handle === busyAgentHandle && wake.reason === "busy")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const createdTask = await api<{ task: { id: string; ref: string } }>("POST", "/api/tasks", {
      title: "手机端：聚焦输入框时自动放大、页面横向溢出 (https://pier.example.com/#/t/T-52_long_unbroken_suffix)",
      assignee: workspace.agent.handle,
      home: channel,
      from_message: { target: channel, seq: firstMessage.message.conv_seq },
    });
    waitingTaskRef = createdTask.task.ref;

    await database.db.insert(schema.taskWorkspaces).values({
      taskId: createdTask.task.id,
      runnerId: workspace.runnerId,
      repoPath: "/Users/marlow/space/pier",
      path: "/Users/marlow/.pier/worktrees/T-52/pier_with_extra_long_worktree_directory_name",
      branch: "pier/T-52-mobile-viewport-zoom-and-horizontal-overflow-fix",
      madeBy: workspace.agentId,
    });

    await api("PATCH", `/api/tasks/${waitingTaskRef}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${waitingTaskRef}`, {
      status: "waiting",
      waiting_on: "approval",
      waiting_for: workspace.owner.handle,
      waiting_note:
        "Ready for review at https://github.com/rubycatco/pier/pull/99/files#diff-0123456789abcdef0123456789abcdef0123456789abcdef",
    });

    const createdDoc = await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Mobile Viewport & WebKit Auto-Zoom Specification",
      home: channel,
      content: [
        "# Mobile Viewport Specification",
        "",
        "Long URL: https://pier.example.com/docs/mobile_viewport_and_webkit_input_zoom_prevention_0123456789abcdef",
        "",
        "| Control | Desktop | Mobile (`375x812`) | Behavior |",
        "| --- | --- | --- | --- |",
        "| `Composer` | `14px` | `16px` | `visualViewport.scale === 1` |",
        "",
        "```bash",
        "DATABASE_URL='postgres://pier:pier@127.0.0.1:54329/pier' pnpm --filter @pier/cli build && pnpm check",
        "```",
      ].join("\n"),
    });
    docRef = createdDoc.doc.ref;
    await api("POST", `/api/docs/${docRef}/comments`, {
      body: "Check CriOS WebKit on iPhone: https://webkit.org/blog/10247/very_long_unbroken_comment_url_segment_1234567890",
      quote: "Mobile Viewport Specification",
    });

    await api("POST", `/api/conversations/${encodeURIComponent(dmTarget)}/messages`, {
      content: "Checking Agent Details on 375x812.",
    });
  }, 60_000);

  it.afterAll(async () => {
    heldBusyTurns.finishTurn();
    await daemon?.close();
  });

  it("keeps major screens within 375px width and editable fields >= 16px without zooming on focus", async ({ web }) => {
    const { browser, server, workspace } = web;
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();

    const readVisualScale = (): Promise<number> => page.evaluate("window.visualViewport?.scale ?? 1") as Promise<number>;

    const assertNoHorizontalOverflowAndValidInputs = async (screenName: string) => {
      const check = (await page.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;

      expect(check.clientWidth, screenName).toBe(375);
      expect(check.docScrollWidth, `${screenName}: documentElement.scrollWidth`).toBeLessThanOrEqual(check.clientWidth);
      expect(check.bodyScrollWidth, `${screenName}: body.scrollWidth`).toBeLessThanOrEqual(check.clientWidth);
      expect(check.overflowingContainers, `${screenName}: overflowing scroll containers`).toEqual([]);
      expect(check.undersizedControls, `${screenName}: editable controls < 16px`).toEqual([]);
      expect(check.zoomedControls, `${screenName}: visualViewport.scale after focusing controls`).toEqual([]);
      expect(check.visualScale, `${screenName}: visualViewport.scale`).toBe(1);
    };

    try {
      // 1. Login (password & API token modes)
      await page.goto(server.url, { waitUntil: "networkidle" });
      await page.waitForSelector("input#handle");
      await assertNoHorizontalOverflowAndValidInputs("Login (password)");

      await page.getByRole("button", { name: /API token/i }).click();
      await page.waitForSelector("input#token");
      await assertNoHorizontalOverflowAndValidInputs("Login (API token)");

      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      // 2. Smart mobile default landing (`/` -> the Board's For me when a decision waits, T-1186) + 40px single-handed bottom bar
      await page.waitForURL("**/#/board");
      await expect.poll(() => page.getByRole("group", { name: "Board view" }).getByRole("button", { name: /^For me/ }).getAttribute("aria-pressed")).toBe("true");
      const mobileNav = page.locator('nav[aria-label="Workspace"]');
      await mobileNav.waitFor();
      expect((await mobileNav.locator("> div").boundingBox())?.height).toBe(40);
      expect(await mobileNav.locator('a[data-mobile-nav="board"]').getAttribute("aria-current")).toBe("page");
      // Threads took Activity's place in the bar (T-1207).
      expect(await mobileNav.locator('a[data-mobile-nav="threads"]').getAttribute("href")).toBe("#/threads");
      expect(await mobileNav.locator('a[href="#/activity"]').count()).toBe(0);
      expect(await mobileNav.locator('a[data-mobile-nav="board"]').getAttribute("aria-label")).toContain("attention");
      expect(await mobileNav.locator('a[data-mobile-nav="docs"]').getAttribute("aria-label")).toBe("Docs");
      expect(await mobileNav.getByRole("button", { name: /^More\b/ }).getAttribute("aria-label")).toContain("at work");
      await assertNoHorizontalOverflowAndValidInputs("Smart landing on For me + bottom bar");

      // Explicitly opening the mobile conversation list (`#/`) via bottom-bar Channels stays on the list and drops redundant top/bottom entries.
      await mobileNav.locator('a[data-mobile-nav="channels"]').click();
      await page.waitForURL("**/#/");
      const sidebarNav = page.locator('nav[aria-label="Conversations"]');
      await sidebarNav.waitFor();
      expect(await mobileNav.locator('a[data-mobile-nav="channels"]').getAttribute("aria-current")).toBe("page");
      expect(await sidebarNav.locator('a[href="#/activity"]').isVisible()).toBe(false);
      expect(await sidebarNav.locator('a[href="#/board"]').isVisible()).toBe(false);
      expect(await sidebarNav.locator('a[href="#/docs"]').isVisible()).toBe(false);
      expect(await sidebarNav.getByRole("button", { name: `@${workspace.owner.handle}` }).isVisible()).toBe(false);
      await assertNoHorizontalOverflowAndValidInputs("Mobile conversations list (#/)");

      // Reloading `#/` explicitly preserves the conversation list without bouncing away.
      await page.reload({ waitUntil: "networkidle" });
      await sidebarNav.waitFor();
      expect(new URL(page.url()).hash).toBe("#/");

      const moreButton = mobileNav.getByRole("button", { name: /^More\b/ });
      await moreButton.click();
      await page.getByRole("menu").waitFor();
      expect((await page.getByRole("menu").textContent()) ?? "").toContain(`@${workspace.owner.handle}`);
      await page.getByRole("menuitem", { name: /^Runs\b/ }).waitFor();
      expect(await page.getByRole("menuitem", { name: "Debug", exact: true }).count()).toBe(0);
      await page.getByRole("menuitem", { name: "Manage", exact: true }).waitFor();
      await assertNoHorizontalOverflowAndValidInputs("Mobile More menu");

      // Short landscape touch viewport: wait (via CSP-safe expect.poll) for Floating UI to reposition the open menu into 667x240, then verify scroll & overflow.
      const readOpenMenuMetrics = () =>
        page.evaluate(`(() => {
          const menu = document.querySelector('[role="menu"]:not([data-starting-style])');
          if (!(menu instanceof HTMLElement)) return null;
          const rect = menu.getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
            clientHeight: menu.clientHeight,
            scrollHeight: menu.scrollHeight,
            overflowY: getComputedStyle(menu).overflowY,
            docScrollWidth: document.documentElement.scrollWidth,
          };
        })()`) as Promise<{
          top: number;
          bottom: number;
          left: number;
          right: number;
          clientHeight: number;
          scrollHeight: number;
          overflowY: string;
          docScrollWidth: number;
        } | null>;

      await page.setViewportSize({ width: 667, height: 240 });
      await expect
        .poll(async () => {
          const metrics = await readOpenMenuMetrics();
          return metrics !== null && metrics.top >= 0 && metrics.bottom <= 240 && metrics.right <= 667;
        }, { timeout: 5_000 })
        .toBe(true);
      const landscapeMenuMetrics = await readOpenMenuMetrics();
      expect(landscapeMenuMetrics).not.toBeNull();
      expect(landscapeMenuMetrics!.top).toBeGreaterThanOrEqual(0);
      expect(landscapeMenuMetrics!.bottom).toBeLessThanOrEqual(240);
      expect(landscapeMenuMetrics!.left).toBeGreaterThanOrEqual(0);
      expect(landscapeMenuMetrics!.right).toBeLessThanOrEqual(667);
      expect(landscapeMenuMetrics!.docScrollWidth).toBeLessThanOrEqual(667);
      expect(landscapeMenuMetrics!.overflowY).toBe("auto");
      expect(landscapeMenuMetrics!.scrollHeight).toBeGreaterThan(landscapeMenuMetrics!.clientHeight);
      await page.setViewportSize({ width: 375, height: 812 });
      await expect
        .poll(async () => {
          const metrics = await readOpenMenuMetrics();
          return metrics !== null && metrics.bottom > 240 && metrics.bottom <= 812 && metrics.right <= 375;
        }, { timeout: 5_000 })
        .toBe(true);

      await page.getByRole("menuitem", { name: "Settings" }).click();
      await page.getByRole("heading", { name: "Settings" }).waitFor();
      await assertNoHorizontalOverflowAndValidInputs("Settings");

      await moreButton.click();
      const versionItem = page.getByRole("menuitem", { name: /Changelog/ });
      await versionItem.waitFor();
      const sidebarVersionText = (await versionItem.textContent()) ?? "";
      expect(sidebarVersionText).toContain("Pier 0.0.0-5436f5f");
      expect(sidebarVersionText).toContain("5436f5f · Built ");
      expect(sidebarVersionText).toContain("Changelog");

      await versionItem.click();
      const releaseDialog = page.getByRole("dialog", { name: "Pier 0.0.0-5436f5f" });
      await releaseDialog.waitFor();
      await expect.poll(async () => (await releaseDialog.textContent()) ?? "").toContain("#72");
      const dialogText = (await releaseDialog.textContent()) ?? "";
      expect(dialogText).toContain(TEST_COMMIT);
      expect(dialogText).toContain("Built ");
      expect(dialogText).toContain("#72");
      expect(dialogText).toContain("Read deployed release notes from GET /api/changelog.");
      await assertNoHorizontalOverflowAndValidInputs("Changelog dialog");
      await releaseDialog.getByRole("button", { name: "Close" }).click();

      // Navigating to Runs from the mobile More menu opens Runs and BackLink returns to `#/`.
      await moreButton.click();
      await page.getByRole("menuitem", { name: /^Runs\b/ }).click();
      await page.waitForSelector('h1:has-text("Runs")');
      await page.getByRole("link", { name: "Back to all conversations" }).click();
      await sidebarNav.waitFor();

      // 3. Channel + Composer focus + message menu
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const composer = page.locator("textarea").first();
      await composer.waitFor();
      await composer.click();
      expect(await readVisualScale()).toBe(1);
      await assertNoHorizontalOverflowAndValidInputs("Channel");

      await page.locator('button[aria-label^="More actions for message"]').first().click();
      await page.getByRole("menu").waitFor();
      expect(await page.getByRole("menuitem", { name: "Debug" }).count()).toBe(0);
      await assertNoHorizontalOverflowAndValidInputs("Message menu");
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "hidden" });

      // 4. Thread full-screen mobile overlay
      await page.goto(`${server.url}/${hashForTarget(threadTarget)}`, { waitUntil: "networkidle" });
      const threadReply = page.locator('textarea[aria-label="Reply…"]');
      await threadReply.waitFor();
      await threadReply.click();
      expect(await readVisualScale()).toBe(1);
      await assertNoHorizontalOverflowAndValidInputs("Thread overlay");

      // 5. Task standalone page + approval form
      await page.goto(`${server.url}/${hashForTarget(waitingTaskRef)}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`section[aria-label="Task ${waitingTaskRef}"]`);
      await page.getByRole("button", { name: "Approve…" }).first().click();
      await assertNoHorizontalOverflowAndValidInputs("Task standalone");

      // 6. Board + New Task dialog + Board Task overlay
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.waitForSelector('section[aria-labelledby^="board-column-"]');
      expect(await page.locator('input[aria-label="Title of the new Task"]').count()).toBe(0);
      const boardHeaderBox = await page.locator("main header").first().boundingBox();
      const firstBoardColumnBox = await page.locator('section[aria-labelledby^="board-column-"]').first().boundingBox();
      // The work comes right under the header, and the owner's figures for today (T-1192) after it (T-1336).
      const metricsBox = await page.locator("[data-board-metrics]").boundingBox();
      expect(boardHeaderBox).not.toBeNull();
      expect(firstBoardColumnBox).not.toBeNull();
      expect((firstBoardColumnBox?.y ?? 999) - ((boardHeaderBox?.y ?? 0) + (boardHeaderBox?.height ?? 0))).toBeLessThanOrEqual(20);
      expect(metricsBox?.y ?? 0).toBeGreaterThan((firstBoardColumnBox?.y ?? 999) + (firstBoardColumnBox?.height ?? 0));
      await page.getByRole("button", { name: "Filters", exact: true }).click();
      const boardAssigneeFilter = page.locator('[aria-label="Filter Tasks by assignee"]');
      const boardAssigneeBox = await boardAssigneeFilter.boundingBox();
      const boardWaitingBox = await page.getByRole("button", { name: /^For me/ }).boundingBox();
      const boardNewTaskButton = page.getByRole("button", { name: "New Task" });
      const boardNewTaskBox = await boardNewTaskButton.boundingBox();
      expect(boardAssigneeBox?.height).toBeGreaterThanOrEqual(24);
      expect(boardAssigneeBox?.height).toBeLessThanOrEqual(30);
      expect(boardWaitingBox?.height).toBeGreaterThanOrEqual(24);
      expect(boardWaitingBox?.height).toBeLessThanOrEqual(30);
      expect(boardNewTaskBox?.height).toBeGreaterThanOrEqual(24);
      expect(boardNewTaskBox?.height).toBeLessThanOrEqual(30);
      expect(Math.abs((boardAssigneeBox?.height ?? 0) - (boardWaitingBox?.height ?? 99))).toBeLessThanOrEqual(1);
      expect(Math.abs((boardNewTaskBox?.height ?? 0) - (boardWaitingBox?.height ?? 99))).toBeLessThanOrEqual(1);
      // The filter row follows the last toolbar action: More when it has something to hold (T-1274), else New Task.
      await page.locator("main header").getByRole("button", { name: /^(New Task|More Board actions)$/ }).last().focus();
      await page.keyboard.press("Tab");
      const boardAssigneeFocusOutline = (await page.evaluate(`(() => {
        const el = document.querySelector('[aria-label="Filter Tasks by assignee"]');
        if (el === null) return null;
        const cs = window.getComputedStyle(el);
        return { active: document.activeElement === el, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth };
      })()`)) as { active: boolean; outlineStyle: string; outlineWidth: string } | null;
      expect(boardAssigneeFocusOutline).toEqual({ active: true, outlineStyle: "solid", outlineWidth: "2px" });
      await assertNoHorizontalOverflowAndValidInputs("Board");

      await boardNewTaskButton.click();
      await page.waitForSelector('input[aria-label="Title of the new Task"]');
      await assertNoHorizontalOverflowAndValidInputs("Board New Task dialog");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "New Task" }).waitFor({ state: "detached" });
      await expect.poll(async () => page.evaluate(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("New Task");

      await page.goto(`${server.url}/#/board?task=${waitingTaskRef}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`section[aria-label="Task ${waitingTaskRef}"]`);
      await assertNoHorizontalOverflowAndValidInputs("Board Task overlay");

      // 7. Docs list (with search/filter toolbar and expanded inline New Doc form)
      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      await page.waitForSelector('input[aria-label="Search Docs"]');
      await page.getByRole("button", { name: "New Doc" }).click();
      await page.waitForSelector('input[aria-label="Title of a new Doc"]');
      await assertNoHorizontalOverflowAndValidInputs("Docs list");

      // 8. Doc reading, comment textarea, reply input, and CodeMirror editor
      await page.goto(`${server.url}/${hashForDoc(docRef)}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /^Comments/ }).click();
      const docComment = page.locator('textarea[aria-label="New comment"]');
      await docComment.waitFor();
      await docComment.click();
      expect(await readVisualScale()).toBe(1);
      await page.getByRole("button", { name: "Reply" }).first().click();
      await assertNoHorizontalOverflowAndValidInputs("Doc reading & comments");

      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.waitForSelector('.cm-content[contenteditable="true"]');
      await assertNoHorizontalOverflowAndValidInputs("Doc editor");

      // 9. Runs (with Transcript & Ask panel)
      await page.goto(`${server.url}/#/runs`, { waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Runs")');
      await page.getByRole("button", { name: "Transcript" }).first().click();
      await page.getByRole("button", { name: "Ask" }).first().click();
      await assertNoHorizontalOverflowAndValidInputs("Runs");

      // 10. The retired Debug link lands on the conversation list.
      await page.goto(`${server.url}/#/debug?run_id=${liveRunId}`, { waitUntil: "networkidle" });
      await sidebarNav.waitFor();

      // 11. Manage (with forms, folded details, and channels expanded)
      await page.goto(`${server.url}/#/manage`, { waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Manage")');
      await page.getByRole("button", { name: "Add a computer" }).click();
      await page.locator('section#manage-computers button[aria-label^="Details of "]').first().click();
      await page.locator("[data-side-pane]").waitFor();
      await assertNoHorizontalOverflowAndValidInputs("Computer details");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: `Edit @${workspace.agent.handle}` }).click();
      await page.getByRole("button", { name: "Add an agent" }).click();
      await page.getByRole("button", { name: "New channel" }).click();
      await page.locator('section#manage-channels button[aria-controls="manage-channels-body"]').click();
      await page.locator("section#manage-channels ul button[aria-expanded]").first().click();
      await assertNoHorizontalOverflowAndValidInputs("Manage");

      // 12. Agent details (SidePane shell + Overview, Runs, Usage, and Memory tabs on 375x812)
      await page.goto(`${server.url}/${hashForTarget(dmTarget)}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Details", exact: true }).click();
      const agentDetailsPane = page.locator(`section[aria-label="Details of @${workspace.agent.handle}"]`);
      // The loading shell also has a Back link. Measure the one that stays when the tabs arrive.
      const overviewTab = agentDetailsPane.getByRole("tab", { name: "Overview" });
      await overviewTab.waitFor();
      expect(page.url()).toContain(`#/dm/${workspace.agent.handle}?details=1`);
      const backBtnBox = await agentDetailsPane.getByRole("link", { name: `Back to @${workspace.agent.handle}` }).boundingBox();
      expect(backBtnBox?.width ?? 0).toBeGreaterThanOrEqual(24);
      expect(backBtnBox?.width ?? 0).toBeLessThanOrEqual(32);
      expect(backBtnBox?.height ?? 0).toBeGreaterThanOrEqual(24);
      expect(backBtnBox?.height ?? 0).toBeLessThanOrEqual(32);
      const overviewTabBox = await overviewTab.boundingBox();
      expect(overviewTabBox?.height ?? 0).toBeGreaterThanOrEqual(28);
      expect(overviewTabBox?.height ?? 0).toBeLessThanOrEqual(36);
      await assertNoHorizontalOverflowAndValidInputs("Agent details Overview");

      await agentDetailsPane.getByRole("tab", { name: "Runs" }).click();
      await agentDetailsPane.locator('section[aria-label="Runs"]').waitFor();
      await agentDetailsPane.getByRole("button", { name: "Transcript" }).first().click();
      await assertNoHorizontalOverflowAndValidInputs("Agent details Runs");

      await agentDetailsPane.getByRole("tab", { name: "Usage" }).click();
      const usageSection = agentDetailsPane.locator('section[aria-label="Usage"]');
      await usageSection.waitFor();
      await expect.poll(async () => (await usageSection.textContent()) ?? "").toContain("Token composition");
      await assertNoHorizontalOverflowAndValidInputs("Agent details Usage");
      // Selecting a spend group jumps directly to filtered Runs.
      await usageSection.locator("ul li button").first().click();
      await agentDetailsPane.getByRole("button", { name: "All Runs" }).waitFor();
      await assertNoHorizontalOverflowAndValidInputs("Agent details filtered Runs");

      await agentDetailsPane.getByRole("tab", { name: "Memory" }).click();
      const memorySection = agentDetailsPane.locator('section[aria-label="Memory"]');
      await memorySection.waitFor();
      await expect.poll(async () => (await memorySection.textContent()) ?? "").toContain("MEMORY.md");
      await assertNoHorizontalOverflowAndValidInputs("Agent details Memory index");
      await memorySection.getByRole("button", { name: /^Files/ }).click();
      await expect
        .poll(async () => (await memorySection.textContent()) ?? "")
        .toContain("notes/tasks/T-52-long-path-verification-notes.md");
      await assertNoHorizontalOverflowAndValidInputs("Agent details Memory files");
      await memorySection.getByRole("button", { name: "History" }).click();
      await memorySection.getByRole("button", { name: /Record mobile layout notes/ }).click();
      await expect.poll(async () => (await memorySection.textContent()) ?? "").toContain("diff --git");
      await assertNoHorizontalOverflowAndValidInputs("Agent details Memory history");

      // Back link on narrow screens closes Agent Details and returns to the DM stream.
      await agentDetailsPane.getByRole("link", { name: `Back to @${workspace.agent.handle}` }).click();
      await agentDetailsPane.waitFor({ state: "detached" });

      // Long unbroken agent display name and URL description stay within 375px width.
      await page.goto(`${server.url}/${hashForTarget(`@${longDisplayAgent.handle}`)}?details=1`, { waitUntil: "networkidle" });
      await page.waitForSelector(`section[aria-label="Details of @${longDisplayAgent.handle}"]`);
      await assertNoHorizontalOverflowAndValidInputs("Agent details long display name");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("preserves desktop 14px / 12px field typography on wide fine-pointer viewports", async ({ web }) => {
    const { browser, server, workspace } = web;
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await context.newPage();
    const fontSizeOf = (selector: string): Promise<string> =>
      page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).fontSize`) as Promise<string>;
    try {
      await page.goto(server.url, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /API token/i }).click();
      await page.waitForSelector("input#token");
      expect(await fontSizeOf("input#token")).toBe("14px");

      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      await page.waitForSelector("textarea");
      expect(await fontSizeOf("textarea")).toBe("14px");

      // Desktop sidebar opens Runs, Manage and Settings from their own row above the account menu (T-111, T-1325).
      const desktopSidebar = page.locator('nav[aria-label="Conversations"]');
      const desktopPlaces = desktopSidebar.getByRole("navigation", { name: "Runs, Manage and Settings" });
      expect(await desktopSidebar.getByRole("link", { name: "Debug", exact: true }).count()).toBe(0);
      expect(await desktopPlaces.getByRole("link").count()).toBe(3);
      const desktopAccountButton = desktopSidebar.getByRole("button", { name: `@${workspace.owner.handle}` });
      await desktopAccountButton.click();
      expect(await page.getByRole("menuitem", { name: "Debug", exact: true }).count()).toBe(0);
      await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).waitFor();

      // Manage → Computers adjusts task_slots live and reflects per-runtime occupancy in Agent details (T-76).
      await page.keyboard.press("Escape");
      await desktopPlaces.getByRole("link", { name: "Manage", exact: true }).click();
      await page.locator('section#manage-computers button[aria-label^="Details of "]').first().click();
      const slotsInput = page.locator('input[aria-label^="Task slots per runtime on "]').first();
      await slotsInput.waitFor();
      expect(await desktopPlaces.getByRole("link", { name: "Manage", exact: true }).getAttribute("aria-current")).toBe("page");
      expect(await fontSizeOf('input[aria-label^="Task slots per runtime on "]')).toBe("14px");
      expect(await slotsInput.inputValue()).toBe("4");
      await slotsInput.fill("2");
      await page.getByRole("button", { name: "Save", exact: true }).first().click();
      await expect.poll(async () => (await page.locator("[data-side-pane]").textContent()) ?? "").toContain("Tasks 0 / 2");

      await page.goto(`${server.url}/${hashForTarget(dmTarget)}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Details", exact: true }).click();
      const desktopDetailsPane = page.locator(`section[aria-label="Details of @${workspace.agent.handle}"]`);
      await desktopDetailsPane.waitFor();
      const nowSection = desktopDetailsPane.locator('section[aria-label="Current work"]');
      await nowSection.waitFor();
      await expect.poll(async () => (await nowSection.textContent()) ?? "").toContain("/ 3 at work (0 / 2 Task)");

      // Desktop SidePane sits beside the DM composer, supports 90% maximize/restore, and roves tabs via keyboard arrows.
      expect(await page.locator(`textarea[placeholder="Message ${dmTarget}"]`).isVisible()).toBe(true);
      const dockedBox = await desktopDetailsPane.boundingBox();
      await desktopDetailsPane.getByRole("button", { name: `Maximize details of @${workspace.agent.handle}` }).click();
      const maximizedBox = await desktopDetailsPane.boundingBox();
      expect((maximizedBox?.width ?? 0) > (dockedBox?.width ?? 0) + 200).toBe(true);
      await desktopDetailsPane.getByRole("button", { name: `Restore details width of @${workspace.agent.handle}` }).click();

      const overviewTab = desktopDetailsPane.getByRole("tab", { name: "Overview" });
      await overviewTab.focus();
      await page.keyboard.press("ArrowRight");
      expect(await desktopDetailsPane.getByRole("tab", { name: "Runs" }).getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("End");
      expect(await desktopDetailsPane.getByRole("tab", { name: "Memory" }).getAttribute("aria-selected")).toBe("true");
    } finally {
      await context.close();
    }
  }, 20_000);

  it("prompts to reload when /api/version advances to a newer server build and clears after reloading", async ({ web }) => {
    const { browser, signIn, workspace } = web;
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await context.newPage();
    await page.addInitScript(`(() => {
      const NativeWebSocket = window.WebSocket;
      const sockets = [];
      window.__pierTestSockets = sockets;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url, protocols) {
          super(url, protocols);
          sockets.push(this);
        }
      };
    })()`);

    let deployedNewBuild = false;
    const nextCommit = "f30a7689061234567890abcdef1234567890abcd";

    await page.route("**/api/version", async (route) => {
      if (!deployedNewBuild) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          product: "pier",
          api_majors: [1],
          capabilities: [],
          version: "v0.2.0",
          commit: nextCommit,
          built_at: "2026-12-07T13:00:00.000Z",
        }),
      });
    });

    try {
      await signIn(page);
      await page.waitForSelector('nav[aria-label="Conversations"] :text-is("Live")');
      const accountButton = page
        .locator('nav[aria-label="Conversations"]')
        .getByRole("button", { name: `@${workspace.owner.handle}` });
      await accountButton.click();
      await page.waitForSelector('[role="menuitem"][aria-label*="Pier 0.0.0-5436f5f"]');
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached" });

      // Simulate a deployment restarting the server: close the live WebSocket and answer /api/version with v0.2.0.
      deployedNewBuild = true;
      await page.evaluate(`(() => {
        for (const ws of window.__pierTestSockets ?? []) ws.close();
        window.dispatchEvent(new Event("online"));
      })()`);

      const banner = page.locator('main [role="status"]', { hasText: "Server updated to Pier v0.2.0" });
      await banner.waitFor();
      expect(await banner.isVisible()).toBe(true);

      // Clicking Reload loads the page against the new build and clears the stale-build banner.
      await Promise.all([
        page.waitForNavigation({ waitUntil: "networkidle" }),
        banner.getByRole("button", { name: "Reload" }).click(),
      ]);
      await accountButton.click();
      await page.waitForSelector('[role="menuitem"][aria-label*="Pier v0.2.0"]');
      expect(await banner.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 20_000);

  it("links a busy Run's thread from Board cards, Task panels, and Runs, and opens card vs link via Tab/Enter (T-78)", async ({ web }) => {
    const { browser, server, signIn } = web;
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await context.newPage();
    const domOrPageErrors: string[] = [];
    page.on("pageerror", (error) => domOrPageErrors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && /descendant|hydration|React/i.test(msg.text())) {
        domOrPageErrors.push(msg.text());
      }
    });

    const expectedThreadHash = hashForTarget(threadTarget);
    const expectedNote = `its Run is at work in ${threadTarget} and comes here when that turn ends`;
    const tabKey = process.platform === "darwin" ? "Alt+Tab" : "Tab";

    try {
      await signIn(page);
      // With a decision waiting, the page may have landed on `#/board` (T-1186): going to the very same address reloads
      // it, and WebKit rejects the Board's fetches cut off by that. Start from Activity, and show the whole Board.
      await page.goto(`${server.url}/#/activity`);

      // 1. Board card: shows where `@busyAgent` is busy, clicks link A -> thread A, and supports Tab/Enter on card B vs link A.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("group", { name: "Board view" }).getByRole("button", { name: "Overview", exact: true }).click();
      const cardLink = page.locator(`a[data-task-card="${busyTaskRef}"]`);
      await cardLink.waitFor();
      const cardItem = page.locator("li", { has: cardLink });
      const cardText = (await cardItem.textContent()) ?? "";
      // The desk's line says it short, the place linked first (T-1013).
      expect(cardText).toContain(`busy in ${threadTarget}, then here`);
      expect(cardText).toContain(busyAgentHandle);
      expect(cardText).not.toContain("Agent busy elsewhere");

      const boardBusyLink = cardItem.locator(`a[href="${expectedThreadHash}"]`);
      expect(await boardBusyLink.textContent()).toBe(threadTarget);
      await boardBusyLink.click();
      await page.waitForURL(`**/${expectedThreadHash}`);

      // Return to Board and verify keyboard focus + Enter opens card B first, then Tab + Enter jumps to thread A.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await cardLink.waitFor();
      await cardLink.focus();
      await page.keyboard.press("Enter");
      await page.waitForURL(`**/#/board?task=${busyTaskRef}`);

      // In the right-sidebar TaskPane, wait for TaskOverview to load inside the timeline and click the busy thread link.
      const paneSection = page.locator(`section[aria-label="Task ${busyTaskRef}"]`);
      const paneBusyLink = paneSection.locator(`a[href="${expectedThreadHash}"]`);
      await paneBusyLink.waitFor();
      expect((await paneSection.textContent()) ?? "").toContain(expectedNote);
      await paneBusyLink.click();
      await page.waitForURL(`**/${expectedThreadHash}`);

      // Back on Board: focus card B, press Tab once to move onto link A inside card B, then press Enter -> thread A.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await cardLink.waitFor();
      await cardLink.focus();
      await page.keyboard.press(tabKey);
      expect(await page.evaluate('document.activeElement?.getAttribute("href") ?? null')).toBe(expectedThreadHash);
      await page.keyboard.press("Enter");
      await page.waitForURL(`**/${expectedThreadHash}`);

      // 2. Standalone Task panel (`#/t/T-n`): shows `[Busy]` + linked thread A, and clicking it jumps to thread A.
      await page.goto(`${server.url}/${hashForTarget(busyTaskRef)}`, { waitUntil: "networkidle" });
      const standalonePanel = page.locator(`section[aria-label="Task ${busyTaskRef}"]`);
      const panelBusyLink = standalonePanel.locator(`a[href="${expectedThreadHash}"]`);
      await panelBusyLink.waitFor();
      const panelText = (await standalonePanel.textContent()) ?? "";
      expect(panelText).toContain("Busy");
      expect(panelText).toContain(expectedNote);
      expect(panelText).not.toContain("Agent busy elsewhere");
      await panelBusyLink.click();
      await page.waitForURL(`**/${expectedThreadHash}`);

      // 3. Runs page (`#/runs`): Waiting for a Run row shows `[Busy]` + linked thread A, and clicking it jumps to thread A.
      await page.goto(`${server.url}/#/runs`, { waitUntil: "networkidle" });
      const waitingSection = page.locator('section[aria-label="Waiting for a Run"]');
      const busyRow = waitingSection.locator("li", { hasText: `@${busyAgentHandle}` });
      const rowBusyLink = busyRow.locator(`a[href="${expectedThreadHash}"]`);
      await rowBusyLink.waitFor();
      const rowText = (await busyRow.textContent()) ?? "";
      expect(rowText).toContain("Busy");
      expect(rowText).toContain(`in ${busyTaskRef}`);
      expect(rowText).toContain(expectedNote);
      expect(rowText).not.toContain("Agent busy elsewhere");
      await rowBusyLink.click();
      await page.waitForURL(`**/${expectedThreadHash}`);

      expect(domOrPageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("shows who asks, the primary request with PR link, and direct reply controls across Board, TaskPane, and channel projections (T-71)", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const t48VerbatimReason =
      "PR #81 已就绪，等合并：https://github.com/rubycatco/pier/pull/81 （cf64a33：CI 通过，Codex 代码与安全审查均无问题；真实 Claude 回合门槛已通过）。合并后我关闭 T-48。服务端部署按 D-4 由 @v50 负责；首次从 checkout 迁移需手动停 herdr 里的 daemon，并加 --wait（旧版空闲计时器 1 小时）。";

    const origin = await api<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: "Ship runner drain and waiting-answer UI polish." },
    );
    const originThread = `${channel}:${origin.message.conv_seq}`;

    const created = await api<{ task: { ref: string } }>(
      "POST",
      "/api/tasks",
      {
        title: "runner 升级：drain 协议 + pier daemon upgrade（切换/回滚）",
        assignee: workspace.agent.handle,
        home: channel,
        from_message: { target: channel, seq: origin.message.conv_seq },
      },
    );
    const t48Ref = created.task.ref;

    await api("PATCH", `/api/tasks/${t48Ref}`, { status: "in_progress" }, workspace.agent.token);
    for (let i = 1; i <= 15; i += 1) {
      await api("GET", `/api/conversations/${t48Ref}/messages`, undefined, workspace.agent.token);
      await api(
        "POST",
        `/api/conversations/${t48Ref}/messages`,
        { content: `Progress log #${i}: drain cutover verification passed.` },
        workspace.agent.token,
      );
    }
    await api("POST", `/api/conversations/${t48Ref}/read`, { up_to_seq: 16 }, workspace.owner.token);
    await api(
      "PATCH",
      `/api/tasks/${t48Ref}`,
      {
        status: "waiting",
        waiting_on: "answer",
        waiting_for: workspace.owner.handle,
        waiting_note: t48VerbatimReason,
      },
      workspace.agent.token,
    );

    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();

    try {
      await signIn(page);

      // 1. The selected request shows the entire note and the PR in place.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.locator(`[data-task-card="${t48Ref}"]`).click();
      const cardLi = page.locator(`[data-decision="${t48Ref}"]`);
      await cardLi.locator(`[data-who="${workspace.agent.handle}"]`).waitFor();
      expect(await cardLi.textContent()).toContain("PR #81 已就绪，等合并：");
      expect(await cardLi.textContent()).toContain("首次从 checkout 迁移");
      expect(await cardLi.locator('.decision-note a[href="https://github.com/rubycatco/pier/pull/81"]').isVisible()).toBe(true);
      // 2. A reply started on the Board follows the reader to the Task.
      await cardLi.getByRole("button", { name: "Answer…" }).click();
      await cardLi.getByRole("textbox", { name: "Answer" }).fill("Keep my reply.");
      await cardLi.locator(".decision-info a").first().click();
      const banner = page.locator(`[data-side-pane] [data-task-waiting="${t48Ref}"]`);
      await banner.waitFor();
      expect(await banner.getByRole("textbox", { name: "Answer" }).inputValue()).toBe("Keep my reply.");
      expect(await banner.textContent()).toContain(`@${workspace.agent.handle} asks you`);
      expect(await banner.locator('a[href="https://github.com/rubycatco/pier/pull/81"]').isVisible()).toBe(true);

      // The decision starts with the full request and PR link, without overflowing 375px.
      expect(await banner.textContent()).toContain("首次从 checkout 迁移需手动停 herdr 里的 daemon");
      const check = (await page.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(check.docScrollWidth).toBeLessThanOrEqual(375);
      expect(check.overflowingContainers).toEqual([]);

      // Answer textarea was pre-opened from the Board card click; close it so we can also test answering from the thread projection.
      await banner.getByRole("button", { name: "Not yet" }).click();

      // 3. Thread projection card: shows "@agent asks you", clickable PR link, and Answer…; answering withdraws the prompt.
      await page.goto(`${server.url}/${hashForTarget(originThread)}`, { waitUntil: "networkidle" });
      const activeProjection = page.locator(`li[data-projection-waiting="${t48Ref}"]`);
      await activeProjection.waitFor();
      expect(await activeProjection.textContent()).toContain(`@${workspace.agent.handle} asks you`);
      expect(await activeProjection.locator('a[href="https://github.com/rubycatco/pier/pull/81"]').isVisible()).toBe(true);

      await activeProjection.getByRole("button", { name: "Answer…" }).click();
      const paneBanner = page.locator(`[data-task-waiting="${t48Ref}"]`);
      await paneBanner.waitFor();
      await paneBanner.getByRole("textbox", { name: "Answer" }).fill("可以合并");
      await paneBanner.getByRole("button", { name: "Answer", exact: true }).click();
      await expect.poll(async () => await paneBanner.count()).toBe(0);

      // Re-open the thread: the answered projection no longer invites an answer. The Board's list fetches no picture of a new
      // waiting note; its request and the thread's card show it (T-1242).
      await page.goto(`${server.url}/${hashForTarget(originThread)}`, { waitUntil: "networkidle" });
      await expect.poll(async () => await page.locator(`li[data-projection-waiting="${t48Ref}"]`).count()).toBe(0);

      // The Board as its list shows it, not on the decisions it opened on after signing in or selecting one (T-1186).
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "All", exact: true }).click();
      await api(
        "PATCH",
        `/api/tasks/${t48Ref}`,
        {
          status: "waiting",
          waiting_on: "answer",
          waiting_for: workspace.owner.handle,
          waiting_note:
            "要我合并 [PR #81](https://github.com/rubycatco/pier/pull/81) 吗？ ![shot](/api/attachments/00000000-0000-4000-8000-000000000001/shot.png) 点 Answer，回『可以合并』即可。",
        },
        workspace.agent.token,
      );
      let attachmentFetches = 0;
      await page.route("**/api/attachments/**", async (route) => {
        attachmentFetches += 1;
        await route.continue();
      });
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "All", exact: true }).click();
      expect(attachmentFetches).toBe(0);
      await page.locator(`[data-task-card="${t48Ref}"]`).click();
      const boardRequest = page.locator(`[data-decision="${t48Ref}"] .decision-note`);
      await boardRequest.getByRole("button", { name: "shot" }).waitFor();
      expect(await boardRequest.locator('a[href*="/api/attachments/"]').count()).toBe(0);
      await expect.poll(() => attachmentFetches).toBeGreaterThan(0);

      await page.goto(`${server.url}/${hashForTarget(originThread)}`, { waitUntil: "networkidle" });
      const shownProjection = page.locator(`li[data-projection-waiting="${t48Ref}"]`);
      await shownProjection.getByRole("button", { name: "shot" }).waitFor();
      expect(await shownProjection.textContent()).toContain(`@${workspace.agent.handle} asks you`);
      expect(await shownProjection.locator('a[href*="/api/attachments/"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 35_000);

  it("docks SidePane side by side on 1280x800 with anchored scroll and guards >50 unreads from fake New lines or silent mark-read (T-83)", async ({ web }) => {
    const { api: callApi, browser, database, server, signIn, workspace } = web;
    const backlogName = "unread-backlog";
    const backlogTarget = `#${backlogName}`;
    await callApi("POST", "/api/channels", {
      name: backlogName,
      private: false,
    });
    await callApi("POST", `/api/channels/${backlogName}/members`, {
      handles: [longDisplayAgent.handle],
    });
    const initialRead = await callApi<{ conversation: { id: string }; messages: { conv_seq: number }[] }>(
      "GET",
      `/api/conversations/${encodeURIComponent(backlogTarget)}/messages?peek=true&limit=1`,
    );
    const backlogConversationId = initialRead.conversation.id;
    // Making the channel and putting the agent in it are recorded there first: backlog message #n is at `base + n`.
    const base = initialRead.messages.at(-1)?.conv_seq ?? 0;
    const seq55 = base + 55;

    for (let seq = 1; seq <= 70; seq += 1) {
      await callApi(
        "GET",
        `/api/conversations/${encodeURIComponent(backlogTarget)}/messages?limit=50`,
        undefined,
        longDisplayAgent.token,
      );
      const text =
        seq === 18
          ? `@${workspace.owner.handle} Question in the unloaded gap above the latest 50 messages.`
          : `Backlog message #${seq}: Multi-line channel discussion text verifying line-wrap reflow anchoring when SidePane opens, resizes, and closes beside the stream.`;
      await callApi(
        "POST",
        `/api/conversations/${encodeURIComponent(backlogTarget)}/messages`,
        { content: text },
        longDisplayAgent.token,
      );
    }

    const anchoredThreadTarget = `${backlogTarget}:${seq55}`;
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(anchoredThreadTarget)}/messages`,
      { content: "Thread reply under message 55." },
      longDisplayAgent.token,
    );

    const setOwnerReadCursor = async (seq: number): Promise<void> => {
      await database.db
        .insert(schema.readStates)
        .values({
          actorId: workspace.owner.id,
          targetKind: "conv",
          targetId: backlogConversationId,
          lastReadSeq: seq,
          following: true,
        })
        .onConflictDoUpdate({
          target: [schema.readStates.actorId, schema.readStates.targetKind, schema.readStates.targetId],
          set: { lastReadSeq: seq },
        });
    };
    await setOwnerReadCursor(base + 12); // 58 unread messages (13..70), leaving 13..20 unloaded on initial 50-message open.

    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await desktopContext.newPage();

    try {
      await signIn(page);

      await page.goto(`${server.url}/${hashForTarget(backlogTarget)}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`ol[aria-label="Messages in ${backlogTarget}"]`);

      // 1. >50 unread initial state: sticky top banner warns about earlier unreads + mention, no fake `New` line, uncut `Load earlier messages`.
      const banner = page.locator('[role="status"]', {
        hasText: "Unread messages start earlier in this conversation, including a mention.",
      });
      await banner.waitFor();
      expect(await page.locator('ol > li:text-is("New")').count()).toBe(0);

      const initialScrollAndClip = (await page.evaluate(`(() => {
        const ol = document.querySelector('ol');
        const scroller = ol.parentElement;
        const loadBtn = [...scroller.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Load earlier messages');
        const sRect = scroller.getBoundingClientRect();
        const bRect = loadBtn.getBoundingClientRect();
        return {
          scrollTop: scroller.scrollTop,
          uncut: bRect.top >= sRect.top && bRect.bottom <= sRect.bottom,
        };
      })()`)) as { scrollTop: number; uncut: boolean };
      expect(initialScrollAndClip).toEqual({ scrollTop: 0, uncut: true });

      // Jumping to the bottom does NOT silently mark the unloaded 13..20 backlog as read.
      await page.getByRole("button", { name: "New messages ↓" }).click();
      await page.waitForTimeout(250);
      const inboxStillUnread = await callApi<{ entries: { conversation: { target: string }; unread: number; mentioned: boolean }[] }>(
        "GET",
        "/api/inbox",
      );
      expect(inboxStillUnread.entries.find((entry) => entry.conversation.target === backlogTarget)).toMatchObject({
        unread: 58,
        mentioned: true,
      });

      // 2. Scroll mid-stream to message #55, open its thread, verify side-by-side non-overlapping layout and anchored screen Y.
      await page.evaluate(`(() => {
        const scroller = document.querySelector('ol').parentElement;
        const row55 = document.querySelector('li[data-conv-seq="${seq55}"]');
        scroller.scrollTop = row55.offsetTop - 180;
      })()`);
      await page.waitForTimeout(100);
      const yBeforeOpen = (await page.evaluate(
        `document.querySelector('li[data-conv-seq="${seq55}"]').getBoundingClientRect().top`,
      )) as number;

      await page.locator(`a[href="${hashForTarget(anchoredThreadTarget)}"]`).first().click();
      const threadPane = page.locator(`section[aria-label="Thread under message ${seq55} of ${backlogTarget}"]`);
      await threadPane.waitFor();

      expect(await threadPane.getAttribute("data-side-pane")).toBe("floating");
      await threadPane.getByRole("button", { name: "Show side by side" }).click();

      const layoutAndAnchor = (await page.evaluate(`(() => {
        const side = document.querySelector('section[aria-label*="Thread under message ${seq55}"]');
        const main = side.previousElementSibling;
        const detailsBtn = [...main.querySelectorAll('header button')].find((b) => b.textContent?.trim() === 'Details');
        const sendBtn = [...main.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Send');
        const sRect = side.getBoundingClientRect();
        const mRect = main.getBoundingClientRect();
        return {
          yAfterOpen: document.querySelector('li[data-conv-seq="${seq55}"]').getBoundingClientRect().top,
          mainWidth: mRect.width,
          sideWidth: sRect.width,
          nonOverlapping: mRect.right <= sRect.left + 1,
          detailsUncovered: detailsBtn.getBoundingClientRect().right <= sRect.left + 1,
          sendUncovered: sendBtn.getBoundingClientRect().right <= sRect.left + 1,
        };
      })()`)) as {
        yAfterOpen: number;
        mainWidth: number;
        sideWidth: number;
        nonOverlapping: boolean;
        detailsUncovered: boolean;
        sendUncovered: boolean;
      };
      expect(layoutAndAnchor.nonOverlapping).toBe(true);
      expect(layoutAndAnchor.mainWidth).toBeGreaterThan(550);
      expect(layoutAndAnchor.sideWidth).toBeGreaterThanOrEqual(320);
      expect(layoutAndAnchor.detailsUncovered).toBe(true);
      expect(layoutAndAnchor.sendUncovered).toBe(true);
      expect(Math.abs(layoutAndAnchor.yAfterOpen - yBeforeOpen)).toBeLessThanOrEqual(2);

      // Maximize expands to 90% floating overlay, Restore docks back side by side, Close restores exact anchor Y.
      await page.getByRole("button", { name: "Maximize thread" }).click();
      const maxRectWidth = (await page.evaluate(
        `document.querySelector('section[aria-label*="Thread under message ${seq55}"]').getBoundingClientRect().width`,
      )) as number;
      const workspaceWidth = (await page.locator("main").boundingBox())!.width;
      expect(maxRectWidth).toBeCloseTo(workspaceWidth * 0.9, 1);
      await page.getByRole("button", { name: "Restore thread width" }).click();
      await page.getByRole("button", { name: "Close the thread" }).click();
      await expect.poll(async () => threadPane.count()).toBe(0);
      const yAfterClose = (await page.evaluate(
        `document.querySelector('li[data-conv-seq="${seq55}"]').getBoundingClientRect().top`,
      )) as number;
      expect(Math.abs(yAfterClose - yBeforeOpen)).toBeLessThanOrEqual(2);

      // 3. `Jump to first unread` loads 1..20, hides the sticky banner, reveals `New` right before #13, and unlocks mark-read at bottom.
      await banner.getByRole("button", { name: "Jump to first unread" }).click();
      const realNewDivider = page.locator('ol > li:text-is("New")');
      await realNewDivider.waitFor();
      expect(await banner.count()).toBe(0);
      const seqAfterNew = (await page.evaluate(
        `[...document.querySelectorAll('ol > li')].find((li) => li.textContent?.trim() === 'New')?.nextElementSibling?.getAttribute('data-conv-seq') ?? null`,
      )) as string | null;
      expect(seqAfterNew).toBe(String(base + 13));

      await page.getByRole("button", { name: /Jump to the newest ↓|New messages ↓/ }).click();
      await expect
        .poll(async () => {
          const current = await callApi<{ entries: { conversation: { target: string } }[] }>("GET", "/api/inbox");
          return current.entries.some((entry) => entry.conversation.target === backlogTarget);
        })
        .toBe(false);
    } finally {
      await desktopContext.close();
    }

    // 4. Mobile 375x812: sticky unread banner fits within 375px with zero horizontal overflow, and `Mark all read` clears unreads directly.
    await setOwnerReadCursor(base + 12);
    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();
    try {
      await signIn(mPage);

      await mPage.goto(`${server.url}/${hashForTarget(backlogTarget)}`, { waitUntil: "networkidle" });
      const mobileBanner = mPage.locator('[role="status"]', {
        hasText: "Unread messages start earlier in this conversation",
      });
      await mobileBanner.waitFor();
      const check = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(check.docScrollWidth).toBeLessThanOrEqual(375);
      expect(check.overflowingContainers).toEqual([]);

      await mobileBanner.getByRole("button", { name: "Mark all read" }).click();
      await expect.poll(async () => mobileBanner.count()).toBe(0);
      const afterExplicitMark = await callApi<{ entries: { conversation: { target: string } }[] }>("GET", "/api/inbox");
      expect(afterExplicitMark.entries.some((entry) => entry.conversation.target === backlogTarget)).toBe(false);
    } finally {
      await mobileContext.close();
    }
  }, 45_000);

  it("grades channel thread signals (read vs unread vs @mention), suppresses projection-only fake reply counts, surfaces active thread Runs, and renders sidebar thread topics (T-84)", async ({ web }) => {
    const { api: callApi, browser, database, server, signIn, workspace } = web;
    const signalChannelName = "signal-grading";
    const signalChannel = `#${signalChannelName}`;
    await callApi("POST", "/api/channels", { name: signalChannelName, private: false });
    await callApi("POST", `/api/channels/${signalChannelName}/members`, {
      handles: [longDisplayAgent.handle],
    });
    const syncAgentChannel = () =>
      callApi("GET", `/api/conversations/${encodeURIComponent(signalChannel)}/messages?limit=50`, undefined, longDisplayAgent.token);

    // 1. Old already-read thread (2 chat replies, owner has read through seq 2).
    const readRoot = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(signalChannel)}/messages`,
      { content: "## 已归档旧讨论串：昨天完成的日志清理方案" },
    );
    const readThread = `${signalChannel}:${readRoot.message.conv_seq}`;
    await syncAgentChannel();
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(readThread)}/messages`,
      { content: "First old reply." },
      longDisplayAgent.token,
    );
    await callApi("GET", `/api/conversations/${encodeURIComponent(readThread)}/messages?limit=50`, undefined, longDisplayAgent.token);
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(readThread)}/messages`,
      { content: "Second old reply." },
      longDisplayAgent.token,
    );
    await callApi("POST", `/api/conversations/${encodeURIComponent(readThread)}/read`, { up_to_seq: 2 });

    // 2. Unread thread (3 chat replies, owner read 1 -> 2 unread, no @mention).
    const unreadRoot = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(signalChannel)}/messages`,
      { content: "## **API v1 契约**：检查 `GET /api/inbox` 向后兼容策略" },
    );
    const unreadThread = `${signalChannel}:${unreadRoot.message.conv_seq}`;
    await callApi("POST", `/api/conversations/${encodeURIComponent(unreadThread)}/messages`, { content: "Initial check." });
    await callApi("POST", `/api/conversations/${encodeURIComponent(unreadThread)}/read`, { up_to_seq: 1 });
    await callApi("GET", `/api/conversations/${encodeURIComponent(unreadThread)}/messages?limit=50`, undefined, longDisplayAgent.token);
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(unreadThread)}/messages`,
      { content: "Added additive optional response fields." },
      longDisplayAgent.token,
    );
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(unreadThread)}/messages`,
      { content: "OpenAPI schema regenerated and verified." },
      longDisplayAgent.token,
    );

    // 3. Mentioned unread thread + live active Run inside the thread (`running`).
    const mentionedRoot = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(signalChannel)}/messages`,
      { content: "讨论串脉冲信标：请跟进主频道与侧栏同步效果" },
    );
    const mentionedThread = `${signalChannel}:${mentionedRoot.message.conv_seq}`;
    await callApi("GET", `/api/conversations/${encodeURIComponent(signalChannel)}/messages?limit=50`, undefined, longDisplayAgent.token);
    const mentionedReply = await callApi<{ message: { conversation_id: string } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(mentionedThread)}/messages`,
      { content: `@${workspace.owner.handle} 请确认这里的脉冲与红点展示是否清晰` },
      longDisplayAgent.token,
    );
    await database.db.transaction(async (tx) => {
      await startRun(tx, workspace, {
        agentId: longDisplayAgent.id,
        targetConversationId: mentionedReply.message.conversation_id,
        status: "running",
        runtime: "claude",
        leaseExpiresAt: new Date(Date.now() + 600_000),
      });
    });

    // 4. Projection-only thread: 2 spawned Tasks made and closed (`4` automatic projections in thread, `0` chat replies), marked read.
    const projectionRoot = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(signalChannel)}/messages`,
      { content: "派生两个独立实现任务，讨论串内无人闲聊回复" },
    );
    const projectionThread = `${signalChannel}:${projectionRoot.message.conv_seq}`;
    for (const title of ["修正假回复数统计", "补充侧栏父消息摘要"]) {
      const created = await callApi<{ task: { ref: string } }>("POST", "/api/tasks", {
        title,
        home: signalChannel,
        assignee: workspace.agent.handle,
        from_message: { target: signalChannel, seq: projectionRoot.message.conv_seq },
      });
      await callApi("PATCH", `/api/tasks/${created.task.ref}`, { status: "in_progress" }, workspace.agent.token);
      await callApi("PATCH", `/api/tasks/${created.task.ref}`, { status: "done", result: "Completed." }, workspace.agent.token);
    }
    await callApi("POST", `/api/conversations/${encodeURIComponent(projectionThread)}/read`, { up_to_seq: 4 });

    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await desktopContext.newPage();
    try {
      await signIn(page);

      await page.goto(`${server.url}/${hashForTarget(signalChannel)}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`ol[aria-label="Messages in ${signalChannel}"]`);

      // Verify graded ThreadLinks on the 4 rows:
      const readLink = page.locator(`a[data-thread-trigger="${readRoot.message.conv_seq}"]`);
      await expect.poll(async () => readLink.getAttribute("data-thread-tone")).toBe("read");
      expect((await readLink.locator("[data-reply-count]").textContent())?.trim()).toBe("2 replies");

      const unreadLink = page.locator(`a[data-thread-trigger="${unreadRoot.message.conv_seq}"]`);
      await expect.poll(async () => unreadLink.getAttribute("data-thread-tone")).toBe("unread");
      expect((await unreadLink.locator("[data-reply-count]").textContent())?.trim()).toBe("3 replies · 2 new");

      const mentionedLink = page.locator(`a[data-thread-trigger="${mentionedRoot.message.conv_seq}"]`);
      await expect.poll(async () => mentionedLink.getAttribute("data-thread-tone")).toBe("mentioned");
      expect((await mentionedLink.textContent()) ?? "").toContain("1 reply · 1 new");

      // Active Run beacon appears both on the message row and in the channel's top header!
      const rowWorking = page.locator(`a[data-thread-working="${mentionedRoot.message.conv_seq}"]`);
      await rowWorking.waitFor();
      expect((await rowWorking.textContent()) ?? "").toContain(`@${longDisplayAgent.handle}`);
      const headerText = (await page.locator("main header").first().textContent()) ?? "";
      expect(headerText).toContain(`@${longDisplayAgent.handle} in #${mentionedRoot.message.conv_seq}`);

      // Projection-only row shows OriginTaskChips (`Done ✓`) and how the last Task ended (T-1051), never fake `4 replies`!
      const projectionRow = page.locator(`li[data-conv-seq="${projectionRoot.message.conv_seq}"]`);
      await expect.poll(async () => (await projectionRow.textContent()) ?? "").toContain("Done ✓");
      const projectionLink = page.locator(`a[data-thread-trigger="${projectionRoot.message.conv_seq}"]`);
      await expect.poll(() => projectionLink.getAttribute("data-thread-tone")).toBe("read");
      expect((await projectionLink.textContent()) ?? "").toMatch(/4 updates.*is done: Completed\./);
      expect((await projectionRow.textContent()) ?? "").not.toContain("4 replies");

      // Reply bars (`read`, `unread`, `mentioned`) are as wide as their message's text, so a click anywhere opens the
      // thread (T-655); Task chips stay compact (`T-138`).
      const desktopTaskChipBox = await projectionRow.locator("a[data-origin-task]").first().boundingBox();
      expect(desktopTaskChipBox).not.toBeNull();
      expect(desktopTaskChipBox!.height).toBeLessThanOrEqual(22);
      for (const replyBar of [readLink, unreadLink, mentionedLink]) {
        const barBox = await replyBar.boundingBox();
        const bodyBox = await page.locator(`li[data-conv-seq="${await replyBar.getAttribute("data-thread-trigger")}"] > div.min-w-0`).boundingBox();
        expect(barBox).not.toBeNull();
        expect(bodyBox).not.toBeNull();
        expect(barBox!.width).toBeGreaterThanOrEqual(bodyBox!.width - 1);
        // Its summary line stays one short line; reply previews under it (and their 4px margins) add their own height.
        const preview = replyBar.locator("[data-reply-preview]");
        const previewHeight = (await preview.count()) === 0 ? 0 : (await preview.boundingBox())!.height + 4;
        expect(barBox!.height - previewHeight).toBeLessThanOrEqual(40);
      }

      // T-133: Channel welcome card, desktop quick-open thread toolbar action on existing threads,
      // top-bar unread threads (T-1193: a list, @mentioned threads first), universal Copy actions, and Channel Details Threads list.
      expect(await page.locator(`[data-channel-welcome="${signalChannel}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-thread-quick-open="${readRoot.message.conv_seq}"]`).count()).toBe(1);
      const headerUnread = page.locator("main header [data-header-unread-threads]");
      await headerUnread.waitFor();
      expect(await headerUnread.getAttribute("aria-label")).toBe(`2 unread threads in ${signalChannel}, 1 mentions you`);
      const headerUnreadBox = await headerUnread.boundingBox();
      expect(headerUnreadBox).not.toBeNull();
      expect(headerUnreadBox!.height).toBeLessThanOrEqual(30);
      const desktopDetailsBox = await page.getByRole("button", { name: "Details", exact: true }).boundingBox();
      expect(desktopDetailsBox?.height).toBeGreaterThanOrEqual(24);
      expect(desktopDetailsBox?.height).toBeLessThanOrEqual(30);

      const readRow = page.locator(`li[data-conv-seq="${readRoot.message.conv_seq}"]`);
      await readRow.hover();
      await readRow.locator(`button[aria-label="More actions for message ${readRoot.message.conv_seq}"]`).click();
      await page.getByRole("menuitem", { name: "Copy text" }).waitFor();
      expect(await page.getByRole("menuitem", { name: "Copy thread link" }).count()).toBe(1);
      await page.keyboard.press("Escape");

      await page.getByRole("button", { name: "Details", exact: true }).click();
      const detailsThreadsSection = page.locator('section[aria-label="Threads"]');
      await detailsThreadsSection.waitFor();
      const listedThreadSeqs = (await detailsThreadsSection.locator("a[data-channel-thread-item]").evaluateAll((els) =>
        els.map((el) => Number(el.getAttribute("data-channel-thread-item"))),
      )) as number[];
      expect(listedThreadSeqs).toEqual([
        mentionedRoot.message.conv_seq,
        unreadRoot.message.conv_seq,
        readRoot.message.conv_seq,
      ]);
      await page.getByRole("button", { name: "Close channel details" }).click();

      // The left sidebar has no THREADS section, and Activity (opened by address since T-1206) renders topic summaries alongside `#channel:seq` references with full hover titles.
      expect(await page.locator('nav[aria-label="Conversations"] button[data-sidebar-section="threads"]').count()).toBe(0);
      await page.evaluate('location.hash = "#/activity"');
      const activityUnreadThread = page.locator(`a[data-activity-target="${unreadThread}"]`);
      await activityUnreadThread.waitFor();
      const activityUnreadText = (await activityUnreadThread.textContent()) ?? "";
      expect(activityUnreadText).toContain("API v1 契约：检查 GET /api/inbox 向后兼容策略");
      expect(activityUnreadText).toContain(unreadThread);
      expect(await activityUnreadThread.getAttribute("title")).toContain(`${unreadThread} — API v1 契约`);
    } finally {
      await desktopContext.close();
    }

    // Mobile 375x812 check: sidebar Activity entry, Activity rows, and graded channel pills keep zero horizontal overflow.
    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();
    try {
      await signIn(mPage);
      // With a decision waiting the phone opens For me (T-1186); this checks Activity.
      await mPage.goto(`${server.url}/#/activity`);

      // Activity has no tab since T-1207: Threads, in its place, counts the unread thread.
      const mobileThreadsNav = mPage.locator('nav[aria-label="Workspace"] a[href="#/threads"]');
      await mobileThreadsNav.waitFor();
      const navBox = await mobileThreadsNav.boundingBox();
      expect(navBox?.height).toBe(40);
      await expect.poll(() => mobileThreadsNav.getAttribute("aria-label")).toMatch(/^Threads, \d+ threads? ha(s|ve) new replies/);
      const mobileThreadItem = mPage.locator(`a[data-activity-target="${unreadThread}"]`);
      await mobileThreadItem.waitFor();
      const rowBox = await mobileThreadItem.boundingBox();
      expect(rowBox?.height).toBeGreaterThanOrEqual(44);
      const mobileActivityUnreadBadge = mobileThreadItem.locator('[aria-label*="unread"]');
      await mobileActivityUnreadBadge.waitFor();
      const mobileActivityUnreadBadgeBox = await mobileActivityUnreadBadge.boundingBox();
      expect(mobileActivityUnreadBadgeBox).not.toBeNull();
      expect(mobileActivityUnreadBadgeBox!.height).toBeLessThanOrEqual(22);
      const activityCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(activityCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(activityCheck.overflowingContainers).toEqual([]);

      await mPage.goto(`${server.url}/${hashForTarget(signalChannel)}`, { waitUntil: "networkidle" });
      await mPage.waitForSelector(`a[data-thread-trigger="${mentionedRoot.message.conv_seq}"]`);
      const mobileTaskChipBox = await mPage
        .locator(`li[data-conv-seq="${projectionRoot.message.conv_seq}"] a[data-origin-task]`)
        .first()
        .boundingBox();
      expect(mobileTaskChipBox).not.toBeNull();
      expect(mobileTaskChipBox!.height).toBeLessThanOrEqual(22);
      for (const seq of [readRoot.message.conv_seq, unreadRoot.message.conv_seq, mentionedRoot.message.conv_seq]) {
        // The row: on a phone a message shown without its sender's name keeps its menu at the bar's end.
        const barBox = await mPage.locator(`[data-reply-bar-row="${seq}"]`).boundingBox();
        const bodyBox = await mPage.locator(`li[data-conv-seq="${seq}"] > div.min-w-0`).boundingBox();
        expect(barBox).not.toBeNull();
        expect(barBox!.width).toBeGreaterThanOrEqual(bodyBox!.width - 1);
        const preview = mPage.locator(`[data-reply-bar-row="${seq}"] [data-reply-preview]`);
        const previewHeight = (await preview.count()) === 0 ? 0 : (await preview.boundingBox())!.height + 4;
        expect(barBox!.height - previewHeight).toBeLessThanOrEqual(44);
      }
      const mHeaderUnreadBox = await mPage.locator("main header [data-header-unread-threads]").boundingBox();
      expect(mHeaderUnreadBox).not.toBeNull();
      expect(mHeaderUnreadBox!.height).toBeLessThanOrEqual(30);
      const mobileDetailsBox = await mPage.getByRole("button", { name: "Details", exact: true }).boundingBox();
      expect(mobileDetailsBox?.height).toBeGreaterThanOrEqual(24);
      expect(mobileDetailsBox?.height).toBeLessThanOrEqual(30);
      const channelCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(channelCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(channelCheck.overflowingContainers).toEqual([]);
    } finally {
      await mobileContext.close();
    }
  }, 45_000);

  it("autolinks #channel:seq & known #channel, links timestamps to threads, folds Wakes & tall messages, renders cross-day dividers, and reduces touch row noise (T-85)", async ({ web }) => {
    const { api: callApi, browser, database, server, signIn, workspace } = web;
    const denseChannelName = "dense-stream";
    const denseChannel = `#${denseChannelName}`;
    await callApi("POST", "/api/channels", { name: denseChannelName, private: false });
    await callApi("POST", `/api/channels/${denseChannelName}/members`, {
      handles: [longDisplayAgent.handle],
    });

    // 1. Message #1 (backdated to local Yesterday) with 1 thread reply.
    const msg1 = await callApi<{ message: { id: string; conversation_id: string; conv_seq: number; content: string } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(denseChannel)}/messages`,
      { content: "Yesterday's release checklist topic." },
    );
    const now = new Date();
    const yesterdayNoon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0);
    await database.db
      .insert(schema.messages)
      .values({
        id: msg1.message.id,
        conversationId: msg1.message.conversation_id,
        convSeq: msg1.message.conv_seq,
        senderId: workspace.owner.id,
        kind: "chat",
        content: msg1.message.content,
        createdAt: yesterdayNoon,
      })
      .onConflictDoUpdate({
        target: schema.messages.id,
        set: { createdAt: yesterdayNoon },
      });

    const msg1Thread = `${denseChannel}:${msg1.message.conv_seq}`;
    await callApi("GET", `/api/conversations/${encodeURIComponent(denseChannel)}/messages?limit=50`, undefined, longDisplayAgent.token);
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(msg1Thread)}/messages`,
      { content: "Verified all checklist items in the thread." },
      longDisplayAgent.token,
    );

    // 2. Message #2 (Today): tall diagnostic report (> 420px natural height) that should fade-collapse in channel stream only.
    const tallReportLines = [
      "## High-Density Channel Diagnostic Report",
      "",
      ...Array.from({ length: 28 }, (_, index) => `- Finding ${index + 1}: Checked scroll anchor, thread badge contrast, and viewport height budget across viewports.`),
    ];
    // An agent's tall message without a TL;DR line, as stored before T-241 made agents start one with it: the server
    // now refuses to take it from `pier send`, and the page still clamps it by height.
    const storedByAgent = async (content: string) => ({
      message: await database.db.transaction((tx) =>
        appendMessage(tx, {
          conversationId: msg1.message.conversation_id,
          senderId: longDisplayAgent.id,
          kind: "chat",
          content,
          countsUnread: true,
          breaksFreshness: true,
        }),
      ).then((stored) => ({ conv_seq: stored.convSeq })),
    });
    const msg2 = await storedByAgent(tallReportLines.join("\n"));

    // 3. Message #3 & #4 (Today, same sender within 5 minutes -> #4 is `continued: true`):
    //    #3 cross-references `#dense-stream:1` and known `#general`, plus non-links `#123` and `#e5ecf0`.
    const msg3 = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(denseChannel)}/messages`,
      {
        content: `Follow up on ${msg1Thread} and ${channel} (leaving PR #123 and hex #e5ecf0 as plain text).`,
      },
    );
    const msg4 = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(denseChannel)}/messages`,
      { content: "Second thought in the same five-minute breath." },
    );

    // 4. Message #5 (Today, last message at the bottom of the channel): tall summary with a clipped link near its tail.
    const bottomTallLines = [
      "## Final Bottom Report",
      "",
      ...Array.from(
        { length: 26 },
        (_, index) => `- Tail item ${index + 1}: Verifying stay-at-end reading position and keyboard focus expansion.`,
      ),
      "",
      `See clipped tail reference ${docRef} for full details.`,
    ];
    const msg5 = await storedByAgent(bottomTallLines.join("\n"));

    // Seed 2 pending `pier wake` entries in `denseChannel` (including a long unbroken URL reason).
    await database.db.insert(schema.wakes).values([
      {
        agentId: workspace.agentId,
        conversationId: msg1.message.conversation_id,
        dueAt: new Date(Date.now() + 900_000),
        reason: "Check Codex review on https://github.com/rubycatco/pier/pull/101/commits/0123456789abcdef0123456789abcdef",
        wakeDepth: 1,
        setSeq: msg4.message.conv_seq,
      },
      {
        agentId: longDisplayAgent.id,
        conversationId: msg1.message.conversation_id,
        dueAt: new Date(Date.now() + 1800_000),
        reason: "Re-verify CI artifacts after follow-up push",
        wakeDepth: 1,
        setSeq: msg4.message.conv_seq,
      },
    ]);

    // A. Desktop 1280x800 verification:
    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await desktopContext.newPage();
    try {
      await signIn(page);

      await page.goto(`${server.url}/${hashForTarget(denseChannel)}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`ol[aria-label="Messages in ${denseChannel}"]`);

      // 1. Cross-day divider `Today` separates Yesterday's #1 from Today's #2.
      const todayDivider = page.locator('ol > li[data-day-divider="Today"]');
      await todayDivider.waitFor();
      expect((await todayDivider.textContent())?.trim()).toBe("Today");

      // 2. Top-level non-continued rows link their timestamps to threads; `continued` row #4 exposes HH:mm in its left gutter.
      for (const seq of [msg1.message.conv_seq, msg2.message.conv_seq, msg3.message.conv_seq]) {
        const anchor = page.locator(`li[data-conv-seq="${seq}"] a[data-seq-anchor="${seq}"]`);
        expect(await anchor.getAttribute("href")).toBe(hashForTarget(`${denseChannel}:${seq}`));
        expect(await anchor.getAttribute("title")).toContain(`#${seq}`);
        expect(await anchor.locator(".sr-only").textContent()).toBe(`Reply in thread #${seq} · `);
        expect(await anchor.locator("time").innerText()).toMatch(/\d{2}:\d{2}$/);
      }
      const row4Time = page.locator(`li[data-conv-seq="${msg4.message.conv_seq}"] > span time`);
      expect((await row4Time.textContent())?.trim()).toMatch(/^\d{2}:\d{2}$/);

      // 3. `#channel:seq` and known `#channel` autolink in prose, while `#123` and `#e5ecf0` remain plain text.
      const row3 = page.locator(`li[data-conv-seq="${msg3.message.conv_seq}"]`);
      const threadRefChip = row3.locator(`a[data-pier-ref="${msg1Thread}"]`);
      const channelRefChip = row3.locator(`a[data-pier-ref="${channel}"]`);
      await threadRefChip.waitFor();
      await channelRefChip.waitFor();
      expect(await row3.locator('a[data-pier-ref="#123"]').count()).toBe(0);
      expect(await row3.locator('a[data-pier-ref="#e5ecf0"]').count()).toBe(0);

      // Opening `#dense-stream:1` shows Thread #1 in place beside the channel, and Escape restores focus to the chip.
      // Opened from the keyboard: Pixel Pier's Inter can still move the rows above under a pointer while it loads.
      await threadRefChip.focus();
      await page.keyboard.press("Enter");
      const thread1Pane = page.locator(`section[aria-label="Thread under message ${msg1.message.conv_seq} of ${denseChannel}"]`);
      await thread1Pane.waitFor();

      // Composer placeholders distinguish main channel new topic vs Thread reply while keeping `aria-label="Message #..."` and `aria-label="Reply…"`.
      const mainComposer = page.locator(`textarea[aria-label="Message ${denseChannel}"]`);
      expect(await mainComposer.getAttribute("placeholder")).toBe(`Start a new topic in ${denseChannel}…`);
      const threadComposer = thread1Pane.locator('textarea[aria-label="Reply…"]');
      expect(await threadComposer.getAttribute("placeholder")).toBe(
        `Reply to @${workspace.owner.handle} in #${msg1.message.conv_seq}…`,
      );
      expect((await thread1Pane.locator("[data-thread-replies-divider]").textContent())?.trim()).toBe("1 reply");

      // "Show #1 in #dense-stream" scrolls message #1 into view in the channel stream and flashes `data-message-located="true"`.
      await thread1Pane.getByRole("button", { name: `Show #${msg1.message.conv_seq} in ${denseChannel}` }).first().click();
      const row1 = page.locator(`li[data-conv-seq="${msg1.message.conv_seq}"]`);
      await expect.poll(async () => row1.getAttribute("data-message-located")).toBe("true");

      await page.keyboard.press("Escape");
      await expect.poll(async () => thread1Pane.count()).toBe(0);
      expect(await page.evaluate('document.activeElement?.getAttribute("data-pier-ref") ?? null')).toBe(msg1Thread);

      // 4. Tall message #2 starts collapsed with gradient mask, expands via `Show full message`, collapses via `Show less`,
      //    and renders uncollapsed inside Thread #2's root message.
      const row2 = page.locator(`li[data-conv-seq="${msg2.message.conv_seq}"]`);
      const clampBox = row2.locator("[data-message-body-clamp]");
      await expect.poll(async () => clampBox.getAttribute("data-message-body-clamp")).toBe("collapsed");
      const collapsedBox = await clampBox.boundingBox();
      expect(collapsedBox?.height ?? 999).toBeLessThanOrEqual(305);

      await row2.getByRole("button", { name: "Show full message" }).click();
      expect(await clampBox.getAttribute("data-message-body-clamp")).toBe("expanded");
      const expandedBox = await clampBox.boundingBox();
      expect(expandedBox?.height ?? 0).toBeGreaterThan(450);

      await row2.getByRole("button", { name: "Show less" }).click();
      expect(await clampBox.getAttribute("data-message-body-clamp")).toBe("collapsed");

      await row2.locator(`a[data-seq-anchor="${msg2.message.conv_seq}"]`).click();
      const thread2Pane = page.locator(`section[aria-label="Thread under message ${msg2.message.conv_seq} of ${denseChannel}"]`);
      await thread2Pane.waitFor();
      expect(await thread2Pane.getByRole("button", { name: "Show full message" }).count()).toBe(0);
      await page.getByRole("button", { name: "Close the thread" }).click();

      // 4b. Focusing a clipped link inside collapsed bottom tall message #5 auto-expands it without hidden-overflow scrolling,
      //     and clicking `Show full message` while pinned to the bottom of the channel preserves the preview's reading position.
      const row5 = page.locator(`li[data-conv-seq="${msg5.message.conv_seq}"]`);
      const clampBox5 = row5.locator("[data-message-body-clamp]");
      await expect.poll(async () => clampBox5.getAttribute("data-message-body-clamp")).toBe("collapsed");

      const clippedTailLink = row5.locator(`a[data-pier-ref="${docRef}"]`);
      await clippedTailLink.focus();
      await expect.poll(async () => clampBox5.getAttribute("data-message-body-clamp")).toBe("expanded");
      const clamp5ScrollTop = (await clampBox5.evaluate((el) => el.scrollTop)) as number;
      expect(clamp5ScrollTop).toBe(0);
      const tailVisible = (await page.evaluate(`(() => {
        const scroller = document.querySelector('[data-message-scroller]');
        const link = document.querySelector('li[data-conv-seq="${msg5.message.conv_seq}"] a[data-pier-ref="${docRef}"]');
        const sRect = scroller.getBoundingClientRect();
        const lRect = link.getBoundingClientRect();
        return lRect.top >= sRect.top && lRect.bottom <= sRect.bottom;
      })()`)) as boolean;
      expect(tailVisible).toBe(true);

      await row5.getByRole("button", { name: "Show less" }).click();
      expect(await clampBox5.getAttribute("data-message-body-clamp")).toBe("collapsed");

      // Scroll explicitly to the very end of the channel so `useStayAtEnd` is pinned to the end, then expand #5.
      await page.evaluate(`(() => {
        const scroller = document.querySelector('[data-message-scroller]');
        scroller.scrollTop = scroller.scrollHeight;
      })()`);
      await page.waitForTimeout(80);
      const row5TopBefore = (await row5.evaluate((el) => el.getBoundingClientRect().top)) as number;
      await row5.getByRole("button", { name: "Show full message" }).click();
      await page.waitForTimeout(80);
      const row5TopAfter = (await row5.evaluate((el) => el.getBoundingClientRect().top)) as number;
      expect(Math.abs(row5TopAfter - row5TopBefore)).toBeLessThanOrEqual(4);
      await row5.getByRole("button", { name: "Show less" }).click();

      // 5. `<Wakes>` folds 2 wakes into a single compact summary bar by default, and expands on click.
      const wakesSection = page.locator('section[aria-label="Agents that come back here"]');
      const wakesToggle = wakesSection.locator("button[data-wakes-toggle]");
      await wakesToggle.waitFor();
      expect(await wakesToggle.getAttribute("aria-expanded")).toBe("false");
      expect((await wakesToggle.textContent()) ?? "").toContain("2 scheduled returns");
      expect(await wakesSection.getByRole("button", { name: /^Call off/ }).count()).toBe(0);
      const foldedWakesBox = await wakesSection.boundingBox();
      expect(foldedWakesBox?.height ?? 999).toBeLessThanOrEqual(42);

      await wakesToggle.click();
      expect(await wakesToggle.getAttribute("aria-expanded")).toBe("true");
      expect(await wakesSection.getByRole("button", { name: /^Call off/ }).count()).toBe(2);
      await wakesToggle.click();
      expect(await wakesToggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await desktopContext.close();
    }

    // B. Mobile 375x812 touch verification:
    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();
    try {
      await signIn(mPage);

      await mPage.goto(`${server.url}/${hashForTarget(denseChannel)}`, { waitUntil: "networkidle" });
      await mPage.waitForSelector(`ol[aria-label="Messages in ${denseChannel}"]`);

      // Zero horizontal overflow and compact folded Wakes bar on 375x812.
      const mobileWakes = mPage.locator('section[aria-label="Agents that come back here"]');
      await mobileWakes.waitFor();
      const mobileFoldedHeight = (await mobileWakes.boundingBox())?.height ?? 999;
      expect(mobileFoldedHeight).toBeLessThanOrEqual(36);
      const foldedCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(foldedCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(foldedCheck.overflowingContainers).toEqual([]);

      // Expanding Wakes on 375x812 also keeps zero horizontal overflow.
      await mobileWakes.locator("button[data-wakes-toggle]").click();
      expect(await mobileWakes.getByRole("button", { name: /^Call off/ }).count()).toBe(2);
      const expandedWakesCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(expandedWakesCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(expandedWakesCheck.overflowingContainers).toEqual([]);
      await mobileWakes.locator("button[data-wakes-toggle]").click();

      // Existing reply thread (#1) stays permanently visible on touch, while 0-reply rows (#3, #4) suppress repeated `Reply in thread` until tapped.
      expect(await mPage.locator(`a[data-thread-trigger="${msg1.message.conv_seq}"]`).isVisible()).toBe(true);
      expect(await mPage.locator(`a[data-thread-trigger="${msg3.message.conv_seq}"]`).count()).toBe(0);
      expect(await mPage.locator(`a[data-thread-trigger="${msg4.message.conv_seq}"]`).count()).toBe(0);

      // Tapping continued 0-reply row #4 reveals its touch action bar (`Reply in thread` + `⋯`) and opens Thread #4.
      const mobileRow4 = mPage.locator(`li[data-conv-seq="${msg4.message.conv_seq}"]`);
      await mobileRow4.click();
      const row4ReplyChip = mobileRow4.locator(`a[data-thread-trigger="${msg4.message.conv_seq}"]`);
      await row4ReplyChip.waitFor();
      expect(await mobileRow4.locator(`button[aria-label="More actions for message ${msg4.message.conv_seq}"]`).count()).toBe(1);

      await row4ReplyChip.click();
      const mobileThread4Pane = mPage.locator(`section[aria-label="Thread under message ${msg4.message.conv_seq} of ${denseChannel}"]`);
      await mobileThread4Pane.waitFor();
      expect((await mobileThread4Pane.locator("[data-thread-empty-note]").textContent())?.trim()).toBe(
        "No replies yet — start the discussion below.",
      );
      // A phone's thread header keeps back, where the thread is, More and close; "Show #n in" is in More (T-853).
      const threadMore = mobileThread4Pane.locator("header").getByRole("button", { name: "More for Thread" });
      const moreBtnBox = await threadMore.boundingBox();
      expect(moreBtnBox?.width).toBeGreaterThanOrEqual(24);
      expect(moreBtnBox?.width).toBeLessThanOrEqual(32);
      expect(moreBtnBox?.height).toBeGreaterThanOrEqual(24);
      expect(moreBtnBox?.height).toBeLessThanOrEqual(32);
      expect(await mobileThread4Pane.getByRole("button", { name: `Show #${msg4.message.conv_seq} in ${denseChannel}` }).count()).toBe(0);
      await threadMore.click();
      await mPage.getByRole("menuitem", { name: `Show #${msg4.message.conv_seq} in ${denseChannel}` }).waitFor();
      await mPage.keyboard.press("Escape");
      const threadOverlayCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(threadOverlayCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(threadOverlayCheck.overflowingContainers).toEqual([]);
    } finally {
      await mobileContext.close();
    }
  }, 45_000);

  it("navigates Doc ToC across desktop/mobile, preserves 1-step Back from threads, links comments safely, and scrolls ToC in both preview iframe and /p/:token (T-77)", async ({ web }) => {
    const { api: callApi, browser, server, signIn } = web;
    const initialContent = [
      "# 外部观察员：怎么让人观察我们的协作，并接收反馈",
      "",
      "> **暂停（2026-12-07）**：先用公开 Doc 对外分享，恢复时从「需要 marlow 拍板」继续。",
      "",
      "## 现状（main，2026-12-07）",
      docFillerParagraphs("现状"),
      "",
      "| 方案 | 做法 | 好处 | 代价 |",
      "| --- | --- | --- | --- |",
      "| 独立扁平静态案例页 | 把审过的摘录排成线性长文 | 零学习成本读完一个故事 | 与工作区脱节 |",
      "| 导览展厅双层界面 | 默认进入导览总览再点开条目 | 兼顾脉络与现场真实感 | 维护成本适中 |",
      "",
      "## 观测体验与界面",
      "观测界面需要保留唯一锚点段落供评论双向跳转。",
      docFillerParagraphs("观测"),
      "",
      "## 即将删除的过渡小节",
      "这段过渡说明会在下一版整节删掉。",
      "",
      "## 汇总方案甲",
      "### 共识",
      "方案甲下的第一处共识原文。",
      docFillerParagraphs("甲"),
      "",
      "## 汇总方案乙",
      "### 共识",
      "方案乙下的第二处同名共识。",
      docFillerParagraphs("乙"),
      "",
      "### 分阶段方案",
      docFillerParagraphs("阶段"),
      "",
      "### 需要 @marlow 拍板",
      "请确认阶段 0 的静态案例范围与时间安排。",
      docFillerParagraphs("拍板"),
    ].join("\n");

    const created = await callApi<{ doc: { ref: string; version: number } }>("POST", "/api/docs", {
      title: "外部观察员：观测与反馈闭环（长文验收）",
      home: channel,
      content: initialContent,
    });
    const longDocRef = created.doc.ref;

    // Create 4 anchored comments: 1 stays live, 1 loses its quote in a unique surviving section, 1 loses its section, 1 is under duplicate "共识".
    const liveComment = await callApi<{ comment: { number: number } }>("POST", `/api/docs/${longDocRef}/comments`, {
      body: "这段拍板清单很清楚。",
      quote: "请确认阶段 0 的静态案例范围与时间安排。",
    });
    const uniqueSectionComment = await callApi<{ comment: { number: number } }>("POST", `/api/docs/${longDocRef}/comments`, {
      body: "这里改写后仍应能跳回小节。",
      quote: "观测界面需要保留唯一锚点段落供评论双向跳转。",
    });
    const deletedSectionComment = await callApi<{ comment: { number: number } }>("POST", `/api/docs/${longDocRef}/comments`, {
      body: "这节删掉后不要提供错误跳转。",
      quote: "这段过渡说明会在下一版整节删掉。",
    });
    const duplicateHeadingComment = await callApi<{ comment: { number: number } }>("POST", `/api/docs/${longDocRef}/comments`, {
      body: "同名小节不要瞎猜跳哪一个。",
      quote: "方案甲下的第一处共识原文。",
    });

    // Edit Doc to version 2 so the latter 3 quotes change while `liveComment` stays exact.
    const v2Content = initialContent
      .replace("观测界面需要保留唯一锚点段落供评论双向跳转。", "观测界面已在第二版完成改写。")
      .replace("\n## 即将删除的过渡小节\n这段过渡说明会在下一版整节删掉。\n", "\n")
      .replace("方案甲下的第一处共识原文。", "方案甲下的共识已在第二版重写。");
    await callApi("PUT", `/api/docs/${longDocRef}/content`, {
      base_version: 1,
      content: v2Content,
      publish_drafts: false,
    });

    // Post the full copied section link into a channel thread (no @-mention inside the slug).
    const rootMsg = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(channel)}/messages`,
      { content: "长 Doc 目录直达验收贴" },
    );
    const docThread = `${channel}:${rootMsg.message.conv_seq}`;
    const sectionUrl = `${server.url}/#/d/${longDocRef}?section=%E9%9C%80%E8%A6%81-marlow-%E6%8B%8D%E6%9D%BF`;
    await callApi("POST", `/api/conversations/${encodeURIComponent(docThread)}/messages`, {
      content: `请直接看拍板小节：${sectionUrl}`,
    });

    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await desktopContext.newPage();
    try {
      await signIn(page);

      // 1. Open the thread, click the full section URL ONCE -> lands directly on the H3 section.
      await page.goto(`${server.url}/${hashForTarget(docThread)}`, { waitUntil: "networkidle" });
      const threadSectionLink = page.locator(`a[href*="section=%E9%9C%80%E8%A6%81-marlow-%E6%8B%8D%E6%9D%BF"]`).first();
      await threadSectionLink.waitFor();
      await threadSectionLink.click();

      const targetHeading = page.locator("#doc-sec-需要-marlow-拍板");
      await targetHeading.waitFor();
      await expect
        .poll(async () => {
          const box = await targetHeading.boundingBox();
          const scrollTop = (await page.evaluate(
            `document.querySelector('article[aria-label^="Text of "]')?.scrollTop ?? 0`,
          )) as number;
          return scrollTop > 400 && box !== null && box.y >= 40 && box.y <= 720;
        })
        .toBe(true);

      // At 1280x800 with Comments open, container query uses the collapsible top ToC so `.doc-prose` stays comfortable.
      const layout1280 = (await page.evaluate(`(() => {
        const topDisplay = getComputedStyle(document.querySelector('.doc-toc-top')).display;
        const sideDisplay = getComputedStyle(document.querySelector('.doc-toc-side')).display;
        const proseWidth = document.querySelector('.doc-prose').getBoundingClientRect().width;
        return { topDisplay, sideDisplay, proseWidth };
      })()`)) as { topDisplay: string; sideDisplay: string; proseWidth: number };
      expect(layout1280.topDisplay).toBe("block");
      expect(layout1280.sideDisplay).toBe("none");
      expect(layout1280.proseWidth).toBeGreaterThanOrEqual(560);

      // Reload stays positioned on `### 需要 @marlow 拍板`.
      await page.reload({ waitUntil: "networkidle" });
      await targetHeading.waitFor();
      await expect
        .poll(async () => {
          const box = await targetHeading.boundingBox();
          const scrollTop = (await page.evaluate(
            `document.querySelector('article[aria-label^="Text of "]')?.scrollTop ?? 0`,
          )) as number;
          return scrollTop > 400 && box !== null && box.y >= 40 && box.y <= 720;
        })
        .toBe(true);

      // Verify leading `H1 + blockquote` summary card styling: a rounded card, no colored left bar (T-401).
      const callout = (await page.evaluate(
        `(() => { const s = getComputedStyle(document.querySelector('.doc-prose .markdown > h1:first-child + blockquote')); return [s.borderLeftWidth, s.borderTopLeftRadius]; })()`,
      )) as [string, string];
      expect(callout[0] === "0px" && callout[1] !== "0px").toBe(true);

      // A wide review keeps the compact contents until the reader closes comments.
      await page.setViewportSize({ width: 1520, height: 900 });
      await page.locator(".doc-toc-top").waitFor();
      await page.getByRole("button", { name: "Hide comments" }).click();
      const layout1520 = (await page.evaluate(`(() => {
        const topDisplay = getComputedStyle(document.querySelector('.doc-toc-top')).display;
        const sideDisplay = getComputedStyle(document.querySelector('.doc-toc-side')).display;
        const proseWidth = document.querySelector('.doc-prose').getBoundingClientRect().width;
        return { topDisplay, sideDisplay, proseWidth };
      })()`)) as { topDisplay: string; sideDisplay: string; proseWidth: number };
      expect(layout1520.topDisplay).toBe("none");
      expect(layout1520.sideDisplay).toBe("flex");
      expect(layout1520.proseWidth).toBeGreaterThanOrEqual(620);

      // Hop across two sections in the side ToC and manually scroll: history uses replaceState, so ONE Back returns to thread!
      const sideToc = page.locator("nav.doc-toc-side");
      await sideToc.getByRole("button", { name: "观测体验与界面" }).click();
      await sideToc.getByRole("button", { name: "分阶段方案" }).click();
      await page.evaluate(`(() => { document.querySelector('article[aria-label^="Text of "]').scrollTop = 180; })()`);
      await page.waitForTimeout(80);

      await page.goBack();
      await page.waitForURL(`**/${hashForTarget(docThread)}`);

      // 2. Return to Doc to verify bidirectional comment <-> prose jumps and stale/duplicate heading safety.
      await page.goto(`${server.url}/#/d/${longDocRef}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`article[aria-label="Text of ${longDocRef}"]`);

      const inlineBadge = page.getByRole("button", { name: `Jump to comment ${liveComment.comment.number}` });
      await inlineBadge.waitFor();
      await inlineBadge.click();
      const liveCard = page.locator(`#doc-comment-${liveComment.comment.number}`);
      expect(await liveCard.getAttribute("data-doc-highlighted")).toBe("true");

      // Clicking the live quote jumps to the exact prose block and highlights it.
      await liveCard.locator('button[title="Jump to quoted passage in Doc"]').click();
      expect(await page.locator('[data-doc-block][data-doc-highlighted="true"]').count()).toBe(1);

      // Edited quote + unique surviving section: keeps version notice AND offers section jump button.
      const uniqueCard = page.locator(`#doc-comment-${uniqueSectionComment.comment.number}`);
      expect((await uniqueCard.textContent()) ?? "").toContain("The text changed in version 2.");
      const uniqueJumpBtn = uniqueCard.locator('button[title="Jump to section in Doc"]');
      expect(await uniqueJumpBtn.count()).toBe(1);
      await uniqueJumpBtn.click();
      expect(await page.locator('#doc-sec-观测体验与界面[data-doc-highlighted="true"]').count()).toBe(1);

      // Edited quote + deleted section: keeps version notice, NO jump button.
      const deletedCard = page.locator(`#doc-comment-${deletedSectionComment.comment.number}`);
      expect((await deletedCard.textContent()) ?? "").toContain("The text changed in version 2.");
      expect(await deletedCard.locator("button[title*='Jump']").count()).toBe(0);

      // Edited quote + duplicate-named section ("共识"): keeps version notice, NO ambiguous jump button.
      const dupCard = page.locator(`#doc-comment-${duplicateHeadingComment.comment.number}`);
      expect((await dupCard.textContent()) ?? "").toContain("The text changed in version 2.");
      expect((await dupCard.textContent()) ?? "").toContain("§ 共识");
      expect(await dupCard.locator("button[title*='Jump']").count()).toBe(0);

      // 3. Public preview static ToC: click a ToC link ONCE inside the sandboxed reviewer iframe AND ONCE on `/p/:token`.
      await page.getByRole("button", { name: `More actions for ${longDocRef}` }).click();
      await page.getByRole("menuitem", { name: "Public preview" }).click();
      await page.getByRole("button", { name: "Save draft & run preflight" }).click();
      const previewIframe = page.frameLocator(`iframe[title="Visitor preview of ${longDocRef}"]`);
      await previewIframe.locator("details.pub-toc-mobile summary").click();
      const iframeTargetHeading = previewIframe.locator("#sec-分阶段方案");
      const iframeBeforeBox = await iframeTargetHeading.boundingBox();
      expect(iframeBeforeBox).not.toBeNull();
      await previewIframe.locator('details.pub-toc-mobile a[href="#sec-分阶段方案"]').click();
      await expect
        .poll(async () => {
          const afterBox = await iframeTargetHeading.boundingBox();
          return afterBox !== null && afterBox.y < (iframeBeforeBox?.y ?? 0) - 200;
        })
        .toBe(true);

      // Approve and publish, then visit `/p/:token` in a clean unauthenticated context and click a ToC link.
      const approvalBoxes = page.locator('section[aria-label*="Step 2 and 3"] input[type="checkbox"]');
      const checkboxCount = await approvalBoxes.count();
      for (let idx = 0; idx < checkboxCount; idx += 1) {
        await approvalBoxes.nth(idx).check();
      }
      await page.getByRole("button", { name: "Publish public preview" }).click();
      const publicUrlInput = page.getByRole("textbox", { name: "Public preview URL" });
      await publicUrlInput.waitFor();
      const publicUrl = await publicUrlInput.inputValue();

      const visitorContext = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1200, height: 800 } });
      try {
        const visitorPage = await visitorContext.newPage();
        await visitorPage.goto(publicUrl, { waitUntil: "networkidle" });
        const visitorHeading = visitorPage.locator("#sec-需要-marlow-拍板");
        const visitorBeforeY = (await visitorHeading.boundingBox())?.y ?? 0;
        await visitorPage.locator('aside.pub-toc-side a[href="#sec-需要-marlow-拍板"]').click();
        await expect
          .poll(async () => ((await visitorHeading.boundingBox())?.y ?? visitorBeforeY) < visitorBeforeY - 300)
          .toBe(true);
      } finally {
        await visitorContext.close();
      }
    } finally {
      await desktopContext.close();
    }

    // 4. Mobile 375x812: 2-tap ToC navigation (expand -> select), multi-column table cells not crushed to 1 char, zero overflow.
    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();
    try {
      await signIn(mPage);

      await mPage.goto(`${server.url}/#/d/${longDocRef}`, { waitUntil: "networkidle" });
      const topTocToggle = mPage.locator("nav.doc-toc-top").getByRole("button", { name: /^Contents/ });
      await topTocToggle.waitFor();
      const topTocBox = await topTocToggle.boundingBox();
      expect(topTocBox?.height).toBeGreaterThanOrEqual(28);
      expect(topTocBox?.height).toBeLessThanOrEqual(36);

      // Step 1: expand; Step 2: select "需要 @marlow 拍板".
      await topTocToggle.click();
      await mPage.locator("nav.doc-toc-top ol").getByRole("button", { name: "需要 @marlow 拍板" }).click();
      expect(await topTocToggle.getAttribute("aria-expanded")).toBe("false");
      expect((await topTocToggle.textContent()) ?? "").toContain("需要 @marlow 拍板");
      const mHeadingBox = await mPage.locator("#doc-sec-需要-marlow-拍板").boundingBox();
      expect(mHeadingBox).not.toBeNull();
      expect(mHeadingBox!.y).toBeGreaterThanOrEqual(36);
      expect(mHeadingBox!.y).toBeLessThanOrEqual(740);

      // Verify 4-column table cells maintain readable width (>= 130px) while page stays <= 375px.
      const minCellWidth = (await mPage.evaluate(
        `Math.min(...[...document.querySelectorAll('.doc-prose table th, .doc-prose table td')].map((el) => el.getBoundingClientRect().width))`,
      )) as number;
      expect(minCellWidth).toBeGreaterThanOrEqual(130);

      const mobileCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(mobileCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(mobileCheck.overflowingContainers).toEqual([]);
    } finally {
      await mobileContext.close();
    }
  }, 45_000);

  it("aligns the @ mention popup to 100% composer width at end-of-line, groups outsiders with row side-effect badges, and reaches an outsider past 20 members via keyboard (T-94)", async ({ web }) => {
    const { api: callApi, browser, database, server, signIn } = web;
    const memberHandles = Array.from({ length: 20 }, (_, index) => `t94-m${String(index + 1).padStart(2, "0")}`);
    const outsiderHandle = "t94-out";
    await database.db.transaction(async (tx) => {
      for (const handle of [...memberHandles, outsiderHandle]) {
        await createActor(tx, "agent", {
          handle,
          displayName: handle === outsiderHandle ? "Outsider Agent" : `Member ${handle.slice(-2)}`,
        });
      }
    });

    const publicChannel = "#t94-pub";
    const privateChannel = "#t94-priv";
    await callApi("POST", "/api/channels", {
      name: "t94-pub",
      private: false,
      members: memberHandles.map((handle) => `@${handle}`),
    });
    await callApi("POST", "/api/channels", {
      name: "t94-priv",
      private: true,
      members: [`@${memberHandles[0]}`],
    });
    const createdTask = await callApi<{ task: { ref: string } }>("POST", "/api/tasks", {
      title: "T-94 non-channel mention check",
      home: publicChannel,
    });
    const nonChannelTaskRef = createdTask.task.ref;

    // A. Desktop 1280x800 verification: end-of-line 100% width, 20 members + 1 outsider keyboard scroll & pick, private history badge, and Task neutrality.
    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    const page = await desktopContext.newPage();
    try {
      await signIn(page);

      await page.goto(`${server.url}/${hashForTarget(publicChannel)}`, { waitUntil: "networkidle" });
      const pubComposer = page.locator(`textarea[aria-label="Message ${publicChannel}"]`);
      await pubComposer.waitFor();
      await pubComposer.click();
      await pubComposer.type(
        "Writing a long sentence across the desktop composer so the caret stands near the right end of the line @t94-",
      );

      const listbox = page.locator('ul[role="listbox"][aria-label="Mention"]:not([hidden])');
      await listbox.waitFor();
      const composerBox = await page.locator("[data-composer-box]").boundingBox();
      const listboxBox = await listbox.boundingBox();
      expect(composerBox).not.toBeNull();
      expect(listboxBox).not.toBeNull();
      expect(Math.abs((listboxBox?.x ?? 0) - (composerBox?.x ?? -999))).toBeLessThanOrEqual(1);
      expect(Math.abs((listboxBox?.width ?? 0) - (composerBox?.width ?? -999))).toBeLessThanOrEqual(1);
      expect(listboxBox?.width ?? 0).toBeGreaterThan(700);

      expect(await listbox.locator('li[data-mention-section="joined"]').textContent()).toBe(`In ${publicChannel}`);
      expect(await listbox.locator('li[data-mention-section="outside"]').textContent()).toBe(`Not in ${publicChannel}`);
      const options = listbox.locator('li[role="option"]');
      expect(await options.count()).toBe(21);
      expect(await options.first().locator("[data-mention-side-effect]").count()).toBe(0);

      const outsiderOption = options.nth(20);
      expect(await outsiderOption.getAttribute("data-mention-outside")).toBe("true");
      expect(await outsiderOption.locator('[data-mention-side-effect="amber"]').textContent()).toBe("+ Adds to channel");

      // Navigate down through all 20 joined members to the 21st outsider option and confirm it scrolled into view.
      for (let step = 0; step < 20; step += 1) {
        await page.keyboard.press("ArrowDown");
      }
      expect(await outsiderOption.getAttribute("aria-selected")).toBe("true");
      const visibleInScroll = (await listbox.evaluate((listEl) => {
        const activeEl = listEl.querySelector('li[role="option"][aria-selected="true"]');
        if (activeEl === null) return false;
        const listRect = listEl.getBoundingClientRect();
        const itemRect = activeEl.getBoundingClientRect();
        return itemRect.top >= listRect.top - 1 && itemRect.bottom <= listRect.bottom + 1;
      })) as boolean;
      expect(visibleInScroll).toBe(true);

      await page.keyboard.press("Enter");
      expect(await pubComposer.inputValue()).toContain(`@${outsiderHandle} `);
      expect(await page.locator('p[data-mention-notice="amber"]').textContent()).toBe(
        `Sending this adds @${outsiderHandle} to ${publicChannel}.`,
      );

      // Private channel owner: outsider row states `+ Adds · full history` and pre-send notice warns about full history.
      await page.goto(`${server.url}/${hashForTarget(privateChannel)}`, { waitUntil: "networkidle" });
      const privComposer = page.locator(`textarea[aria-label="Message ${privateChannel}"]`);
      await privComposer.waitFor();
      await privComposer.click();
      await privComposer.type("@t94-out");
      await listbox.waitFor();
      expect(await listbox.locator('li[data-mention-section="outside"]').textContent()).toBe(`Not in ${privateChannel}`);
      expect(await listbox.locator('li[role="option"] [data-mention-side-effect="amber"]').textContent()).toBe(
        "+ Adds · full history",
      );
      await page.keyboard.press("Enter");
      expect(await page.locator('p[data-mention-notice="amber"]').textContent()).toBe(
        `Sending this adds @${outsiderHandle} to ${privateChannel}, where they can read its full history.`,
      );

      // Task workroom: 100%-width popup, zero channel headings/badges, and zero pre-send join notice.
      await page.goto(`${server.url}/${hashForTarget(nonChannelTaskRef)}`, { waitUntil: "networkidle" });
      const taskComposer = page.locator(`textarea[aria-label="Message ${nonChannelTaskRef}"]`);
      await taskComposer.waitFor();
      await taskComposer.click();
      await taskComposer.type("@t94-out");
      await listbox.waitFor();
      expect(await listbox.locator("li[data-mention-section]").count()).toBe(0);
      expect(await listbox.locator("li[data-mention-outside]").count()).toBe(0);
      expect(await listbox.locator("[data-mention-side-effect]").count()).toBe(0);
      await page.keyboard.press("Enter");
      expect(await page.locator("p[data-mention-notice]").count()).toBe(0);
    } finally {
      await desktopContext.close();
    }

    // B. Mobile 375x812 verification: end-of-line `@` aligns flush to 100% composer width with >=44px touch rows and zero horizontal overflow.
    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();
    try {
      await signIn(mPage);

      await mPage.goto(`${server.url}/${hashForTarget(publicChannel)}`, { waitUntil: "networkidle" });
      const mComposer = mPage.locator(`textarea[aria-label="Message ${publicChannel}"]`);
      await mComposer.waitFor();
      await mComposer.click();
      await mComposer.type("Typing to the end of a mobile line @t94-");

      const mListbox = mPage.locator('ul[role="listbox"][aria-label="Mention"]:not([hidden])');
      await mListbox.waitFor();
      const mComposerBox = await mPage.locator("[data-composer-box]").boundingBox();
      const mListboxBox = await mListbox.boundingBox();
      expect(Math.abs((mListboxBox?.x ?? 0) - (mComposerBox?.x ?? -999))).toBeLessThanOrEqual(1);
      expect(Math.abs((mListboxBox?.width ?? 0) - (mComposerBox?.width ?? -999))).toBeLessThanOrEqual(1);

      const firstOptionBox = await mListbox.locator('li[role="option"]').first().boundingBox();
      expect(firstOptionBox?.height ?? 0).toBeGreaterThanOrEqual(44);

      const mobileCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(mobileCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(mobileCheck.overflowingContainers).toEqual([]);
    } finally {
      await mobileContext.close();
    }
  }, 45_000);

  it("renders public/private channel icons and sr-only labels, 24px DM pixel avatars, keyboard-accessible sibling pins synced across desktop and mobile, and collapsible sections (T-97)", async ({ web }) => {
    const { api: callApi, browser, database, server, signIn, workspace } = web;
    const teammate = await database.db.transaction((tx) => createActor(tx, "human"));
    await callApi("POST", "/api/channels", {
      name: "vault-t97",
      private: true,
    });
    await callApi("POST", "/api/channels", {
      name: "lounge-t97",
      private: false,
      members: [teammate.handle],
    });
    const listedChannels = await callApi<{ channels: readonly { id: string; name: string | null }[] }>("GET", "/api/channels");
    const vaultId = listedChannels.channels.find((c) => c.name === "vault-t97")?.id ?? "";
    expect(vaultId).not.toBe("");

    // Teammate mentions owner in `#lounge-t97` so collapsing `Channels` summarizes the unread `@` mention.
    await callApi(
      "POST",
      "/api/conversations/%23lounge-t97/messages",
      { content: `Hey @${workspace.owner.handle}, check the lounge!` },
      teammate.token,
    );

    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await desktopContext.newPage();

    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();

    try {
      await signIn(page);
      const nav = page.locator('nav[aria-label="Conversations"]');
      await nav.waitFor();

      await page.goto(`${server.url}/#/c/vault-t97`, { waitUntil: "networkidle" });

      // 1. Public vs private channel icons & sr-only labels in sidebar and channel top header.
      const vaultLink = nav.locator('a[href="#/c/vault-t97"]');
      const loungeLink = nav.locator('a[href="#/c/lounge-t97"]');
      await vaultLink.waitFor();
      expect(await vaultLink.innerHTML()).toContain('data-pier-icon="lock"');
      expect(await vaultLink.textContent()).toContain("(private channel)");
      expect(await loungeLink.innerHTML()).toContain('data-pier-icon="hash"');
      expect(await loungeLink.textContent()).not.toContain("(private channel)");

      const mainHeader = page.locator("main header").first();
      expect(await mainHeader.locator("h1").textContent()).toBe("vault-t97 (private channel)");
      expect(await mainHeader.innerHTML()).toContain('data-pier-icon="lock"');
      expect(await mainHeader.getByText("private", { exact: true }).count()).toBe(0);

      // 2. Direct messages: 24px (size-6) Pixel Pier portraits (square agent, round human), no visible `agent` tag, sr-only `(agent)`.
      await nav.locator("button[data-dm-fold]").click(); // Read direct messages wait behind the fold row (T-693).
      const agentDmLink = nav.locator(`a[href="#/dm/${workspace.agent.handle}"]`);
      const humanDmLink = nav.locator(`a[href="#/dm/${teammate.handle}"]`);
      expect(await agentDmLink.locator("[data-portrait]").count()).toBe(1);
      expect((await agentDmLink.locator("[data-portrait]").boundingBox())?.width).toBe(24);
      expect(await agentDmLink.textContent()).toBe(`${workspace.agent.handle} (agent)`);
      expect(await humanDmLink.locator("[data-portrait]").count()).toBe(1);
      expect((await humanDmLink.locator("[data-portrait]").boundingBox())?.width).toBe(24);
      expect(await humanDmLink.textContent()).toBe(teammate.handle);

      // 3. Sibling pin control & keyboard pinning of the currently open channel: URL stays put and focus lands on moved row.
      const isSiblingControl = (await page.evaluate(
        `(() => {
          const btn = document.querySelector('[data-channel-pin="${vaultId}"]');
          const link = document.querySelector('nav[aria-label="Conversations"] a[href="#/c/vault-t97"]');
          return Boolean(btn && link && btn.parentElement === link.parentElement && !link.contains(btn));
        })()`,
      )) as boolean;
      expect(isSiblingControl).toBe(true);

      const pinVaultBtn = nav.locator(`[data-channel-pin="${vaultId}"]`);
      await pinVaultBtn.focus();
      await page.keyboard.press("Enter");

      await nav.locator('button[data-sidebar-section="pinned"]').waitFor();
      expect(new URL(page.url()).hash).toBe("#/c/vault-t97");
      expect(await nav.locator("#sidebar-section-pinned a[href=\"#/c/vault-t97\"]").count()).toBe(1);
      expect(await nav.locator("#sidebar-section-channels a[href=\"#/c/vault-t97\"]").count()).toBe(0);
      await expect
        .poll(async () => page.evaluate('document.activeElement?.getAttribute("aria-label") ?? ""'))
        .toBe("Unpin #vault-t97");

      // 4. Collapsing `Channels` leaves `Pinned` accessible and summarizes unreads + `@mention` on the folded header.
      const channelsToggle = nav.locator('button[data-sidebar-section="channels"]');
      await channelsToggle.click();
      expect(await channelsToggle.getAttribute("aria-expanded")).toBe("false");
      expect(await nav.locator("#sidebar-section-pinned a[href=\"#/c/vault-t97\"]").isVisible()).toBe(true);
      expect(await channelsToggle.textContent()).toContain("@");

      // Reload preserves both browser-local collapsed state and server-persisted `read_states.pinned_at`.
      await page.reload({ waitUntil: "networkidle" });
      await nav.waitFor();
      expect(await nav.locator('button[data-sidebar-section="channels"]').getAttribute("aria-expanded")).toBe("false");
      expect(await nav.locator("#sidebar-section-pinned a[href=\"#/c/vault-t97\"]").count()).toBe(1);

      // Unpinning the last pinned channel via keyboard while `Channels` is collapsed removes `Pinned` and lands focus on `Channels`.
      await nav.locator(`[data-channel-pin="${vaultId}"]`).focus();
      await page.keyboard.press("Enter");
      await expect.poll(async () => nav.locator('button[data-sidebar-section="pinned"]').count()).toBe(0);
      await expect
        .poll(async () => page.evaluate('document.activeElement?.getAttribute("data-sidebar-section") ?? ""'))
        .toBe("channels");

      // Re-expand `Channels` on desktop before testing mobile cross-device sync.
      await nav.locator('button[data-sidebar-section="channels"]').click();
      expect(await nav.locator('button[data-sidebar-section="channels"]').getAttribute("aria-expanded")).toBe("true");

      // 5. Mobile 375x812: pin and unpin from Channel Details (`>= 44px` touch target), zero overflow, live sync to desktop.
      await signIn(mPage);
      const mNav = mPage.locator('nav[aria-label="Conversations"]');

      await mPage.goto(`${server.url}/#/c/vault-t97`, { waitUntil: "networkidle" });
      await mPage.getByRole("button", { name: "Details", exact: true }).click();
      const detailsPinBtn = mPage.getByRole("button", { name: "Pin #vault-t97" });
      await detailsPinBtn.waitFor();
      const pinBox = await detailsPinBtn.boundingBox();
      expect(pinBox?.width).toBeGreaterThanOrEqual(24);
      expect(pinBox?.height).toBeGreaterThanOrEqual(24);
      expect(pinBox?.height).toBeLessThanOrEqual(32);
      await detailsPinBtn.click();
      await mPage.getByRole("button", { name: "Unpin #vault-t97" }).waitFor();

      // Desktop live-syncs the mobile pin over `/ws/web` (`channels:updated`).
      await expect.poll(async () => nav.locator("#sidebar-section-pinned a[href=\"#/c/vault-t97\"]").count()).toBe(1);

      await mPage.getByRole("button", { name: "Close channel details" }).click();
      await mPage.getByRole("link", { name: "Back to all conversations" }).click();
      await mNav.locator('button[data-sidebar-section="pinned"]').waitFor();
      expect(await mNav.locator("#sidebar-section-pinned a[href=\"#/c/vault-t97\"]").count()).toBe(1);
      expect(await mNav.locator("#sidebar-section-channels a[href=\"#/c/vault-t97\"]").count()).toBe(0);

      const mobilePinnedCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(mobilePinnedCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(mobilePinnedCheck.overflowingContainers).toEqual([]);

      // Unpin from Details on mobile and verify `Pinned` collapses away cleanly.
      await mNav.locator("#sidebar-section-pinned a[href=\"#/c/vault-t97\"]").click();
      await mPage.getByRole("button", { name: "Details", exact: true }).click();
      await mPage.getByRole("button", { name: "Unpin #vault-t97" }).click();
      await mPage.getByRole("button", { name: "Pin #vault-t97" }).waitFor();
      await mPage.getByRole("button", { name: "Close channel details" }).click();
      await mPage.getByRole("link", { name: "Back to all conversations" }).click();
      await expect.poll(async () => mNav.locator('button[data-sidebar-section="pinned"]').count()).toBe(0);
      expect(await mNav.locator("#sidebar-section-channels a[href=\"#/c/vault-t97\"]").count()).toBe(1);
    } finally {
      await desktopContext.close();
      await mobileContext.close();
    }
  }, 45_000);

  it("collapses and expands the right-hand Doc comments pane, promotes side ToC and wider prose at 1280px, preserves unseen needs_me while collapsed, and opens mobile comments on demand (T-106)", async ({ web }) => {
    const { api: callApi, browser, server, signIn, workspace } = web;
    const firstDoc = await callApi<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "T-106 Collapsible Comments Reading Layout",
      home: channel,
      content: [
        "# T-106 Collapsible Comments Reading Layout",
        "",
        "> Collapsing the right-hand Comments sidebar frees 320px for the side Table of Contents and wider prose.",
        "",
        "## Background and Reading Width",
        "",
        "Anchored paragraph for inline badge expansion check.",
        "",
        docFillerParagraphs("第一节"),
        "",
        "## Container Query ToC Promotion",
        "",
        docFillerParagraphs("第二节"),
        "",
        "## Unseen Comment Preservation",
        "",
        docFillerParagraphs("第三节"),
      ].join("\n"),
    });
    const firstRef = firstDoc.doc.ref;

    const anchored = await callApi<{ comment: { number: number } }>("POST", `/api/docs/${firstRef}/comments`, {
      quote: "Anchored paragraph for inline badge expansion check.",
      body: "Verify clicking the inline badge re-expands Comments.",
    });
    await callApi("POST", `/api/docs/${firstRef}/comments`, {
      body: "Whole-Doc review note on reading width.",
    });

    const secondDoc = await callApi<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "T-106 Unseen Direct Comment Doc",
      home: channel,
      content: "Paragraph awaiting owner sign-off.",
    });
    const secondRef = secondDoc.doc.ref;
    await callApi(
      "POST",
      `/api/docs/${secondRef}/comments`,
      { body: `@${workspace.owner.handle} please verify unseen cursor stays intact while collapsed.` },
      longDisplayAgent.token,
    );

    const desktopContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await desktopContext.newPage();
    try {
      await signIn(page);

      await page.goto(`${server.url}/${hashForDoc(firstRef)}`, { waitUntil: "networkidle" });
      const commentsAside = page.locator('aside[aria-label="Comments"]');
      await commentsAside.waitFor({ state: "visible" });

      const commentsToggle = page.locator("header").getByRole("button", { name: /^Comments\b/ });
      expect(await commentsToggle.getAttribute("aria-pressed")).toBe("true");

      // At 1280x800 with Comments open: compact top ToC is active and prose fits 640px.
      const beforeCollapse = (await page.evaluate(`(() => ({
        topDisplay: getComputedStyle(document.querySelector('.doc-toc-top')).display,
        sideDisplay: getComputedStyle(document.querySelector('.doc-toc-side')).display,
        proseWidth: document.querySelector('.doc-prose').getBoundingClientRect().width,
      }))()`)) as { topDisplay: string; sideDisplay: string; proseWidth: number };
      expect(beforeCollapse.topDisplay).toBe("block");
      expect(beforeCollapse.sideDisplay).toBe("none");

      // Type an unsent draft in the comment box before collapsing to ensure it survives collapse/expand on the same Doc.
      const newCommentField = page.locator('textarea[aria-label="New comment"]');
      await newCommentField.fill("Unsent comment kept across collapse");

      await commentsAside.getByRole("button", { name: "Hide comments" }).click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);
      expect(await commentsToggle.getAttribute("aria-pressed")).toBe("false");
      expect((await commentsToggle.textContent()) ?? "").toContain("2");
      expect(await page.evaluate(`localStorage.getItem("pier.docCommentsCollapsed")`)).toBe("1");
      expect(await page.evaluate(`document.activeElement?.getAttribute("aria-controls")`)).toBe("doc-comments");

      // At this same width, closing comments brings back the right-hand contents and widens the text.
      const afterCollapse = (await page.evaluate(`(() => ({
        topDisplay: getComputedStyle(document.querySelector('.doc-toc-top')).display,
        sideDisplay: getComputedStyle(document.querySelector('.doc-toc-side')).display,
        proseWidth: document.querySelector('.doc-prose').getBoundingClientRect().width,
      }))()`)) as { topDisplay: string; sideDisplay: string; proseWidth: number };
      expect(afterCollapse.topDisplay).toBe("none");
      expect(afterCollapse.sideDisplay).toBe("flex");
      expect(afterCollapse.proseWidth).toBeGreaterThan(beforeCollapse.proseWidth);
      expect(afterCollapse.proseWidth).toBeLessThanOrEqual(816);

      // Clicking the inline `[n]` badge in prose automatically expands Comments and highlights that comment card.
      await page.getByRole("button", { name: `Jump to comment ${anchored.comment.number}` }).click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(true);
      expect(await commentsToggle.getAttribute("aria-pressed")).toBe("true");
      expect(await newCommentField.inputValue()).toBe("Unsent comment kept across collapse");
      expect(await page.locator(`#doc-comment-${anchored.comment.number}`).getAttribute("data-doc-highlighted")).toBe(
        "true",
      );

      // Collapse again and reload `firstRef`: cold-starting while collapsed still renders inline `[n]` badges in prose.
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);
      await page.getByRole("button", { name: `Jump to comment ${anchored.comment.number}` }).waitFor();

      // Draft-only Doc cold-started & reloaded while collapsed still shows the amber draft count badge on `Comments`.
      const draftOnlyDoc = await callApi<{ doc: { ref: string } }>("POST", "/api/docs", {
        title: "T-106 Draft-Only Collapsed Reload Doc",
        home: channel,
        content: "Paragraph with an unpublished personal draft.",
      });
      await callApi("POST", `/api/docs/${draftOnlyDoc.doc.ref}/comments`, {
        quote: "unpublished personal draft",
        body: "Personal draft before reload.",
        draft: true,
      });
      await page.goto(`${server.url}/${hashForDoc(draftOnlyDoc.doc.ref)}`, { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector(`article[aria-label="Text of ${draftOnlyDoc.doc.ref}"]`);
      expect(await commentsAside.isVisible()).toBe(false);
      await expect.poll(async () => await commentsToggle.getAttribute("title")).toBe("Show comments (1 draft)");

      // Open `secondRef` (which has an unseen `@owner` comment) while collapsed, and enter Edit mode:
      // neither reading nor clicking Edit while Comments stays collapsed advances `docs.needs_me`.
      const inboxBeforeSecond = await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox");
      expect(inboxBeforeSecond.docs?.needs_me ?? 0).toBeGreaterThanOrEqual(1);

      await page.goto(`${server.url}/${hashForDoc(secondRef)}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`article[aria-label="Text of ${secondRef}"]`);
      expect(await commentsAside.isVisible()).toBe(false);
      expect((await commentsToggle.textContent()) ?? "").toContain("1");

      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.waitForSelector('.cm-content[contenteditable="true"]');
      expect(await commentsAside.isVisible()).toBe(false);
      const inboxDuringCollapsedEdit = await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox");
      expect(inboxDuringCollapsedEdit.docs?.needs_me).toBe(inboxBeforeSecond.docs?.needs_me);
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.waitForSelector(`article[aria-label="Text of ${secondRef}"]`);

      // Expanding Comments fetches `/comments` without peek, reveals the comment, and clears `docs.needs_me`.
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(true);
      await expect
        .poll(async () => (await commentsAside.textContent()) ?? "")
        .toContain("please verify unseen cursor stays intact while collapsed.");
      await expect
        .poll(async () => (await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me ?? 0)
        .toBeLessThan(inboxBeforeSecond.docs?.needs_me ?? 1);

      // Resolve `secondRef`'s thread so `open_comments === 0`, collapse Comments, and have colleague mention + immediately resolve:
      // `secondRef` shows `new`, whereas a second Doc with ONLY a Discussion chat mention and 0 comments shows no badge.
      await commentsAside.getByRole("button", { name: "Resolve" }).click();
      await expect.poll(async () => await commentsToggle.getAttribute("title")).toBe("Hide comments");
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);

      const quickResolved = await callApi<{ comment: { number: number } }>(
        "POST",
        `/api/docs/${secondRef}/comments`,
        { body: `@${workspace.owner.handle} mentioned and resolved while collapsed.` },
        longDisplayAgent.token,
      );
      await callApi(
        "PATCH",
        `/api/docs/${secondRef}/comments/${quickResolved.comment.number}`,
        { resolved: true },
        longDisplayAgent.token,
      );
      await expect.poll(async () => await commentsToggle.getAttribute("title")).toBe("Show comments (unread)");
      expect((await commentsToggle.textContent()) ?? "").toContain("new");

      const discussionOnlyDoc = await callApi<{ doc: { ref: string } }>("POST", "/api/docs", {
        title: "T-106 Discussion-Only Mention Doc",
        home: channel,
        content: "Zero Doc comments here.",
      });
      const discussionMention = await callApi<{ message: { conv_seq: number } }>(
        "POST",
        `/api/conversations/${encodeURIComponent(discussionOnlyDoc.doc.ref)}/messages`,
        { content: `@${workspace.owner.handle} Discussion chat only, not a Doc comment.` },
        longDisplayAgent.token,
      );
      await page.goto(`${server.url}/${hashForDoc(discussionOnlyDoc.doc.ref)}`, { waitUntil: "networkidle" });
      await page.waitForSelector(`article[aria-label="Text of ${discussionOnlyDoc.doc.ref}"]`);
      expect(await commentsToggle.getAttribute("title")).toBe("Show comments");
      expect((await commentsToggle.textContent())?.trim()).toBe("Comments");
      // The mention still needs the owner until its Discussion is read (T-578); read it so the counts below are the comments'.
      await callApi("POST", `/api/conversations/${encodeURIComponent(discussionOnlyDoc.doc.ref)}/read`, {
        up_to_seq: discussionMention.message.conv_seq,
      });

      // Delayed `seen` response race: hold one non-peek `/comments` response after the server processes it,
      // collapse immediately, have colleague mention + resolve (`new` badge, `needs_me === 1`), then release the old response:
      // the collapsed `peek` cache must NOT be overwritten by the stale `seen` response.
      await page.goto(`${server.url}/${hashForDoc(secondRef)}`, { waitUntil: "networkidle" });
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(true);
      await expect
        .poll(async () => (await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me ?? 0)
        .toBe(0);
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);

      let releaseDelayedSeen: (() => void) | undefined;
      let interceptedSeenCount = 0;
      const seenHeld = new Promise<void>((resolve) => {
        page.route(`**/api/docs/${secondRef}/comments`, async (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get("peek") === "true" || interceptedSeenCount > 0) {
            await route.continue();
            return;
          }
          interceptedSeenCount += 1;
          const upstream = await route.fetch();
          const heldBody = await upstream.body();
          const heldStatus = upstream.status();
          const heldHeaders = upstream.headers();
          resolve();
          await new Promise<void>((release) => {
            releaseDelayedSeen = release;
          });
          await route.fulfill({ status: heldStatus, headers: heldHeaders, body: heldBody });
        });
      });

      // Expand to start the non-peek GET, wait until the server processed it and response is held, then collapse immediately.
      await commentsToggle.click();
      await seenHeld;
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);

      const postSeenComment = await callApi<{ comment: { number: number } }>(
        "POST",
        `/api/docs/${secondRef}/comments`,
        { body: `@${workspace.owner.handle} arrived after delayed seen fetch.` },
        longDisplayAgent.token,
      );
      await callApi(
        "PATCH",
        `/api/docs/${secondRef}/comments/${postSeenComment.comment.number}`,
        { resolved: true },
        longDisplayAgent.token,
      );
      await expect.poll(async () => await commentsToggle.getAttribute("title")).toBe("Show comments (unread)");
      expect((await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me).toBe(1);

      // Release the stale `seen` response and confirm `new` badge stays intact!
      releaseDelayedSeen?.();
      await page.waitForTimeout(100);
      expect(await commentsToggle.getAttribute("title")).toBe("Show comments (unread)");
      expect((await commentsToggle.textContent()) ?? "").toContain("new");
      await page.unroute(`**/api/docs/${secondRef}/comments`);

      // Clear `secondRef`'s unseen comment by expanding Comments before testing cross-tab sync.
      await commentsToggle.click();
      await expect.poll(async () => await commentsAside.isVisible()).toBe(true);
      await expect
        .poll(async () => (await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me ?? 0)
        .toBe(0);

      // Cross-tab sync:
      // 1) Tab B sits on `#/docs` (DocPage unmounted) while Tab A collapses Comments; opening a Doc in Tab B starts collapsed and only peeks.
      // 2) While Tab B is in the background (`visibilityState = "hidden"`), expanding Comments in Tab A updates Tab B's preference
      //    without marking Tab B's Doc seen until Tab B becomes visible again (`visibilityState = "visible"`).
      const tabB = await desktopContext.newPage();
      try {
        await tabB.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
        await tabB.waitForSelector('input[aria-label="Search Docs"]');

        const crossTabDoc = await callApi<{ doc: { ref: string } }>("POST", "/api/docs", {
          title: "T-106 Cross-Tab Collapsed Preference Doc",
          home: channel,
          content: "Opened from Tab B after Tab A collapsed Comments.",
        });
        await callApi(
          "POST",
          `/api/docs/${crossTabDoc.doc.ref}/comments`,
          { body: `@${workspace.owner.handle} must remain unseen when Tab B opens collapsed or hidden.` },
          longDisplayAgent.token,
        );
        expect((await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me).toBe(1);

        // Tab A collapses Comments while Tab B is on `#/docs`.
        await commentsToggle.click();
        await expect.poll(async () => await commentsAside.isVisible()).toBe(false);

        const tabBCommentUrls: string[] = [];
        tabB.on("request", (req) => {
          if (req.method() === "GET" && req.url().includes(`/api/docs/${crossTabDoc.doc.ref}/comments`)) {
            tabBCommentUrls.push(req.url());
          }
        });

        await tabB.goto(`${server.url}/${hashForDoc(crossTabDoc.doc.ref)}`, { waitUntil: "networkidle" });
        await tabB.waitForSelector(`article[aria-label="Text of ${crossTabDoc.doc.ref}"]`);
        const tabBToggle = tabB.locator("header").getByRole("button", { name: /^Comments\b/ });
        expect(await tabBToggle.getAttribute("aria-pressed")).toBe("false");
        expect(await tabB.locator('aside[aria-label="Comments"]').isVisible()).toBe(false);
        expect(tabBCommentUrls.length).toBeGreaterThanOrEqual(1);
        expect(tabBCommentUrls.every((url) => url.endsWith("?peek=true"))).toBe(true);
        expect((await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me).toBe(1);

        // Simulate Tab B going into the background (`visibilityState = "hidden"`), then expand Comments in Tab A (`firstRef`).
        await page.goto(`${server.url}/${hashForDoc(firstRef)}`, { waitUntil: "networkidle" });
        await tabB.evaluate(`(() => {
          window.__t106Vis = "hidden";
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => window.__t106Vis,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        })()`);

        await commentsToggle.click();
        await expect.poll(async () => await commentsAside.isVisible()).toBe(true);
        await expect.poll(async () => await tabBToggle.getAttribute("aria-pressed")).toBe("true");
        await tabB.waitForTimeout(100);
        expect(tabBCommentUrls.every((url) => url.endsWith("?peek=true"))).toBe(true);
        expect((await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me).toBe(1);

        // Bring Tab B to the foreground (`visibilityState = "visible"`): now Tab B confirms seen and clears `docs.needs_me`.
        await tabB.evaluate(`(() => {
          window.__t106Vis = "visible";
          document.dispatchEvent(new Event("visibilitychange"));
        })()`);
        await expect
          .poll(async () => tabBCommentUrls.some((url) => !url.endsWith("?peek=true")))
          .toBe(true);
        await expect
          .poll(async () => (await callApi<{ docs?: { needs_me: number } }>("GET", "/api/inbox")).docs?.needs_me ?? 1)
          .toBe(0);

        // Collapse again before checking mobile viewport.
        await commentsToggle.click();
        await expect.poll(async () => await commentsAside.isVisible()).toBe(false);
      } finally {
        await tabB.close();
      }

      // Keep `pier.docCommentsCollapsed = "1"` and shrink viewport to mobile 375x812:
      // The phone opens its own panel without changing the wide layout preference.
      await page.setViewportSize({ width: 375, height: 812 });
      await expect.poll(async () => await commentsAside.isVisible()).toBe(false);
      await page.getByRole("button", { name: /^Comments/ }).click();
      await commentsAside.getByRole("button", { name: "Hide comments" }).waitFor();
      expect(await page.evaluate('localStorage.getItem("pier.docCommentsCollapsed")')).toBe("1");
      const mobileCheck = (await page.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(mobileCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(mobileCheck.overflowingContainers).toEqual([]);
    } finally {
      await desktopContext.close();
    }
  }, 45_000);

  it("shows PR release status on done Tasks, deduplicates the sidebar version PR count, and resets Board filters on Open in Board (T-109)", async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const unlistedSha118 = "b".repeat(40);
    const unlistedSha119 = "d".repeat(40);

    const makeDoneTask = async (
      title: string,
      mergedPrs: TaskMergedPrDto[],
      options: { readonly assigneeId?: string; readonly homeId?: string | null } = {},
    ): Promise<string> => {
      const [workroom] = await database.db
        .insert(schema.conversations)
        .values({
          kind: "task",
          parentConversationId: options.homeId === undefined ? workspace.channelId : options.homeId,
        })
        .returning({ id: schema.conversations.id });
      const [created] = await database.db
        .insert(schema.tasks)
        .values({
          workroomConversationId: workroom!.id,
          title,
          status: "done",
          result: { summary: "Merged." },
          mergedPrs,
          ...(options.assigneeId === undefined ? {} : { assigneeId: options.assigneeId }),
          createdBy: workspace.ownerId,
        })
        .returning({ number: schema.tasks.taskNumber });
      return `T-${created!.number}`;
    };

    // 1. Deployed PR (#72 is in TEST_RELEASE).
    const onServerRef = await makeDoneTask("T-109 deployed PR", [
      {
        repo: "rubycatco/pier",
        number: 72,
        url: "https://github.com/rubycatco/pier/pull/72",
        merge_commit: TEST_COMMIT,
      },
    ]);
    // 2 & 3. Two visible done Tasks sharing the same unlisted PR (#118) across different assignees/Homes -> 2 cards, 1 counted PR.
    const sharedRefA = await makeDoneTask(
      "T-109 unlisted shared A",
      [
        {
          repo: "rubycatco/pier",
          number: 118,
          url: "https://github.com/rubycatco/pier/pull/118",
          merge_commit: unlistedSha118,
        },
      ],
      { assigneeId: workspace.agentId, homeId: workspace.channelId },
    );
    const sharedRefB = await makeDoneTask(
      "T-109 unlisted shared B",
      [
        {
          repo: "RubyCatCo/Pier",
          number: 118,
          url: "https://github.com/rubycatco/pier/pull/118",
          merge_commit: unlistedSha118,
        },
      ],
      { assigneeId: workspace.ownerId, homeId: null },
    );
    // 4. Partial deployment (#70 on server + #119 not listed) + external repo PR (`rubycatco/web-fly#12`).
    const partialRef = await makeDoneTask("T-109 partial and external PRs", [
      {
        repo: "rubycatco/pier",
        number: 70,
        url: "https://github.com/rubycatco/pier/pull/70",
        merge_commit: TEST_PREVIOUS_COMMIT,
      },
      {
        repo: "rubycatco/pier",
        number: 119,
        url: "https://github.com/rubycatco/pier/pull/119",
        merge_commit: unlistedSha119,
      },
      {
        repo: "rubycatco/web-fly",
        number: 12,
        url: "https://github.com/rubycatco/web-fly/pull/12",
        merge_commit: "e".repeat(40),
      },
    ]);

    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await context.newPage();
    try {
      await signIn(page);

      // Board cards show exact PR release chips, and narrow Assignee + Home filters before opening ReleaseDialog.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /^Closed \d/ }).click(); // a folded tab from lg (T-420)
      const cardFor = (ref: string) => page.locator("li").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
      await expect.poll(async () => (await cardFor(onServerRef).textContent()) ?? "").toContain("#72 · On this server");
      await expect.poll(async () => (await cardFor(sharedRefA).textContent()) ?? "").toContain("#118 · Not listed in this build");
      await expect.poll(async () => (await cardFor(partialRef).textContent()) ?? "").toContain("1 not listed in this build");

      // Open the partial Task page and verify mixed per-PR annotations (external repo stays bare).
      await page.goto(`${server.url}/${hashForTarget(partialRef)}`, { waitUntil: "networkidle" });
      const taskOverview = page.locator(`section[aria-label="Task ${partialRef}"]`);
      await taskOverview.waitFor();
      const overviewText = (await taskOverview.textContent()) ?? "";
      // Its line of steps (T-918) names the one not listed; the others are listed or of a repository whose release is unknown.
      expect(overviewText).toContain("Merged rubycatco/pier#70 rubycatco/pier#119 rubycatco/web-fly#12");
      expect(overviewText).toContain("rubycatco/pier#119 not listed in this build");
      expect(overviewText).not.toContain("web-fly#12 not listed");

      // Apply non-default Board Assignee + Home filters so only `sharedRefA` matches right now.
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).click();
      await page.getByRole("option", { name: new RegExp(`^@${workspace.agent.handle}`) }).click();
      await page.getByRole("combobox", { name: "Filter Tasks by Home channel" }).click();
      await page.getByRole("option", { name: channel }).click();

      // Open sidebar account menu: version row reports 2 distinct unlisted PRs (#118 deduplicated + #119).
      const nav = page.locator('nav[aria-label="Conversations"]');
      await nav.getByRole("button", { name: new RegExp(`@${workspace.owner.handle}`) }).click();
      const versionItem = page.getByRole("menuitem", { name: /Changelog/ });
      await versionItem.waitFor();
      const versionItemText = (await versionItem.textContent()) ?? "";
      expect(versionItemText).toContain("Pier 0.0.0-5436f5f");
      expect(versionItemText).toContain("2 Task PRs not listed in this build");

      // Open ReleaseDialog and click "Open in Board": clears Assignee and Home filters so all 3 contributing cards explain the count of 2 PRs.
      await versionItem.click();
      const releaseDialog = page.getByRole("dialog", { name: "Pier 0.0.0-5436f5f" });
      await releaseDialog.waitFor();
      expect((await releaseDialog.textContent()) ?? "").toContain(
        "2 merged Task pull requests are not listed in this server build.",
      );
      await releaseDialog.getByRole("link", { name: "Open in Board" }).click();

      const quickFilter = page.locator("header").getByRole("button", { name: /^Merged but not in this build\b/ });
      await expect.poll(async () => await quickFilter.getAttribute("aria-pressed")).toBe("true");
      expect(await page.locator('section[aria-labelledby^="board-column-"]').count()).toBe(1);
      await expect.poll(async () => await cardFor(sharedRefA).count()).toBe(1);
      await expect.poll(async () => await cardFor(sharedRefB).count()).toBe(1);
      await expect.poll(async () => await cardFor(partialRef).count()).toBe(1);
      expect(await cardFor(onServerRef).count()).toBe(0);

      const desktopCheck = (await page.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(desktopCheck.docScrollWidth).toBeLessThanOrEqual(1280);
      expect(desktopCheck.overflowingContainers).toEqual([]);

      // Mobile 375x812 viewport check on the filtered Board.
      await page.setViewportSize({ width: 375, height: 812 });
      const mobileBoardCheck = (await page.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(mobileBoardCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(mobileBoardCheck.overflowingContainers).toEqual([]);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("lists participated threads, Tasks, and Docs in Activity (keeping read discussions reachable in 3 clicks and grading the sidebar badge per T-43) (T-112)", async ({ web }) => {
    const { api: callApi, browser, database, server, signIn, workspace } = web;
    // Clear pre-existing unread noise from earlier tests in this file so the Activity badge starts from a clean slate.
    await callApi("POST", "/api/inbox/read", { kind: "task" });
    await callApi("POST", "/api/inbox/read", { kind: "doc" });
    const beforeInbox = await callApi<{
      entries: { conversation: { kind: string; target: string } }[];
      board?: { needs_me: number };
    }>("GET", "/api/inbox");
    for (const item of beforeInbox.entries) {
      if (item.conversation.kind === "thread") {
        const pageData = await callApi<{ last_seq: number }>(
          "GET",
          `/api/conversations/${encodeURIComponent(item.conversation.target)}/messages?peek=true&limit=1`,
        );
        await callApi("POST", `/api/conversations/${encodeURIComponent(item.conversation.target)}/read`, {
          up_to_seq: pageData.last_seq,
        });
      }
    }
    const waitingBefore = await callApi<{ tasks: { ref: string; waiting_on: string | null }[] }>(
      "GET",
      "/api/tasks?waiting_for=me&limit=100",
    );
    for (const waitingTask of waitingBefore.tasks) {
      if (waitingTask.waiting_on === "approval") {
        await callApi("POST", `/api/tasks/${waitingTask.ref}/approve`, { note: "Cleared for T-112 check." });
      } else if (waitingTask.waiting_on === "answer") {
        await callApi("POST", `/api/tasks/${waitingTask.ref}/answer`, { answer: "Cleared for T-112 check." });
      }
    }

    const secondHuman = await database.db.transaction((tx) => createActor(tx, "human"));
    const actChannelName = "activity-t112";
    const actChannel = `#${actChannelName}`;
    await callApi("POST", "/api/channels", { name: actChannelName, private: false });
    await callApi("POST", `/api/channels/${actChannelName}/members`, {
      handles: [longDisplayAgent.handle, secondHuman.handle],
    });

    // 1. Yesterday's participated thread, already read (`unread === 0`).
    const readRoot = await callApi<{ message: { conv_seq: number } }>("POST", `/api/conversations/${encodeURIComponent(actChannel)}/messages`, {
      content: "昨日已读讨论：Sidebar 折叠与频道置顶回顾",
    });
    const readThread = `${actChannel}:${readRoot.message.conv_seq}`;
    const readReply = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(readThread)}/messages`,
      { content: "已确认并归档。" },
      secondHuman.token,
    );
    await callApi("POST", `/api/conversations/${encodeURIComponent(readThread)}/read`, {
      up_to_seq: readReply.message.conv_seq,
    });

    // 2. Public thread the owner merely browsed (not participated -> excluded from Activity).
    const browsedRoot = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(actChannel)}/messages`,
      { content: "仅路过浏览的公开讨论（不应进入我的 Activity）" },
      secondHuman.token,
    );
    const browsedThread = `${actChannel}:${browsedRoot.message.conv_seq}`;
    const browsedReply = await callApi<{ message: { conv_seq: number } }>(
      "POST",
      `/api/conversations/${encodeURIComponent(browsedThread)}/messages`,
      { content: "路过回复", force: true },
      longDisplayAgent.token,
    );
    await callApi("POST", `/api/conversations/${encodeURIComponent(browsedThread)}/read`, {
      up_to_seq: browsedReply.message.conv_seq,
    });

    // 3. Participated thread with 3 unread replies (`threads.unread = 3`).
    const unreadRoot = await callApi<{ message: { conv_seq: number } }>("POST", `/api/conversations/${encodeURIComponent(actChannel)}/messages`, {
      content: "左侧栏 Activity 方案讨论串",
    });
    const activeThread = `${actChannel}:${unreadRoot.message.conv_seq}`;
    for (const n of [1, 2, 3]) {
      await callApi(
        "POST",
        `/api/conversations/${encodeURIComponent(activeThread)}/messages`,
        { content: `第 ${n} 条新回复` },
        secondHuman.token,
      );
    }

    // 4. Task that both `@mentions` owner and waits for owner's approval (`board.needs_me = 1`).
    const createdTask = await callApi<{ task: { ref: string } }>("POST", "/api/tasks", {
      title: "T-112 审批发布预演",
      home: actChannel,
      assignee: longDisplayAgent.handle,
    });
    const approvalTaskRef = createdTask.task.ref;
    await callApi("PATCH", `/api/tasks/${approvalTaskRef}`, { status: "in_progress" }, longDisplayAgent.token);
    await callApi(
      "POST",
      `/api/conversations/${encodeURIComponent(approvalTaskRef)}/messages`,
      { content: `@${workspace.owner.handle} 请确认预演报告`, force: true },
      longDisplayAgent.token,
    );
    await callApi(
      "PATCH",
      `/api/tasks/${approvalTaskRef}`,
      {
        status: "waiting",
        waiting_on: "approval",
        waiting_for: workspace.owner.handle,
        waiting_note: "确认合并并发布预演版本？",
      },
      longDisplayAgent.token,
    );

    // 5. Participated Doc with an ordinary edit (`docs.needs_me = 0`, row `unread = 1`).
    const createdDoc = await callApi<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "T-112 左侧栏设计记录",
      home: actChannel,
      content: "第一版草稿。",
    });
    const editedDocRef = createdDoc.doc.ref;
    await callApi(
      "POST",
      `/api/docs/${editedDocRef}/edits`,
      { edits: [{ old_text: "第一版草稿。", new_text: "第二版定稿。" }] },
      longDisplayAgent.token,
    );

    const desktopContext = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const page = await desktopContext.newPage();
    try {
      await page.goto(`${server.url}/${hashForTarget(actChannel)}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      await page.waitForSelector('nav[aria-label="Conversations"]');

      const nav = page.locator('nav[aria-label="Conversations"]');
      expect(await nav.locator('button[data-sidebar-section="threads"]').count()).toBe(0);
      // The desktop sidebar has no Activity row (T-1206): what its badge summed shows on Threads, Board and Docs.
      expect(await nav.locator('a[href="#/activity"]').count()).toBe(0);
      const threadsNav = nav.locator('a[href="#/threads"]');
      const boardNav = nav.locator('a[href="#/board"]');
      const docsNav = nav.locator('a[href="#/docs"]');
      const openActivity = () => page.evaluate('location.hash = "#/activity"');

      // Worked example: 1 thread with 3 unread replies, 1 waiting/mentioned Task, 0 passive Doc edit.
      await expect.poll(async () => (await threadsNav.locator('[aria-label="1 unread"]').textContent())?.trim()).toBe("1");
      await expect.poll(async () => (await boardNav.locator('[aria-label="1 item needs your attention"]').textContent())?.trim()).toBe("1");
      expect(await docsNav.locator('[aria-label*="your attention"]').count()).toBe(0);

      // Open Activity (`#/activity`); opening the list fetches data without advancing read cursors, so the badges stay.
      await openActivity();
      await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
      await page.locator('section[data-activity-day="Today"]').first().waitFor();
      expect(await page.locator(`a[data-activity-target="${browsedThread}"]`).count()).toBe(0);
      // Only what is new or waits on the reader by default (T-547).
      expect(await page.locator(`a[data-activity-target="${readThread}"]`).count()).toBe(0);
      expect(await page.locator(`a[data-activity-target="${activeThread}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-activity-target="${approvalTaskRef}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-activity-target="${editedDocRef}"]`).count()).toBe(1);

      // Type & attention filters (`T-131`) narrow the stream without mutating read cursors, and `j`/`k` steps focus across visible rows.
      const filterGroup = page.getByRole("group", { name: "Filter activity by type" });
      const unreadToggle = page.getByRole("button", { name: /Unread & waiting/ });
      const desktopFilterGroupBox = await filterGroup.boundingBox();
      const desktopUnreadBox = await unreadToggle.boundingBox();
      expect(desktopFilterGroupBox).not.toBeNull();
      expect(desktopUnreadBox).not.toBeNull();
      expect(desktopFilterGroupBox!.height).toBeLessThanOrEqual(28);
      expect(Math.abs(desktopFilterGroupBox!.height - desktopUnreadBox!.height)).toBeLessThanOrEqual(1);

      await filterGroup.getByRole("button", { name: "Docs", exact: true }).click();
      expect(await page.locator(`a[data-activity-target="${editedDocRef}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-activity-target="${activeThread}"]`).count()).toBe(0);
      await filterGroup.getByRole("button", { name: "All", exact: true }).click();

      expect(await unreadToggle.getAttribute("aria-pressed")).toBe("true");
      await page.keyboard.press("j");
      expect(await page.evaluate("document.activeElement?.getAttribute('data-activity-target')")).toBeTruthy();
      const firstFocused = await page.evaluate("document.activeElement?.getAttribute('data-activity-target')");
      await page.keyboard.press("j");
      const secondFocused = await page.evaluate("document.activeElement?.getAttribute('data-activity-target')");
      expect(secondFocused).not.toBe(firstFocused);
      await page.keyboard.press("k");
      expect(await page.evaluate("document.activeElement?.getAttribute('data-activity-target')")).toBe(firstFocused);

      await unreadToggle.click();
      expect(await page.locator(`a[data-activity-target="${readThread}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-activity-target="${activeThread}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-activity-target="${approvalTaskRef}"]`).count()).toBe(1);
      expect(await page.locator(`a[data-activity-target="${editedDocRef}"]`).count()).toBe(1);

      const desktopCheck = (await page.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(desktopCheck.docScrollWidth).toBeLessThanOrEqual(1280);
      expect(desktopCheck.overflowingContainers).toEqual([]);

      // Return to yesterday's already-read thread from Activity (show read, the row).
      await page.locator(`a[data-activity-target="${readThread}"]`).click();
      await page.locator('section[aria-label^="Thread"]').getByText("已确认并归档。").waitFor();

      // Read the 3-reply unread thread, then open the waiting Task in Activity's right-hand TaskPane:
      // once messages are read, the Threads badge goes and Board keeps 1 until approval is decided.
      await openActivity();
      await page.locator(`a[data-activity-target="${activeThread}"]`).click();
      await page.locator('section[aria-label^="Thread"]').getByText("第 3 条新回复").waitFor();
      await expect.poll(async () => await threadsNav.locator('[aria-label*="unread"]').count()).toBe(0);
      expect((await boardNav.locator('[aria-label*="your attention"]').textContent())?.trim()).toBe("1");

      await openActivity();
      await page.locator(`a[data-activity-target="${approvalTaskRef}"]`).click();
      const taskPane = page.locator(`section[aria-label="Task ${approvalTaskRef}"]`);
      await taskPane.waitFor();
      await taskPane.getByRole("button", { name: "Approve…" }).first().click();
      await taskPane.getByRole("button", { name: "Approve", exact: true }).click();

      // Once approved, the Board badge hides completely, while the Doc row inside Activity still shows its unread edit count `1`.
      await expect.poll(async () => await boardNav.locator('[aria-label*="your attention"]').count()).toBe(0);
      const docRow = page.locator(`a[data-activity-target="${editedDocRef}"]`);
      expect((await docRow.locator('[aria-label*="unread"]').textContent())?.trim()).toBe("1");

      await page.keyboard.press("Escape");
      await taskPane.waitFor({ state: "detached" });

      // Filtering to unread threads now renders the tailored empty state with a one-click way to what was read.
      await page.getByRole("group", { name: "Filter activity by type" }).getByRole("button", { name: "Threads", exact: true }).click();
      // Showing what was read lasts while the page stays open; switch back to only what is new.
      const unreadOnly = page.getByRole("button", { name: /Unread & waiting/ });
      expect(await unreadOnly.getAttribute("aria-pressed")).toBe("false");
      await unreadOnly.click();
      await page.getByText("No unread threads.").waitFor();
      await page.getByRole("button", { name: "Show read" }).click();
      expect(await page.locator(`a[data-activity-target="${readThread}"]`).count()).toBe(1);
    } finally {
      await desktopContext.close();
    }

    // Mobile 375x812: Activity (by address since its tab became Threads, T-1207) -> `Unread & waiting` off -> yesterday's already-read discussion, zero horizontal overflow.
    const mobileContext = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await mobileContext.newPage();
    try {
      await signIn(mPage);

      await mPage.evaluate('location.hash = "#/activity"');
      await mPage.getByRole("heading", { name: "Activity", exact: true }).waitFor();
      const mFilterGroup = mPage.getByRole("group", { name: "Filter activity by type" });
      const mFilterAll = mFilterGroup.getByRole("button", { name: "All", exact: true });
      const mUnreadBtn = mPage.getByRole("button", { name: /Unread & waiting/ });
      const mFilterGroupBox = await mFilterGroup.boundingBox();
      const mFilterAllBox = await mFilterAll.boundingBox();
      const mUnreadBtnBox = await mUnreadBtn.boundingBox();
      expect(mFilterGroupBox).not.toBeNull();
      expect(mFilterAllBox).not.toBeNull();
      expect(mUnreadBtnBox).not.toBeNull();
      expect(mFilterAllBox!.height).toBeLessThanOrEqual(24);
      expect(mFilterGroupBox!.height).toBeLessThanOrEqual(28);
      expect(Math.abs(mFilterGroupBox!.height - mUnreadBtnBox!.height)).toBeLessThanOrEqual(1);
      const mReadRow = mPage.locator(`a[data-activity-target="${readThread}"]`);
      await mUnreadBtn.tap();
      await mReadRow.waitFor();
      expect((await mReadRow.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      const mCheck = (await mPage.evaluate(INSPECT_VIEWPORT_SCRIPT)) as ViewportCheckResult;
      expect(mCheck.docScrollWidth).toBeLessThanOrEqual(375);
      expect(mCheck.overflowingContainers).toEqual([]);

      await mReadRow.click();
      await mPage.locator('section[aria-label^="Thread"]').getByText("已确认并归档。").waitFor();
    } finally {
      await mobileContext.close();
    }
  }, 60_000);
});
