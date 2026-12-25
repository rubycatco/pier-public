/**
 * Verifies P3 web request slimming in WebKit (T-1747):
 * 1. Opening a channel page on desktop loads `GET /api/docs?pinned=true` for pinned Docs and never
 *    requests the full `GET /api/docs` list or `GET /api/tasks?...undeployed=true`, nor mounts `MobileBottomNav`.
 * 2. Live `task:updated` and `doc:updated` events on desktop keep full `/api/docs` and `undeployed` quiet.
 * 3. Opening a Task with `outcome=D-n` beside a channel avoids full `/api/docs` (0 Doc fetches when pinned,
 *    single `GET /api/docs/:ref` when unpinned), and opening `#/d/D-n` directly pins/unpins without full `/api/docs`.
 * 4. Desktop fetches `undeployed` only on demand (opening the account menu or `ReleaseDialog`), and stops
 *    refreshing it once closed; mobile still mounts `MobileBottomNav`, shows the undeployed dot on `More`,
 *    and avoids full `/api/docs`.
 * 5. Visiting `#/docs` after `#/c/<channel>` fetches full `/api/docs` with `status_line` intact.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import { insertTask } from "../packages/server/src/db/testing.ts";
import type { RuntimeRelease } from "../packages/server/src/release.ts";
import type { DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTests } from "./web/harness.ts";

const REPO = "example/pier";
const BUILD_COMMIT = "a".repeat(40);
const PREVIOUS_COMMIT = "b".repeat(40);
const UNDEPLOYED_COMMIT = "c".repeat(40);

const TEST_RELEASE: RuntimeRelease = {
  build: {
    version: `0.0.0-${BUILD_COMMIT.slice(0, 7)}`,
    commit: BUILD_COMMIT,
    built_at: "2026-12-23T08:00:00.000Z",
  },
  repo: REPO,
  previous_commit: PREVIOUS_COMMIT,
  added_pr_count: 1,
  checkpoints: { [PREVIOUS_COMMIT]: 0 },
  pull_requests: [{ number: 10, commit: BUILD_COMMIT, notes: [{ text: "Keep sidebar reads light." }] }],
};

const it = webTests({ release: TEST_RELEASE, ownPier: true });

interface RecordedApiRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
}

function recordApiRequests(page: Page): RecordedApiRequest[] {
  const seen: RecordedApiRequest[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return;
    seen.push({ method: request.method(), pathname: url.pathname, search: url.search });
  });
  return seen;
}

const isFullDocsList = (req: RecordedApiRequest): boolean =>
  req.method === "GET" && req.pathname === "/api/docs" && new URLSearchParams(req.search).get("pinned") !== "true";

const isPinnedDocsList = (req: RecordedApiRequest): boolean =>
  req.method === "GET" && req.pathname === "/api/docs" && new URLSearchParams(req.search).get("pinned") === "true";

const isUndeployedTasks = (req: RecordedApiRequest): boolean =>
  req.method === "GET" && req.pathname === "/api/tasks" && new URLSearchParams(req.search).get("undeployed") === "true";

describeWeb("Sidebar and release request budget in WebKit (T-1747)", () => {
  it("avoids global full /api/docs and undeployed task fetches on desktop while preserving pins, tooltips, on-demand release info, and mobile More dot", { timeout: 120_000 }, async ({
    web: { api, browser, database, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const pinnedDoc = (
      await api<DocResponse>("POST", "/api/docs", {
        title: "Pinned harbour guide",
        home: channel,
        content: "# Pinned harbour guide\n\n> Status: Ready for winter tides\n\nBody text.",
      })
    ).doc;
    const unpinnedDoc = (
      await api<DocResponse>("POST", "/api/docs", {
        title: "Unpinned design notes",
        home: channel,
        content: "# Unpinned design notes\n\n> Status: Draft in progress\n\nMore text.",
      })
    ).doc;
    await api("POST", `/api/conversations/${encodeURIComponent(pinnedDoc.conversation_id)}/pin`, { pinned: true });

    const pinnedOutcomeTask = (
      await api<TaskResponse>("POST", "/api/tasks", {
        title: "Task under pinned Doc",
        home: channel,
        labels: { outcome: pinnedDoc.ref },
      })
    ).task;
    const unpinnedOutcomeTask = (
      await api<TaskResponse>("POST", "/api/tasks", {
        title: "Task under unpinned Doc",
        home: channel,
        labels: { outcome: unpinnedDoc.ref },
      })
    ).task;

    // Seed one done Task whose merged PR is not in TEST_RELEASE so undeployedSummary is non-null.
    await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, {
        homeId: workspace.channelId,
        title: "Merged PR awaiting deploy",
        status: "done",
        mergedPrs: [{ repo: REPO, number: 99, url: `https://github.com/${REPO}/pull/99`, merge_commit: UNDEPLOYED_COMMIT }],
      }),
    );

    // --- 1. Desktop cold open of channel page ---
    const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const dPage = await desktopContext.newPage();
    const dRequests = recordApiRequests(dPage);
    try {
      await signIn(dPage);
      await dPage.locator(`textarea[aria-label="Message ${channel}"]`).waitFor();
      const dNav = dPage.locator('nav[aria-label="Conversations"]');
      await dNav.locator(`a[href="#/d/${pinnedDoc.ref}"]`).waitFor();

      expect(await dPage.locator("[data-mobile-bottom-nav]").count()).toBe(0);
      expect(dRequests.some(isPinnedDocsList)).toBe(true);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);
      expect(dRequests.filter(isUndeployedTasks)).toEqual([]);

      // Live task:updated and doc:updated events on desktop channel keep full /api/docs and undeployed quiet.
      dRequests.length = 0;
      await api("PATCH", `/api/tasks/${pinnedOutcomeTask.ref}`, { title: "Task under pinned Doc (updated)" });
      await api("POST", `/api/docs/${unpinnedDoc.ref}/edits`, {
        edits: [{ old_text: "More text.", new_text: "More text updated." }],
      });
      await expect.poll(() => dRequests.some(isPinnedDocsList)).toBe(true);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);
      expect(dRequests.filter(isUndeployedTasks)).toEqual([]);

      // Opening a Task with a pinned outcome Doc beside the channel issues 0 extra Doc fetches and keeps its tooltip.
      dRequests.length = 0;
      await dPage.evaluate(`location.hash = "#/c/${workspace.channelName}?task=${pinnedOutcomeTask.ref}"`);
      const pinnedLabelLink = dPage.locator(`[data-task-labels="${pinnedOutcomeTask.ref}"]`).getByRole("link", { name: pinnedDoc.ref, exact: true });
      await pinnedLabelLink.waitFor();
      await expect.poll(() => pinnedLabelLink.getAttribute("title")).toBe(`${pinnedDoc.ref} Pinned harbour guide`);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);
      expect(dRequests.filter((r) => r.method === "GET" && r.pathname === `/api/docs/${pinnedDoc.ref}`)).toEqual([]);

      // Opening a Task with an unpinned outcome Doc fetches only that single Doc, never full /api/docs.
      dRequests.length = 0;
      await dPage.evaluate(`location.hash = "#/c/${workspace.channelName}?task=${unpinnedOutcomeTask.ref}"`);
      const unpinnedLabelLink = dPage.locator(`[data-task-labels="${unpinnedOutcomeTask.ref}"]`).getByRole("link", { name: unpinnedDoc.ref, exact: true });
      await unpinnedLabelLink.waitFor();
      await expect.poll(() => unpinnedLabelLink.getAttribute("title")).toBe(`${unpinnedDoc.ref} Unpinned design notes`);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);
      expect(dRequests.some((r) => r.method === "GET" && r.pathname === `/api/docs/${unpinnedDoc.ref}`)).toBe(true);

      // Opening a Doc directly and pinning/unpinning it updates the sidebar immediately without full /api/docs.
      dRequests.length = 0;
      await dPage.evaluate(`location.hash = "#/d/${unpinnedDoc.ref}"`);
      await dPage.getByRole("heading", { name: "Unpinned design notes", exact: true }).waitFor();
      expect(dRequests.filter(isFullDocsList)).toEqual([]);
      await dPage.locator("main").getByRole("button", { name: `Pin ${unpinnedDoc.ref}` }).click();
      await dNav.locator(`a[href="#/d/${unpinnedDoc.ref}"]`).waitFor();
      expect(dRequests.filter(isFullDocsList)).toEqual([]);

      // Reordering Pinned items via keyboard shortcut refreshes pinned Docs, never full /api/docs.
      dRequests.length = 0;
      const pinnedSection = dNav.locator('ul[data-sortable-section="pinned"]');
      const unpinnedRow = pinnedSection.locator(`a[href="#/d/${unpinnedDoc.ref}"]`);
      await unpinnedRow.focus();
      await dPage.keyboard.press("ControlOrMeta+Shift+ArrowUp");
      await expect.poll(() => dRequests.some(isPinnedDocsList)).toBe(true);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);

      await dNav.locator(`li:has(a[href="#/d/${unpinnedDoc.ref}"])`).hover();
      await dNav.getByRole("button", { name: `Unpin ${unpinnedDoc.ref}` }).click();
      await expect.poll(() => dNav.locator(`a[href="#/d/${unpinnedDoc.ref}"]`).count()).toBe(0);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);

      // Desktop fetches undeployed only when the account menu opens, and stops refreshing it after menu + dialog close.
      expect(dRequests.filter(isUndeployedTasks)).toEqual([]);
      await dNav.getByRole("button", { name: new RegExp(`@${workspace.owner.handle}`) }).click();
      const versionItem = dPage.getByRole("menuitem", { name: /Changelog/ });
      await versionItem.waitFor();
      await expect.poll(async () => (await versionItem.textContent()) ?? "").toContain("1 Task PR not live yet");
      expect(dRequests.some(isUndeployedTasks)).toBe(true);

      await versionItem.click();
      const releaseDialog = dPage.getByRole("dialog", { name: /Pier 0\.0\.0-/ });
      await releaseDialog.waitFor();
      expect((await releaseDialog.textContent()) ?? "").toContain("1 merged Task pull request is not live yet.");
      await dPage.keyboard.press("Escape");
      await releaseDialog.waitFor({ state: "detached" });

      // Once account menu and ReleaseDialog are closed, task:updated must not refetch undeployed on desktop.
      dRequests.length = 0;
      await api("PATCH", `/api/tasks/${unpinnedOutcomeTask.ref}`, { title: "Task under unpinned Doc (after close)" });
      await expect.poll(() => dRequests.some((r) => r.method === "GET" && r.pathname === "/api/inbox")).toBe(true);
      expect(dRequests.filter(isUndeployedTasks)).toEqual([]);

      // Navigating to #/docs fetches full /api/docs and shows status_line (pinned cache never clobbered it).
      dRequests.length = 0;
      await dNav.locator('a[href="#/docs"]').click();
      await dPage.getByRole("heading", { name: "Docs", exact: true }).waitFor();
      await dPage.locator(`[data-doc-row="${pinnedDoc.ref}"]`).getByText("Ready for winter tides").waitFor();
      expect(dRequests.some(isFullDocsList)).toBe(true);

      // Leaving #/docs and renaming an unpinned outcome Doc invalidates the inactive full list;
      // opening its Task refreshes via single GET /api/docs/:ref (never full /api/docs) and shows the new title.
      await dPage.evaluate(`location.hash = "#/c/${workspace.channelName}"`);
      await dPage.locator(`textarea[aria-label="Message ${channel}"]`).waitFor();
      dRequests.length = 0;
      await api("PATCH", `/api/docs/${unpinnedDoc.ref}`, { title: "Renamed design notes" });
      await expect.poll(() => dRequests.some(isPinnedDocsList)).toBe(true);
      await dPage.evaluate(`location.hash = "#/c/${workspace.channelName}?task=${unpinnedOutcomeTask.ref}"`);
      const renamedLink = dPage.locator(`[data-task-labels="${unpinnedOutcomeTask.ref}"]`).getByRole("link", { name: unpinnedDoc.ref, exact: true });
      await expect.poll(() => renamedLink.getAttribute("title")).toBe(`${unpinnedDoc.ref} Renamed design notes`);
      expect(dRequests.filter(isFullDocsList)).toEqual([]);
    } finally {
      await desktopContext.close();
    }

    // --- 2. Mobile viewport: MobileBottomNav mounts, shows More undeployed dot, and skips full /api/docs ---
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });
    const mPage = await mobileContext.newPage();
    const mRequests = recordApiRequests(mPage);
    try {
      await signIn(mPage);
      const bottomNav = mPage.locator("[data-mobile-bottom-nav]");
      await bottomNav.waitFor();
      // Idle & live on mobile: undeployed dot appears on More and pinned Docs load without full /api/docs.
      await expect.poll(() => bottomNav.locator('[data-mobile-nav="more"] span.rounded-full').count()).toBe(1);
      expect(mRequests.some(isPinnedDocsList)).toBe(true);
      expect(mRequests.some(isUndeployedTasks)).toBe(true);
      expect(mRequests.filter(isFullDocsList)).toEqual([]);

      // Mobile conversation list still renders pinned Doc from lightweight pinned query.
      await bottomNav.locator('a[data-mobile-nav="channels"]').click();
      await mPage.locator(`nav[aria-label="Conversations"] a[href="#/d/${pinnedDoc.ref}"]`).waitFor();
      expect(mRequests.filter(isFullDocsList)).toEqual([]);
    } finally {
      await mobileContext.close();
    }
  });
});
