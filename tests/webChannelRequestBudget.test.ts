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
 * 6. A Task that changes is read alone and put into the lists the page holds, a message has no list of Tasks or wakes
 *    read, and a hidden tab reads only what its badge needs until it is back in view (T-2122).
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

const isTasks = (req: RecordedApiRequest): boolean => req.method === "GET" && req.pathname === "/api/tasks";
const isInbox = (req: RecordedApiRequest): boolean => req.method === "GET" && req.pathname === "/api/inbox";
/** What was asked for, by its query: each once. */
const queriesOf = (requests: readonly RecordedApiRequest[]): string[] => [...new Set(requests.map((req) => decodeURIComponent(req.search)))].toSorted();

/** The query that reads one Task's row. */
const rowOf = (ref: string): string => `?status=all&ref=${ref}&limit=200`;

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

  it("reads a changed Task alone, and in a hidden tab only what the badge needs", { timeout: 60_000 }, async ({ web: { api, browser, signIn, workspace } }) => {
    const channel = `#${workspace.channelName}`;
    const make = async (title: string) => (await api<TaskResponse>("POST", "/api/tasks", { title, home: channel, assignee: workspace.agent.handle })).task;
    const [first, second] = [await make("Paint the boats"), await make("Mend the nets")];
    await api("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: `Next: ${first.ref} and ${second.ref}.` });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const requests = recordApiRequests(page);
    const mark = (ref: string) => page.locator(`main .markdown [data-pier-ref^="${ref}"] [data-ref-mark]`).first().getAttribute("data-ref-mark");
    const hide = (hidden: boolean) =>
      page.evaluate(
        hidden
          ? 'Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }); document.dispatchEvent(new Event("visibilitychange"))'
          : 'delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"))',
      );
    /** What was asked for since the last time, once nothing more is. */
    const asked = async (): Promise<RecordedApiRequest[]> => {
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(500);
      return requests.splice(0);
    };
    const ask = async (ref: string, note: string) => {
      await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" });
      await api("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: note });
    };
    try {
      await signIn(page);
      await page.locator(`main .markdown [data-pier-ref^="${first.ref}"]`).first().waitFor();
      await asked();

      // Closed, it leaves the list of open ones and shows as such; asked about it, the reader has it waiting on them.
      await api("PATCH", `/api/tasks/${first.ref}`, { status: "canceled" });
      await expect.poll(() => mark(first.ref)).toBe("canceled");
      await ask(second.ref, "With which thread?");
      await expect.poll(() => mark(second.ref)).toBe("you");
      await expect.poll(() => page.title()).toBe("(1) Pier");
      const inView = await asked();
      expect(queriesOf(inView.filter(isTasks))).toEqual([first.ref, second.ref].map(rowOf).toSorted());
      // The mark of a Task under way needs the wakes, which are read once for it and not with each change.
      expect(inView.filter((req) => req.pathname === "/api/wakes").length).toBeLessThanOrEqual(1);

      // A message is no change to a Task or a wake. The page asks only which Tasks were made from it.
      await api("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Fair wind today." });
      await page.getByText("Fair wind today.").first().waitFor();
      const said = await asked();
      expect(queriesOf(said.filter(isTasks)).filter((query) => !query.includes("&origin_message_id="))).toEqual([]);
      expect(said.filter((req) => req.pathname === "/api/wakes")).toEqual([]);

      // Hidden, it asks for nothing until something changes, and its title still counts what waits on the reader.
      await hide(true);
      expect(await asked()).toEqual([]);
      await api("PATCH", `/api/tasks/${first.ref}`, { status: "todo" });
      await ask(first.ref, "In which colour?");
      await expect.poll(() => page.title()).toBe("(2) Pier");
      const hidden = await asked();
      expect(hidden.filter(isTasks)).toEqual([]);
      expect(queriesOf(hidden.filter(isInbox))).toEqual(["?needs_me=true"]);
      expect(await mark(first.ref)).toBe("canceled");

      // Back in view, it reads what it was told of meanwhile and the inbox, and all open Tasks once: an agent's run
      // changed too, and a hidden tab does not read whose.
      await hide(false);
      await expect.poll(() => mark(first.ref)).toBe("you");
      const back = await asked();
      expect(back.filter(isTasks).map((req) => decodeURIComponent(req.search)).toSorted()).toEqual([rowOf(first.ref), "?status=backlog,todo,in_progress,waiting&limit=200"]);
      expect(back.filter((req) => isInbox(req) && req.search === "")).toHaveLength(1);
      expect(await page.title()).toBe("(2) Pier");

      // Hidden again: a small read that fails leaves the page as it is, and the next change asks again.
      let refusal: number | undefined = 503;
      await page.route(/\/api\/inbox\?needs_me=true$/, (route) =>
        refusal === undefined ? route.continue() : route.fulfill({ status: refusal, json: { error: { code: "INVALID_REQUEST", message: "Not this one." } } }),
      );
      await page.evaluate("window.stayed = true");
      await hide(true);
      await api("PATCH", `/api/tasks/${second.ref}`, { status: "canceled" });
      expect([queriesOf((await asked()).filter(isInbox)), await page.title()]).toEqual([["?needs_me=true"], "(2) Pier"]);
      refusal = undefined;
      await api("PATCH", `/api/tasks/${first.ref}`, { status: "canceled" });
      await expect.poll(() => page.title()).toBe("Pier");
      await asked();

      // A server that does not know the small read is asked for the full lists instead, as before it.
      refusal = 400;
      await api("PATCH", `/api/tasks/${first.ref}`, { status: "todo" });
      await ask(first.ref, "Which boat first?");
      await expect.poll(() => page.title()).toBe("(1) Pier");
      expect([queriesOf((await asked()).filter(isInbox)), await page.evaluate("window.stayed")]).toEqual([["", "?needs_me=true"], true]);
    } finally {
      await context.close();
    }
  });
});
