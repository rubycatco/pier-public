import { randomUUID } from "node:crypto";

import { expect } from "vitest";

import type { DocResponse, InboxResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Reading and responding", () => {
  it("keeps an older question ahead of 100 updates without counting it twice or answering through chat", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const title = "Choose the default reading layout for a tablet with the comments visible in a narrow window";
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: workspace.agent.handle });
    const path = `/api/tasks/${task.ref}`;
    const lastLine = "This choice changes all three workspaces.";
    await api("PATCH", path, { status: "in_progress" }, workspace.agent.token);
    await api("PATCH", path, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: workspace.owner.handle,
      waiting_note: `Which layout should we ship?\n\n${lastLine}`,
    }, workspace.agent.token);
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Layout review", content: "Check both layouts." });
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: `@${workspace.owner.handle} please review.` }, workspace.agent.token);
    for (let n = 0; n < 100; n++) {
      await api("POST", "/api/docs", { title: `Log ${n}`, content: "A newer update." });
    }
    const first = await api<InboxResponse>("GET", "/api/inbox?include_read=true&limit=100");
    expect(first.entries).toHaveLength(100);
    expect(first.entries.some((item) => item.conversation.target === task.ref)).toBe(false);
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const request = page.locator(`a[data-activity-target="${task.ref}"]`);
      await request.waitFor();
      await page.locator(`a[data-activity-target="${doc.ref}"]`).waitFor();
      expect(await page.locator("a[data-activity-target]").first().getAttribute("data-activity-target")).toBe(task.ref);
      await page.keyboard.press("j");
      expect(await page.evaluate("document.activeElement?.dataset.activityTarget")).toBe(task.ref);
      const filters = page.getByRole("group", { name: "Filter activity by type" });
      await filters.getByRole("button", { name: "Docs" }).click();
      expect(await request.count()).toBe(0);
      await filters.getByRole("button", { name: "Tasks" }).click();
      await page.getByRole("button", { name: "Load older activity" }).click();
      await page.getByRole("button", { name: /Load(ing)? older activity/ }).waitFor({ state: "hidden" });
      expect(await request.count()).toBe(1);
      await request.click();
      const banner = page.locator(`[data-task-waiting="${task.ref}"]`);
      await banner.getByText(lastLine).waitFor();
      expect(await banner.getByRole("heading").textContent()).toBe(title);
      await banner.getByRole("button", { name: "Show less" }).click();
      expect(await banner.textContent()).not.toContain(lastLine);
      await banner.getByRole("button", { name: "Show full request" }).click();
      await banner.getByText(lastLine).waitFor();
      await page.getByPlaceholder("Ask a follow-up…").fill("What about phones?");
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      await page.getByText("What about phones?", { exact: true }).waitFor();
      expect((await api<TaskResponse>("GET", path)).task.status).toBe("waiting");
      await banner.getByRole("button", { name: "Answer…" }).click();
      const answer = banner.getByRole("textbox", { name: "Answer" });
      await answer.fill("Use the full width.");
      const submit = banner.getByRole("button", { name: "Answer", exact: true });
      // A control inside the window can still be clipped by the shorter scroll area of the request.
      const inView = (control: typeof submit) => control.evaluate((node) => {
        const { left, width, top, bottom } = node.getBoundingClientRect();
        return [top + 2, bottom - 2].every((y) => node.contains(node.ownerDocument.elementFromPoint(left + width / 2, y)));
      });
      for (const viewport of [{ width: 375, height: 374 }, { width: 320, height: 315 }]) {
        await page.setViewportSize(viewport);
        await expect.poll(async () => (await inView(answer)) && (await inView(submit))).toBe(true);
      }
      // The button has just moved.
      await page.waitForTimeout(600);
      await submit.click();
      await banner.waitFor({ state: "hidden" });
      expect((await api<TaskResponse>("GET", path)).task.status).toBe("in_progress");
    } finally {
      await context.close();
    }
  }, 90_000);

  it("uses the full split width, peeks until Comments opens and returns to a filtered row by either Back action", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    const folder = "handbook";
    const { doc } = await api<DocResponse>("POST", "/api/docs", {
      title: "Reading guide", folder, content: "# Reading guide\n\n## First\n\nRead the introduction.\n\n## Next\n\nRead this too.",
    });
    // It names nobody: the row of a Doc with a comment for the reader opens at that comment (webDocsForMe).
    await api("POST", `/api/docs/${doc.ref}/comments`, { body: "Please read this." }, workspace.agent.token);
    for (let i = 0; i < 15; i++) {
      await api("POST", "/api/docs", { title: `Reading notes ${i}`, folder, content: "Notes." });
    }
    const context = await browser.newContext({ viewport: { width: 820, height: 640 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      const list = `#/docs?folder=${folder}&status=working`;
      await page.goto(`${server.url}/${list}`);
      const search = page.getByLabel("Search Docs");
      const sort = page.getByRole("combobox", { name: "Sort Docs" });
      await sort.waitFor();
      const folderPicker = page.getByRole("combobox", { name: "Filter Docs by folder" });
      expect((await sort.boundingBox())!.y).toBe((await folderPicker.boundingBox())!.y);
      expect((await search.boundingBox())!.width).toBeGreaterThan(380);
      await sort.click();
      await page.getByRole("option", { name: "Newest", exact: true }).click();
      await search.fill("Reading");
      const link = page.locator(`a[data-doc-row="${doc.ref}"]`);
      await link.scrollIntoViewIfNeeded();
      const top = (await link.boundingBox())!.y;
      const requests: string[] = [];
      const readBodies: { comment_seq?: number | null }[] = [];
      page.on("request", (req) => {
        if (req.url().includes(`/api/docs/${doc.ref}/comments`)) requests.push(req.url());
        if (req.method() === "POST" && req.url().endsWith(`/api/docs/${doc.ref}/read`)) {
          readBodies.push((req.postDataJSON() as { comment_seq?: number | null }) ?? {});
        }
      });
      await link.click();
      const article = page.locator("[data-doc-article]");
      await article.waitFor();
      const toggle = page.locator("header").getByRole("button", { name: /^Comments/ });
      const comments = page.getByRole("complementary", { name: "Comments" });
      await expect.poll(() => requests.length).toBeGreaterThan(0);
      await expect.poll(() => readBodies.length).toBe(1);
      expect(requests.every((url) => url.includes("peek=true"))).toBe(true);
      // Collapsed comments mark only the Doc body read (`comment_seq: null`), leaving comments unseen.
      expect(readBodies[0]?.comment_seq).toBeNull();
      expect(await toggle.getAttribute("aria-pressed")).toBe("false");
      expect((await article.boundingBox())!.width).toBeGreaterThan(550);
      const commentGetsBeforeOpen = requests.length;
      await toggle.click();
      await comments.getByText(/read this/).waitFor();
      // Opening comments confirms them via POST /read with a numeric comment_seq, without re-fetching GET /comments.
      await expect.poll(() => readBodies.some((body) => typeof body.comment_seq === "number")).toBe(true);
      expect(requests.length).toBe(commentGetsBeforeOpen);
      expect(requests.every((url) => url.includes("peek=true"))).toBe(true);
      expect((await article.boundingBox())!.width).toBeGreaterThan(550);
      await page.keyboard.press("Escape");
      await expect.poll(async () => await comments.isVisible()).toBe(false);
      expect(await page.evaluate("document.activeElement?.getAttribute('aria-controls')")).toBe("doc-comments");
      await page.getByRole("link", { name: "Back to all Docs" }).click();
      await link.waitFor();
      expect(new URL(page.url()).hash).toBe(list);
      expect(await sort.textContent()).toContain("Newest");
      expect(await search.inputValue()).toBe("Reading");
      expect(Math.abs((await link.boundingBox())!.y - top)).toBeLessThan(2);
      expect(await page.evaluate("document.activeElement?.dataset.docRow")).toBe(doc.ref);
      await page.keyboard.press("Enter");
      await article.waitFor();
      await page.goBack();
      await link.waitFor();
      expect(await search.inputValue()).toBe("Reading");
      expect(await page.evaluate("document.activeElement?.dataset.docRow")).toBe(doc.ref);
      await page.keyboard.press("k");
      expect(await page.evaluate("document.activeElement?.dataset.docRow")).not.toBe(doc.ref);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("returns to the next unread Doc after a delayed refresh removes the one just read", async ({ web }) => {
    const { api, browser, signIn, server, workspace } = web;
    // It counts what is unread there, and a second attempt runs on the same Pier.
    const folder = `reviews-${randomUUID().slice(0, 8)}`;
    for (const title of ["Design notes", "Release notes"]) {
      const { doc } = await api<DocResponse>("POST", "/api/docs", { title, folder, content: "Please review." });
      await api("POST", `/api/docs/${doc.ref}/comments`, { body: `@${workspace.owner.handle} ready for review.` }, workspace.agent.token);
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const refresh = Promise.withResolvers<void>();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/docs?folder=${folder}`, { waitUntil: "networkidle" });
      const unread = page.getByRole("button", { name: /^Unread\b/ });
      await unread.click();
      const rows = page.locator("a[data-doc-row]");
      await expect.poll(() => rows.count()).toBe(2);
      const next = await rows.nth(1).getAttribute("data-doc-row");
      // The Doc's discussion badge shares the list's unread query. Hold its refresh before opening the Doc
      // so the list still has both unread rows when we return, even if the request starts on the Doc.
      const first = await rows.first().getAttribute("data-doc-row");
      const inboxUrl = `${server.url}/api/inbox?kind=doc`;
      await page.route(inboxUrl, async (route) => {
        await refresh.promise;
        await route.continue();
      });
      const refreshing = page.waitForRequest(inboxUrl);
      const read = page.waitForResponse(
        (res) => res.url() === `${server.url}/api/docs/${first}/read` && res.request().method() === "POST",
      );
      await rows.first().click();
      await page.getByRole("complementary", { name: "Comments" }).getByText(/ready for review/).waitFor();
      expect((await read).ok()).toBe(true);
      await page.goBack();
      await refreshing;
      await unread.waitFor();
      expect(await unread.getAttribute("aria-pressed")).toBe("true");
      expect(await rows.count()).toBe(2);
      // The list does not wait for the refresh: the focus is back at once, and moves on when its row goes.
      const focused = () => page.evaluate("document.activeElement?.dataset.docRow");
      await expect.poll(focused).toBe(first);
      refresh.resolve();
      await expect.poll(() => rows.count()).toBe(1);
      expect(await rows.first().getAttribute("data-doc-row")).toBe(next);
      await expect.poll(focused).toBe(next);
    } finally {
      refresh.resolve();
      await context.close();
    }
  }, 60_000);
});
