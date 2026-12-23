import { expect } from "vitest";

import { insertTask } from "../packages/server/src/db/testing.ts";
import { announceRelease } from "../packages/server/src/tasks/announceRelease.ts";
import { tellDeployment } from "../packages/server/src/tasks/releaseWatch.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** A merged pull request of a Task, and a deployment of another repository that went live with some (T-1305). */
const merged = (repo: string, number: number) => ({ number, repo, merge_commit: "a".repeat(40), url: `https://github.com/${repo}/pull/${number}` });
const deployment = (id: number, commit: string, tasks: { task_id: string; prs: number[] }[]) => ({ id, commit, liveAt: new Date(), prs: new Map<string, boolean>(), tasks });

const middle = (box: { x: number; width: number }) => box.x + box.width / 2;

describeWeb("Channel release announcements", () => {
  it("folds builds up to the unread divider and opens each build’s Tasks separately on a phone", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { channelId, ownerId, channelName } = workspace;
    const path = `/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`;
    for (let i = 0; i < 14; i++) {
      await api("POST", path, { content: `Please check the screenshots on a phone. This is revision ${i}.` });
    }

    const repo = "example/pier";
    const merge = "a".repeat(40);
    const title = `改进手机上的讨论串和任务卡片 ${"x".repeat(240)}`;
    const task = await database.db.transaction((tx) => insertTask(tx, ownerId, {
      homeId: channelId,
      title,
      status: "done",
      mergedPrs: [1, 2].map((number) => ({ number, repo, merge_commit: merge, url: `https://github.com/${repo}/pull/${number}` })),
    }));
    const another = await database.db.transaction((tx) => insertTask(tx, ownerId, {
      homeId: channelId,
      title: "Keep the conversation open",
      status: "done",
      mergedPrs: [{ number: 4, repo, merge_commit: merge, url: `https://github.com/${repo}/pull/4` }],
    }));
    // Put both Tasks outside the Board's window of recently closed Tasks.
    await database.db.transaction(async (tx) => {
      for (let i = 0; i < 30; i++) await insertTask(tx, ownerId, { status: "done" });
    });
    const announce = (commit: string, version?: string) => announceRelease(database.db, {
      build: { commit, built_at: new Date().toISOString(), ...(version === undefined ? {} : { version }) },
      repo,
      previous_commit: null,
      added_pr_count: 13,
      checkpoints: {},
      pull_requests: Array.from({ length: 13 }, (_, i) => ({ number: i + 1, commit: merge, notes: [] })),
    }, { wakeDepthLimit: 4 });
    // A tagged build has the longest label a row must fit (T-616).
    await announce("b".repeat(40), "v1.4.0-rc.1");
    await announce("c".repeat(40));
    await api("GET", path);

    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const login = await context.newPage();
      await signIn(login);
      await login.close();
      await announce("d".repeat(40));
      const page = await context.newPage();
      const lookups: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        const refs = url.searchParams.get("ref");
        if (url.pathname === "/api/tasks" && refs) lookups.push(refs);
      });
      // Older builds show a date as well as the time.
      await page.clock.setFixedTime(new Date(Date.now() + 86_400_000));
      await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
      const releases = page.locator("ol > li[data-release]");
      await releases.last().waitFor();
      const group = page.locator("ol > li[data-release-group]").getByRole("button", { name: /2 releases/ });
      expect(await group.getAttribute("aria-expanded")).toBe("false");
      expect(await group.locator("time").count()).toBe(2);
      expect(await releases.count()).toBe(1);
      expect(await page.locator('ol > li:has([data-new-divider]) + li[data-release]').allInnerTexts()).toEqual([expect.stringContaining("ddddddd")]);
      // Load every title together, including those behind both levels of disclosure.
      await expect.poll(() => [...new Set(lookups)]).toEqual([`T-${task.number},T-${another.number}`]);
      await releases.last().getByText(title, { exact: true }).waitFor();
      expect(await releases.last().innerText()).toContain("+1");
      expect((await releases.last().boundingBox())!.height).toBeLessThanOrEqual(44);

      // Nobody said a release: folded, it is a line across the list, with its words in the middle (T-1694).
      for (const row of [page.locator("ol > li[data-release-group]"), releases.last()]) {
        expect(middle((await row.getByRole("button").first().boundingBox())!)).toBeCloseTo(middle((await row.boundingBox())!), 0);
      }
      expect(await releases.last().innerText()).toContain("Release");

      const latest = releases.last();
      const toggle = latest.getByRole("button", { name: /Pier server.*ddddddd/ });
      const scroller = (await page.locator("[data-message-scroller]").boundingBox())!;
      const collapsed = (await latest.boundingBox())!;
      expect(collapsed.y + collapsed.height).toBeGreaterThan(scroller.y + scroller.height - 16);
      await page.touchscreen.tap(collapsed.x + collapsed.width / 2, collapsed.y + collapsed.height / 2);
      // Opened, it starts where the words of a message do.
      const words = (await page.locator("[data-chat-row] .message-prose").last().boundingBox())!;
      expect((await toggle.boundingBox())!.x).toBe(words.x);
      const ref = `T-${task.number}`;
      const link = latest.getByRole("link", { name: ref });
      expect(await link.getAttribute("href")).toBe(`#/t/${ref}`);
      await link.getByText(title, { exact: true }).waitFor();
      expect(await link.getAttribute("title")).toBe(title);
      expect(await link.innerText()).toContain("PRs #1, #2");
      // Opening a release asks for nothing new.
      expect([...new Set(lookups)]).toEqual([`${ref},T-${another.number}`]);
      expect(await latest.getByText(title, { exact: true }).count()).toBe(1);
      expect(await latest.innerText()).not.toContain("#3");
      const otherLink = latest.getByRole("link", { name: "Keep the conversation open" });
      expect(await otherLink.getAttribute("href")).toBe(`#/t/T-${another.number}`);
      const shown = (await otherLink.boundingBox())!;
      expect(shown.y + shown.height).toBeLessThanOrEqual(scroller.y + scroller.height);
      expect(await latest.getByRole("button", { name: /More actions for message/ }).isVisible()).toBe(true);
      await page.setViewportSize({ width: 320, height: 750 });
      expect((await toggle.boundingBox())!.height).toBeLessThanOrEqual(38);
      expect((await link.getByText(title).boundingBox())!.height).toBeLessThanOrEqual(40);
      expect(await page.evaluate("document.querySelector('[data-message-scroller]').scrollWidth")).toBe(320);
      expect((await releases.first().boundingBox())!.width).toBeLessThanOrEqual(320);
      await toggle.tap();
      expect(await link.count()).toBe(0);
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");

      await group.tap();
      expect(await releases.allInnerTexts()).toEqual(["v1.4.0-rc.1 (bbbbbbb)", "ccccccc", "ddddddd"].map((version) => expect.stringContaining(version)));
      for (const row of (await releases.all()).slice(0, 2)) {
        await row.getByText(title, { exact: true }).waitFor();
        expect(await row.innerText()).toContain("+1");
        expect(await row.getByRole("link").count()).toBe(0);
        expect((await row.boundingBox())!.height).toBeLessThanOrEqual(38);
      }
      const older = releases.nth(1);
      const seq = await older.getAttribute("data-conv-seq");
      await older.getByRole("button", { name: /Show Tasks/ }).tap();
      expect(await older.getByRole("link", { name: ref }).innerText()).toContain("PRs #1, #2");
      expect(await older.getByRole("button", { name: /More actions for message/ }).isVisible()).toBe(true);
      expect(await page.evaluate("document.querySelector('[data-message-scroller]').scrollWidth")).toBe(320);
      await group.tap();
      expect(await releases.count()).toBe(1);
      await group.tap();
      expect(await older.getByRole("link").count()).toBe(0);
      await group.tap();

      // A link discloses the containing group once, leaving the Task lists closed.
      await page.goto(`${server.url}/#/c/${channelName}?m=${seq}`);
      const located = page.locator(`ol > li[data-release][data-conv-seq="${seq}"]`);
      await located.waitFor();
      expect(await located.getByRole("button", { name: /ccccccc/ }).getAttribute("aria-expanded")).toBe("false");
      const heading = page.locator("ol > li[data-release-group] button");
      await heading.press("Enter");
      expect(await located.count()).toBe(0);
      // When the run ends at the composer, its first branch is visible without a second gesture.
      await heading.press("Enter");
      const first = (await releases.first().boundingBox())!;
      const box = (await page.locator("[data-message-scroller]").boundingBox())!;
      expect(first.y + first.height).toBeLessThanOrEqual(box.y + box.height);
    } finally {
      await context.close();
    }
  });

  it("names each repository with its deployment, in a run of rows and on a phone, and counts a shared PR once (T-1305)", { timeout: 60_000 }, async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const { channelId, ownerId, channelName } = workspace;
    const done = (title: string, mergedPrs: ReturnType<typeof merged>[]) =>
      database.db.transaction((tx) => insertTask(tx, ownerId, { homeId: channelId, title, status: "done", mergedPrs }));
    const checkout = await done("Shorter checkout", [merged("acme/shop", 12)]);
    const coupon = await done("Coupon field on phones", [merged("acme/shop", 12)]);
    const sitemap = await done("Sitemap for the blog", [merged("acme/blog", 3)]);
    await tellDeployment(database.db, "acme/shop", deployment(8, "b".repeat(40), [{ task_id: checkout.id, prs: [12] }, { task_id: coupon.id, prs: [12] }]), { wakeDepthLimit: 4 });
    await tellDeployment(database.db, "acme/blog", deployment(3, "c".repeat(40), [{ task_id: sitemap.id, prs: [3] }]), { wakeDepthLimit: 4 });

    for (const [width, height, phone] of [[1280, 800, false], [375, 812, true]] as const) {
      const context = await browser.newContext({ viewport: { width, height }, isMobile: phone, hasTouch: phone });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
        // The newest two rows, after any the first case left in the channel.
        const releases = page.locator("ol > li[data-release]");
        await releases.getByText("acme/blog", { exact: false }).waitFor();
        const [shop, blog] = (await releases.allInnerTexts()).slice(-2);
        // A phone leaves out the environment, always the same one, to keep each row on one line.
        const env = phone ? "" : " (production)";
        expect(shop).toContain(`acme/shop bbbbbbb${env}`);
        expect(blog).toContain(`acme/blog ccccccc${env}`);
        if (!phone) expect(shop).toContain("1 PR here");
        if (phone) for (const row of (await releases.all()).slice(-2)) expect((await row.boundingBox())!.height).toBeLessThanOrEqual(36);
      } finally {
        await context.close();
      }
    }
  });
});
