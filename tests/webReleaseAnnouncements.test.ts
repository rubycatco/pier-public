import { expect } from "vitest";

import { createConversation, insertTask } from "../packages/server/src/db/testing.ts";
import { announceRelease } from "../packages/server/src/tasks/announceRelease.ts";
import { tellDeployment } from "../packages/server/src/tasks/releaseWatch.ts";
import { writeChannelPulls } from "../packages/server/src/tasks/repoPulls.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** A merged pull request of a Task, and a deployment of another repository that went live with some (T-1305). */
const merged = (repo: string, number: number) => ({ number, repo, merge_commit: "a".repeat(40), url: `https://github.com/${repo}/pull/${number}` });
const deployment = (id: number, commit: string, tasks: { task_id: string; prs: number[] }[]) => ({ id, commit, liveAt: new Date(), prs: new Map<string, boolean>(), tasks });

const middle = (box: { x: number; width: number }) => box.x + box.width / 2;
const centerLine = (box: { y: number; height: number }) => box.y + box.height / 2;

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
        const [shop, blog] = (await releases.allInnerTexts()).slice(-2).map((text) => text.replace(/\s+/g, " "));
        // Production goes without saying. Whoever hears the row, or points at the repository, is told.
        expect(shop).toContain("Live acme/shop bbbbbbb");
        expect(blog).toContain("Live acme/blog ccccccc");
        expect(shop).not.toContain("production");
        await releases.getByRole("button", { name: /saw acme\/shop live at bbbbbbb \(production\) with 1 PR here/ }).waitFor();
        if (!phone) expect(shop).toContain("1 PR here");
        if (phone) for (const row of (await releases.all()).slice(-2)) expect((await row.boundingBox())!.height).toBeLessThanOrEqual(36);
      } finally {
        await context.close();
      }
    }
  });

  it("folds one repository's deployments in a row into a line, around the day's record of merged pull requests (T-2325)", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const { ownerId } = workspace;
    const repo = "acme/shop";
    const now = new Date();
    const since = new Date(now.getTime() - 60_000).toISOString();
    const { id: homeId } = await database.db.transaction((tx) => createConversation(tx, { kind: "channel", name: "shop-deploys", githubRepos: [{ repo, since }] }, [ownerId]));
    const done = (title: string, ...numbers: number[]) =>
      database.db.transaction((tx) => insertTask(tx, ownerId, { homeId, title, status: "done", mergedPrs: numbers.map((number) => merged(repo, number)) }));
    // The first Task has a pull request in every deployment, so its title would tell none of them apart.
    await api("POST", "/api/conversations/%23shop-deploys/messages", { content: "Please ship the receipts today." });
    const long = await done("Checkout, step by step", 21, 23, 25);
    const coupon = await done("Coupon field on phones", 22);
    const receipt = await done("Receipts by email", 24);
    const deploy = (id: number, commit: string, ...tasks: { task_id: string; prs: number[] }[]) =>
      tellDeployment(database.db, repo, deployment(id, commit.repeat(40), tasks), { wakeDepthLimit: 4 });
    await deploy(21, "a", { task_id: long.id, prs: [21] }, { task_id: coupon.id, prs: [22] });
    await deploy(22, "b", { task_id: long.id, prs: [21, 23] }, { task_id: receipt.id, prs: [24] });
    await writeChannelPulls(database.db, { channelId: homeId, repo, since }, {
      repo, read: "all", pulls: [{ number: 24, title: "Send receipts", author: "ada", merged: true, closed_at: now.toISOString() }],
    }, { askedAt: now, now, senderId: ownerId });
    await deploy(23, "c", { task_id: long.id, prs: [25] });
    // Two repositories whose names differ only at the end.
    const [site, phoneApp] = ["acme-international/checkout-web", "acme-international/checkout-app"] as const;
    const steps = await database.db.transaction((tx) => insertTask(tx, ownerId, {
      homeId, title: `Every step of the checkout ${"in detail ".repeat(20)}`, status: "done", mergedPrs: [merged(site, 31), merged(site, 32), merged(phoneApp, 33)],
    }));
    await tellDeployment(database.db, site, deployment(31, "d".repeat(40), [{ task_id: steps.id, prs: [31] }]), { wakeDepthLimit: 4 });
    await tellDeployment(database.db, site, deployment(32, "e".repeat(40), [{ task_id: steps.id, prs: [32] }]), { wakeDepthLimit: 4 });
    await tellDeployment(database.db, phoneApp, deployment(33, "f".repeat(40), [{ task_id: steps.id, prs: [33] }]), { wakeDepthLimit: 4 });
    const { messages } = await api<{ messages: { conv_seq: number; content: string }[] }>("GET", "/api/conversations/%23shop-deploys/messages?peek=true");
    const second = messages.find((message) => message.content.includes("bbbbbbb"))!.conv_seq;

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/shop-deploys`, { waitUntil: "networkidle" });
      const group = page.locator("ol > li[data-release-group]");
      const releases = page.locator("ol > li[data-release]");
      const heading = group.getByRole("button", { name: /acme\/shop \(production\).*2 deploys/ });
      await heading.getByText("latest: Receipts by email").waitFor();
      // Four pull requests, though two deployments name #21.
      expect(await heading.innerText()).toContain("4 PRs here");
      expect(await heading.locator("time").count()).toBe(2);
      // The record keeps its place, so the deployment after it stands alone.
      expect((await releases.allInnerTexts()).map((text) => text.replace(/\s+/g, " "))).toEqual(["Live acme/shop ccccccc", "Live acme-international/checkout-app fffffff"].map((text) => expect.stringContaining(text)));

      // What the record says, when, and its thread stand on one line.
      const record = page.locator("ol > li", { hasText: "pull requests merged or closed on" });
      const said = centerLine((await record.getByText("Pier server").boundingBox())!);
      for (const part of [record.locator("time"), record.locator("[data-thread-trigger] > span"), record.locator("span[aria-hidden] > span")]) {
        expect(Math.abs(centerLine((await part.boundingBox())!) - said)).toBeLessThanOrEqual(1.5);
      }

      // Its words start where those of a message do.
      const spoken = (await page.locator("[data-chat-row] .message-prose").last().boundingBox())!;
      expect((await record.getByText("Pier server").boundingBox())!.x).toBeCloseTo(spoken.x, 0);

      // The menu of a row fits between its words and the line.
      await releases.first().hover();
      const menu = (await releases.first().getByRole("button", { name: /More actions for message/ }).boundingBox())!;
      const lineFrom = await releases.first().evaluate((row) => {
        const { getComputedStyle } = row.ownerDocument.defaultView!;
        return row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight) - parseFloat(getComputedStyle(row, "::after").width);
      });
      expect(menu.x + menu.width).toBeLessThanOrEqual(lineFrom + 0.5);

      // Opened, the heading says the repository once for all rows, and each row what it brought.
      await heading.click();
      const rows = (await releases.allInnerTexts()).slice(0, 2).map((text) => text.replace(/\s+/g, " "));
      expect(rows).toEqual([expect.stringMatching(/aaaaaaa 2 PRs Coupon field on phones \+1/), expect.stringMatching(/bbbbbbb 3 PRs Receipts by email \+1/)]);
      expect(rows.join()).not.toContain("acme/shop");
      await heading.click();
      expect(await releases.count()).toBe(2);

      // Beside a long title, the name of a repository keeps its room.
      const uncut = (row: typeof group) => row.getByText("acme-international/checkout-web").evaluate((name) => name.scrollWidth <= name.clientWidth);
      await group.nth(1).getByText(/^latest: Every step/).waitFor();
      expect(await uncut(group.nth(1))).toBe(true);

      // A link to a deployment in the run opens it.
      await page.goto(`${server.url}/#/c/shop-deploys?m=${second}`);
      await page.locator(`ol > li[data-release][data-conv-seq="${second}"]`).waitFor();

      // On a narrow list the name of a repository may be cut while folded, but not once opened, alone or in a run.
      const last = [group.last(), releases.last()];
      for (const row of last) await row.getByRole("button").first().click();
      for (const width of [375, 320]) {
        await page.setViewportSize({ width, height: 812 });
        for (const row of last) {
          const name = row.getByText(/^acme-international\/checkout-(web|app)/);
          expect(await name.evaluate((each) => [each.scrollWidth <= each.clientWidth, each.ownerDocument.defaultView!.getComputedStyle(each).textOverflow])).toEqual([true, "clip"]);
          const box = (await name.boundingBox())!;
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        }
        expect(await page.evaluate("document.querySelector('[data-message-scroller]').scrollWidth")).toBe(width);
      }
    } finally {
      await context.close();
    }
  });
});
