/**
 * WebKit coverage of T-655: the reply bar under a message opens its thread wherever it is clicked (and, on a phone,
 * wherever the message is tapped), and a thread with unread replies shows in three places that clear together: its
 * reply bar, a mark beside its channel or direct conversation in the sidebar, and the sidebar's Threads entry.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import { legacyDirectReply } from "../packages/server/src/db/testing.ts";
import type { MessageDto, ReadMessagesResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { expectReadable } from "./web/contrast.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

const THREADS_HASH = "#/threads";

const bytesOf = (part: unknown) => Buffer.byteLength(JSON.stringify(part));

/** A long Chinese reply, as agents write them: a TL;DR line, then far more than one line of text. */
const longReply = (n: number) => `TL;DR: 第 ${n} 条回复的结论。\n\n${"这是一段很长的中文回复，用来测预览只取一行。".repeat(40)}`;

/** A section of a long Chinese reply, shaped like the one in T-1211's screenshot: a bold heading, a paragraph, a numbered list. */
const replySection = (n: number) => [
  `**${n}. 第 ${n} 节先说结论，再列出量到的数**`, "",
  `这一节说明为什么要先读到底再往上翻：\`code\` 和表格都要画出来，不能空着上半截。`, "",
  ...Array.from({ length: 10 }, (_, i) => `${i + 1}. 第 ${i + 1} 条：从末尾往回读时，这一行也要在屏幕上。`), "",
];

/**
 * How each row is painted on a phone: `whole` when it is one layer, or when layers on parts of its text hold every block
 * (T-1131, T-1211). Each layer, with how far it reaches past its part, is no taller than WebKit paints whole (1,024 px).
 * `none` without layers or reaches.
 */
const painting = (rows: Locator) =>
  rows.evaluateAll((nodes) => nodes.map((row) => {
    const view = row.ownerDocument.defaultView!;
    type Node = Parameters<typeof view.getComputedStyle>[0];
    const layered = (node: Node) => view.getComputedStyle(node).willChange === "opacity";
    // A computed shadow reads `rgba(0, 0, 0, 0) 0px 240px 0px 0px`: its second length is how far down it reaches.
    const reach = (node: Node) => Math.abs(Number(view.getComputedStyle(node).boxShadow.match(/-?[\d.]+(?=px)/g)?.[1] ?? 0));
    const height = (node: Node) => node.getBoundingClientRect().height + reach(node);
    if (layered(row)) return height(row) <= 1024 ? "whole" : "one layer too tall";
    const body = row.querySelector(".message-prose > .markdown");
    const parts = body === null ? [] : [...body.querySelectorAll("*")].filter(layered);
    if (body !== null && [...body.querySelectorAll("*")].some((node) => !layered(node) && reach(node) > 0)) return "a reach without a layer";
    if (body === null || parts.length === 0) return "none";
    if (parts.some((part) => height(part) > 1024)) return "a part too tall";
    const loose = [...body.querySelectorAll("p, li, table, h1, h2, h3, pre")].filter((block) => !parts.some((part) => part.contains(block)));
    return loose.length === 0 ? "whole" : `${loose.length} blocks without a layer`;
  }));

// The socket's initial ready event refreshes every active list. Measure channel opens after that refresh starts.
async function waitForLiveSidebar(page: Page) {
  await page.locator('nav[aria-label="Conversations"]').getByRole("button", { name: /, Live$/ }).waitFor();
}

async function post(api: WebApi, target: string, content: string, token?: string): Promise<MessageDto> {
  const sent = await api<{ message: MessageDto }>(
    "POST",
    `/api/conversations/${encodeURIComponent(target)}/messages`,
    { content, force: true },
    token,
  );
  return sent.message;
}

describeWeb("thread reply bars and unread threads in WebKit (T-655)", () => {
  it("opens a thread from anywhere on its reply bar, and clears an unread thread from all three places at once", async ({
    web: { api, browser, database, server, signIn, workspace },
  }) => {
    const { owner, agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const dm = `@${agent.handle}`;

    const channelRoot = await post(api, channel, "Which header height should phones get?");
    const channelThread = `${channel}:${channelRoot.conv_seq}`;
    await post(api, channelThread, "Phones should get 44px.", agent.token);
    const dmRoot = await post(api, dm, "Two things: the token, and the deploy.");
    // The agent answered in the thread under the owner's message before direct messages lost their threads (T-669).
    await database.db.transaction((tx) =>
      legacyDirectReply(tx, dmRoot.conversation_id, dmRoot.conv_seq, {
        senderId: agent.id,
        content: `Read-only scope, @${owner.handle}.`,
        mentions: [owner.id],
      }),
    );
    const dmThread = `${dm}:${dmRoot.conv_seq}`;
    const dmPlain = await post(api, dm, "No thread under this one.");

    const desktop = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const page = await desktop.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });

      const sidebar = page.locator('nav[aria-label="Conversations"]');
      const threadsEntry = sidebar.locator(`a[href="${THREADS_HASH}"]`);
      const channelMark = sidebar.locator(`a[data-sidebar-row][href="${hashForTarget(channel)}"] [data-thread-mark]`);
      const dmMark = sidebar.locator(`a[data-sidebar-row][href="${hashForTarget(dm)}"] [data-thread-mark]`);
      const channelBar = page.locator(`a[data-reply-bar="${channelRoot.conv_seq}"]`);

      // Unread in all three places: the bar, a mark per conversation, and two threads (not two messages) in Threads.
      await expect.poll(() => channelBar.getAttribute("data-thread-tone")).toBe("unread");
      expect((await channelBar.locator("[data-reply-count]").textContent())?.trim()).toBe("1 reply · 1 new");
      await expect.poll(() => channelBar.textContent()).toContain("Last reply");
      await expect.poll(() => channelMark.getAttribute("data-thread-mark")).toBe("unread");
      expect(await dmMark.getAttribute("data-thread-mark")).toBe("mentioned");
      await expect.poll(async () => (await threadsEntry.textContent())?.replace(/\s+/g, "")).toBe("Threads@2");
      // The direct conversation's own count leaves its thread out.
      expect(await sidebar.locator(`a[data-sidebar-row][href="${hashForTarget(dm)}"]`).getAttribute("data-sidebar-unread")).toBeNull();

      // Threads lists both, the one that mentions the reader first, without Activity's filters; the first opens beside the
      // list on its own (T-1213) at the reply that mentions the reader (the thread's first), read-only as a direct
      // conversation's thread is, and is read there by the usual rule.
      await threadsEntry.click();
      await expect.poll(() => page.evaluate("decodeURIComponent(location.hash)")).toBe(`${THREADS_HASH}?pane=${hashForTarget(dmThread).slice(1)}?m=1`);
      expect(await page.locator("h1").first().textContent()).toBe("Threads");
      const rows = page.locator("a[data-thread-row]");
      await expect.poll(() => rows.evaluateAll((links) => links.map((link) => link.getAttribute("data-thread-row")))).toEqual([
        dmThread,
        channelThread,
      ]);
      // Kept from a direct conversation: named by who it is with, without a channel's sign.
      expect(await rows.first().locator("[data-thread-place]").getAttribute("data-thread-place")).toBe("direct");
      expect(await rows.nth(1).locator("[data-thread-place]").getAttribute("data-thread-place")).toBe("channel");
      expect(await page.locator('section[aria-label="Waiting on you"]').count()).toBe(0);
      expect(await page.getByRole("group", { name: "Filter activity by type" }).count()).toBe(0);
      const dmThreadPane = page.locator(`section[aria-label^="Thread under message ${dmRoot.conv_seq}"]`);
      await dmThreadPane.getByText("Read-only scope").waitFor();
      // Kept to read: no composer, and a way back to the conversation itself.
      expect(await dmThreadPane.getByRole("textbox", { name: "Reply…" }).count()).toBe(0);
      expect(await dmThreadPane.locator("[data-direct-thread-notice] a").getAttribute("href")).toBe(hashForTarget(dm));
      await expect.poll(async () => (await threadsEntry.textContent())?.replace(/\s+/g, "")).toBe("Threads1");
      await expectReadable(page, `.sidebar-rail a[href="${THREADS_HASH}"]`, 2);
      // Read, it keeps its place in the list until the page is opened again.
      await expect.poll(() => rows.first().getAttribute("data-read")).toBe("true");
      expect(await rows.nth(1).getAttribute("data-read")).toBeNull();
      expect(await dmMark.count()).toBe(0);

      // Reading the channel's thread from the far end of its bar (no text there) clears it everywhere.
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const box = (await channelBar.boundingBox())!;
      await page.mouse.click(box.x + box.width - 6, box.y + box.height / 2);
      await page.locator(`section[aria-label^="Thread under message ${channelRoot.conv_seq}"]`).getByText("Phones should get 44px.").waitFor();
      await expect.poll(async () => (await threadsEntry.textContent())?.replace(/\s+/g, "")).toBe("Threads");
      expect(await channelMark.count()).toBe(0);

      // In the direct conversation the bar opens its thread too.
      await page.goto(`${server.url}/${hashForTarget(dm)}`, { waitUntil: "networkidle" });
      // A direct conversation has no threads (T-669): a message without replies offers none, even on hover.
      const plainRow = page.locator(`li[data-conv-seq="${dmPlain.conv_seq}"]`);
      await plainRow.getByText("No thread under this one.").hover();
      expect(await plainRow.locator("[data-thread-trigger]").count()).toBe(0);
      expect(await plainRow.getByRole("link", { name: /Reply in thread/ }).count()).toBe(0);
      const dmBar = page.locator(`a[data-reply-bar="${dmRoot.conv_seq}"]`);
      await expect.poll(() => dmBar.getAttribute("data-thread-tone")).toBe("read");
      expect(await dmBar.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).borderTopWidth)).toBe("0px");
      const dmBox = (await dmBar.boundingBox())!;
      await page.mouse.click(dmBox.x + dmBox.width - 6, dmBox.y + dmBox.height / 2);
      await dmThreadPane.getByText("Read-only scope").waitFor();
      await threadsEntry.click();
      await page.getByText("No unread threads.").waitFor();
    } finally {
      await desktop.close();
    }

    await post(api, channelThread, "Measured on an iPhone: 44px fits.", agent.token);

    const phone = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
    });
    const mPage = await phone.newPage();
    try {
      await signIn(mPage);
      await mPage.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      // Threads is a tab of the bottom bar (T-1207), counted as the desktop sidebar counts it.
      const threadsTab = mPage.locator('[data-mobile-bottom-nav] a[data-mobile-nav="threads"]');
      await expect.poll(() => threadsTab.getAttribute("aria-label")).toBe("Threads, 1 thread has new replies");
      expect(await threadsTab.innerText()).toContain("1");

      // Threads, then the thread, then its back control: the same history entry, and the read thread gone from it.
      await threadsTab.click();
      const historyLength = Number(await mPage.evaluate("history.length"));
      const row = mPage.locator(`a[data-thread-row="${channelThread}"]`);
      await row.click();
      await mPage.locator(`section[aria-label^="Thread under message ${channelRoot.conv_seq}"]`).getByText("Measured on an iPhone: 44px fits.").waitFor();
      await mPage.getByRole("link", { name: "Back to Threads" }).click();
      await expect.poll(() => mPage.evaluate("location.hash")).toBe(THREADS_HASH);
      // It went back to the list's entry rather than pushing the list again.
      expect(await mPage.evaluate("history.length")).toBe(historyLength + 1);
      await mPage.getByText("No unread threads.").waitFor();

      // On a phone, tapping the message itself (not only its bar) opens its thread.
      await mPage.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const message = mPage.locator(`li[data-conv-seq="${channelRoot.conv_seq}"]`);
      await message.getByText("Which header height should phones get?").tap();
      await mPage.locator(`section[aria-label^="Thread under message ${channelRoot.conv_seq}"]`).getByText("Phones should get 44px.").waitFor();
    } finally {
      await phone.close();
    }
  }, 120_000);

  it("previews replies under their messages, fetching them only for loaded threads whose replies changed", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const name = `previews-${Date.now().toString(36)}`;
    await api("POST", "/api/channels", { name, private: false, members: [agent.handle] });
    const channel = `#${name}`;
    const roots: MessageDto[] = [];
    for (let index = 0; index < 30; index += 1) {
      const root = await post(api, channel, `话题 ${index + 1}`);
      roots.push(root);
      for (let reply = 1; reply <= 5; reply += 1) await post(api, `${channel}:${root.conv_seq}`, longReply(reply), agent.token);
    }
    // A thread that only says a Task was made has no preview.
    const taskRoot = await post(api, channel, "Make this a Task");
    await api("POST", "/api/tasks", { title: "From a message", assignee: agent.handle, home: channel, from_message: { target: channel, seq: taskRoot.conv_seq } });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const fetched: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`/conversations/${roots[0]!.conversation_id}/threads`)) fetched.push(request.url());
    });
    const previewCalls = () => fetched.filter((url) => url.includes("previews="));
    const listCalls = () => fetched.filter((url) => url.endsWith("/threads"));
    try {
      await signIn(page);
      await waitForLiveSidebar(page);
      const firstPage = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/conversations/${encodeURIComponent(channel)}/messages`);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const newest = roots.at(-1)!;
      const newestBar = page.locator(`a[data-reply-bar="${newest.conv_seq}"]`);
      // Unread: the last three replies, one line each, and how many more.
      await expect.poll(() => newestBar.locator("[data-reply-preview-line]").count()).toBe(3);
      expect((await newestBar.locator("[data-reply-preview-more]").textContent())?.trim()).toBe("2 more replies");
      const line = newestBar.locator("[data-reply-preview-line]").last();
      expect(await line.textContent()).toContain(`${agent.handle}: 第 5 条回复的结论。`);
      const lineBox = (await line.boundingBox())!;
      expect(lineBox.height).toBeLessThanOrEqual(22);
      expect(await page.locator(`a[data-thread-trigger="${taskRoot.conv_seq}"] [data-reply-preview-line]`).count()).toBe(0);

      await page.waitForLoadState("networkidle");
      // All 31 summaries came with the messages. Only the 30 threads with chat replies show text.
      const summaries = (await (await firstPage).json() as ReadMessagesResponse).thread_summaries ?? [];
      const askedSeqs = summaries.map((summary) => summary.seq);
      expect(new Set(askedSeqs).size).toBe(askedSeqs.length);
      expect(askedSeqs).toHaveLength(31);
      // Until the page reads `conclusion` alone (T-1667), it comes beside the lines it replaces: each has its own limit.
      expect(bytesOf(summaries.map((summary) => ({ ...summary, conclusion: undefined })))).toBeLessThan(40_000);
      expect(bytesOf(summaries.map(({ conclusion }) => conclusion))).toBeLessThan(6_000);
      expect(await page.locator("[data-reply-preview]").count()).toBe(30);
      expect(previewCalls()).toEqual([]);
      expect(listCalls()).toEqual([]);

      // A message in another conversation refreshes the list but no previews.
      await post(api, `#${workspace.channelName}`, "Somewhere else entirely.", agent.token);
      await expect.poll(() => listCalls().length).toBeGreaterThan(0);
      await page.waitForLoadState("networkidle");
      expect(previewCalls()).toEqual([]);

      // A new reply in the oldest thread: its preview alone is fetched again.
      const oldest = roots[0]!;
      await post(api, `${channel}:${oldest.conv_seq}`, "旧话题的新回复", agent.token);
      await expect.poll(() => previewCalls().length).toBe(1);
      expect(previewCalls().at(-1)).toMatch(new RegExp(`previews=${oldest.conv_seq}$`));
      const oldestBar = page.locator(`a[data-reply-bar="${oldest.conv_seq}"]`);
      await expect.poll(() => oldestBar.locator("[data-reply-preview-line]").last().textContent()).toContain("旧话题的新回复");

      // Read it: back to one line, the last reply.
      await oldestBar.click();
      // Read to the end: the replies are long, and only what comes into view is read.
      const lastReply = page.locator(`section[aria-label^="Thread under message ${oldest.conv_seq}"]`).getByText("旧话题的新回复");
      await lastReply.waitFor();
      await lastReply.scrollIntoViewIfNeeded();
      await expect.poll(async () => (await api<{ entries: { conversation: { target: string } }[] }>("GET", "/api/inbox?kind=thread")).entries
        .some((entry) => entry.conversation.target === `${channel}:${oldest.conv_seq}`), { timeout: 5000 }).toBe(false);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      await expect.poll(() => oldestBar.getAttribute("data-thread-tone"), { timeout: 5000 }).toBe("read");
      await expect.poll(() => oldestBar.locator("[data-reply-preview-line]").count()).toBe(1);
      expect(await oldestBar.locator("[data-reply-preview-more]").count()).toBe(0);
      expect(await oldestBar.locator("[data-reply-preview-line]").textContent()).toContain("旧话题的新回复");
      // Read, it shares the line of the count and the time (T-1496); a phone keeps it on its own.
      const below = async () => (await oldestBar.locator("[data-reply-preview-line]").boundingBox())!.y
        - (await oldestBar.locator("[data-reply-count]").boundingBox())!.y;
      expect(Math.abs(await below())).toBeLessThan(6);
      await page.setViewportSize({ width: 390, height: 844 });
      await oldestBar.waitFor();
      await expect.poll(below).toBeGreaterThan(12);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("fetches the full list for Details and falls back when the server cannot bundle previews", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const name = "channel-preview";
    const channel = `#${name}`;
    await api("POST", "/api/channels", { name, private: false, members: [workspace.agent.handle] });
    const root = await post(api, channel, "What is the current status?");
    await post(api, `${channel}:${root.conv_seq}`, "All checks passed.", workspace.agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await waitForLiveSidebar(page);
      await page.waitForLoadState("networkidle");
      const calls: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes(`/conversations/${root.conversation_id}/threads`)) calls.push(request.url());
      });
      await page.goto(`${server.url}/${hashForTarget(root.conversation_id)}`, { waitUntil: "networkidle" });
      const preview = page.locator("[data-reply-preview-line]");
      await preview.waitFor();
      expect(calls).toEqual([]);
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await expect.poll(() => calls.some((url) => url.endsWith("/threads"))).toBe(true);
      expect(calls.some((url) => url.includes("previews="))).toBe(false);

      // A hash change can leave the first preview on screen. Start with a fresh document and query cache.
      await page.close();
      const legacy = await context.newPage();
      const messages = `/api/conversations/${encodeURIComponent(channel)}/messages`;
      const bundled = (url: URL) => url.pathname === messages && url.searchParams.get("include_previews") === "true";
      await legacy.route(bundled, (route) => route.fulfill({
        status: 400, json: { error: { code: "INVALID_REQUEST", message: "Unknown option." } },
      }));
      const [refused, retried, previews] = await Promise.all([
        legacy.waitForResponse((response) => bundled(new URL(response.url()))),
        legacy.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.pathname === messages && !url.searchParams.has("include_previews");
        }),
        legacy.waitForResponse(`**/conversations/${root.conversation_id}/threads?previews=${root.conv_seq}`),
        legacy.goto(`${server.url}/${hashForTarget(channel)}`),
      ]);
      expect(refused.status()).toBe(400);
      expect(retried.status()).toBe(200);
      expect(previews.status()).toBe(200);
      await expect.poll(() => legacy.locator("[data-reply-preview-line]").textContent()).toContain("All checks passed.");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps a reply that arrives while a channel page is on the way", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const root = await post(api, channel, "Any news?");
    const thread = `${channel}:${root.conv_seq}`;
    await post(api, thread, "Yesterday.", workspace.agent.token);
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await waitForLiveSidebar(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      await page.route("**/messages?*include_previews=true*", async (route) => {
        const response = await route.fetch();
        // Let the socket invalidate the thread list before the older page reaches the client.
        await Promise.all([
          page.waitForRequest("**/api/inbox?kind=thread"),
          post(api, thread, "Today.", workspace.agent.token),
        ]);
        await route.fulfill({ response });
      }, { times: 1 });
      await page.goto(`${server.url}/${hashForTarget(root.conversation_id)}`);
      const bar = page.locator(`a[data-reply-bar="${root.conv_seq}"]`);
      await expect.poll(() => bar.locator("[data-reply-preview-line]").last().textContent()).toContain("Today.");
    } finally {
      await context.close();
    }
  }, 45_000);

  it("requests a separate layer for a tall reply only while it is visible on a phone (T-1131)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const root = await post(api, channel, "How does the table read on a phone?");
    const thread = `${channel}:${root.conv_seq}`;
    const reply = [
      ...Array.from({ length: 24 }, (_, n) => `- 第 ${n} 行。阅读长回复时可以在列表和 \`code\` 之间上下滚动。`),
      "", "| Name | Result |", "| --- | --- |", "| Phone | Ready |",
    ].join("\n");
    await post(api, thread, reply);
    await post(api, thread, "Short reply.");
    await post(api, thread, reply);
    await post(api, thread, reply);
    const context = await browser.newContext({
      viewport: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(thread)}`);
      const box = page.locator("[data-side-pane] [data-message-scroller]");
      const rows = box.locator("ol > li[data-conv-seq]");
      await rows.last().locator("table").waitFor();
      // Check the layer hints directly because screenshots can force WebKit to paint missing tiles.
      const hints = () => painting(rows);
      await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect.poll(async () => (await hints()).at(-1)).toBe("whole");
      expect((await hints())[0]).toBe("none");
      const height = await box.evaluate((el) => el.scrollHeight);
      await box.evaluate((el) => { el.scrollTop -= 650; });
      await expect.poll(async () => (await hints()).at(-1)).toBe("whole");
      expect(await box.evaluate((el) => el.scrollHeight)).toBe(height);
      expect(await rows.last().evaluate((el) => el.offsetParent === el.closest("[data-message-scroller]"))).toBe(true);

      // A new reply joins the same list while the reader is still in the previous one.
      const top = await box.evaluate((el) => el.scrollTop);
      await post(api, thread, `TL;DR: The latest results are ready.\n\n${reply}`, workspace.agent.token);
      await rows.nth(4).locator("table").waitFor();
      expect(await box.evaluate((el) => el.scrollTop)).toBe(top);
      await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect.poll(async () => (await hints())[4]).toBe("whole");

      await box.evaluate((el) => { el.scrollTop = 0; });
      await expect.poll(async () => (await hints())[0]).toBe("whole");
      expect((await hints()).at(-1)).toBe("none");
      await rows.nth(1).scrollIntoViewIfNeeded();
      await expect.poll(async () => (await hints())[1]).toBe("none");
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(hints).toEqual(["none", "none", "none", "none", "none"]);
    } finally {
      await context.close();
    }
  }, 30_000);
  it("paints a reply too tall for one layer in a few groups of its blocks that WebKit paints whole (T-1211)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const root = await post(api, channel, "手机上长回复会不会只画出下半截？");
    const thread = `${channel}:${root.conv_seq}`;
    // Taller than one layer WebKit paints whole: headings, paragraphs, long numbered lists and a table.
    const reply = [
      "TL;DR: 长回复在手机上要整条画出来；请照下面的数复测。", "",
      ...replySection(1), ...replySection(2), ...replySection(3), ...replySection(4),
      "| 场景 | 结果 |", "| --- | --- |", "| 点 New messages 后往上读 | 不缺块 |",
    ].join("\n");
    await post(api, thread, reply, workspace.agent.token);
    await post(api, thread, "Short reply.");
    const context = await browser.newContext({
      viewport: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(thread)}`);
      const box = page.locator("[data-side-pane] [data-message-scroller]");
      const rows = box.locator("ol > li[data-conv-seq]");
      const tall = rows.first();
      // A long reply opens on its summary; the reader shows the rest.
      await tall.getByText("Show full message").click();
      await tall.locator("table").waitFor();
      expect(await tall.evaluate((row) => row.getBoundingClientRect().height)).toBeGreaterThan(1300);

      // From the end, as after New messages, back up into the tall reply.
      await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await box.evaluate((el) => { el.scrollTop -= 400; });
      await expect.poll(async () => (await painting(rows))[0]).toBe("whole");
      expect(await tall.evaluate((row) => row.ownerDocument.defaultView?.getComputedStyle(row).willChange)).toBe("auto");
      // Each layer reaches into the next part, and the last into the part before, so a part just off screen stays painted.
      const reaches = await tall.evaluate((row) => {
        const view = row.ownerDocument.defaultView!;
        return [...row.querySelectorAll(".message-prose *")]
          .filter((node) => view.getComputedStyle(node).willChange === "opacity")
          .map((node) => Number(view.getComputedStyle(node).boxShadow.match(/-?[\d.]+(?=px)/g)?.[1] ?? 0));
      });
      expect(reaches.length).toBeGreaterThan(1);
      expect(reaches.length).toBeLessThanOrEqual(4);
      expect(reaches[0]).toBeGreaterThan(0);
      expect(reaches.at(-1)).toBeLessThan(0);

      await rows.last().scrollIntoViewIfNeeded();
      await box.evaluate((el) => { el.scrollTop = 0; });
      await expect.poll(async () => (await painting(rows))[0]).toBe("whole");
      await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(() => painting(rows)).toEqual(["none", "none"]);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("keeps a code block the reader opened open when the phone turns, with layers only while it is narrow (T-1211)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const root = await post(api, channel, "How do I run these steps?");
    const thread = `${channel}:${root.conv_seq}`;
    const code = Array.from({ length: 45 }, (_, i) => `Step ${i + 1} starts.`).join("\n");
    const steps = Array.from({ length: 9 }, (_, i) => `${i + 5}. Step ${i + 5}`).join("\n");
    await post(api, thread, ["These are the steps.", "The code follows.", `\`\`\`text\n${code}\n\`\`\``, "In order, follow:", steps, "Finished."].join("\n\n"));
    const context = await browser.newContext({
      viewport: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(thread)}`);
      const box = page.locator("[data-side-pane] [data-message-scroller]");
      const rows = box.locator("ol > li[data-conv-seq]");
      const reply = rows.last();
      await reply.getByText("Show all 45 lines").click();
      const fold = reply.locator("[data-code-fold]");
      await expect.poll(() => fold.getAttribute("data-code-fold")).toBe("expanded");
      await expect.poll(async () => (await painting(rows)).at(-1)).toBe("whole");

      await page.setViewportSize({ width: 956, height: 440 });
      await expect.poll(async () => (await painting(rows)).every((row) => row === "none")).toBe(true);
      expect(await fold.getAttribute("data-code-fold")).toBe("expanded");
      await page.setViewportSize({ width: 440, height: 956 });
      await expect.poll(async () => (await painting(rows)).at(-1)).toBe("whole");
      expect(await fold.getAttribute("data-code-fold")).toBe("expanded");
    } finally {
      await context.close();
    }
  }, 30_000);
});

describeWeb("long messages outside threads in WebKit (T-1488)", () => {
  for (const kind of ["DM", "channel", "Task"]) {
    it(`keeps a tall numbered list painted in a ${kind} on a phone`, async ({
      web: { api, browser, server, signIn, workspace },
    }) => {
      const target = kind === "Task"
        ? (await api<TaskResponse>("POST", "/api/tasks", { title: "Review the list" })).task.ref
        : kind === "DM" ? `@${workspace.agent.handle}` : `#${workspace.channelName}`;
      // Six items like the reported DM, with enough lines to need more than one layer even without wrapping.
      const content = Array.from({ length: 6 }, (_, i) =>
        `${i + 1}. **第 ${i + 1} 项**${"\n   从末尾往回读也能看见这一行。".repeat(8)}`,
      ).join("\n");
      const message = await post(api, target, content);
      const context = await browser.newContext({
        viewport: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/${hashForTarget(target)}`);
        const box = page.locator("[data-message-scroller]:visible");
        const row = box.locator(`li[data-conv-seq="${message.conv_seq}"]`);
        const list = row.locator(".message-prose ol");
        await list.waitFor();
        // Without a summary, DMs and channel posts start clamped. The Task shows the whole message.
        if (kind !== "Task") {
          const expand = row.locator('[data-long-message-toggle="expand"]');
          await expand.waitFor();
          expect(await painting(row)).toEqual(["none"]);
          await expand.click();
        } else {
          expect(await row.locator("[data-long-message-toggle]").count()).toBe(0);
        }
        await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await expect.poll(() => painting(row)).toEqual(["whole"]);
        expect(await list.evaluate((el) => el.offsetHeight)).toBeGreaterThan(1024);
        expect(await list.locator("[data-paint-group]").evaluateAll((groups) =>
          groups.filter((group) => group.style.willChange === "opacity").length,
        )).toBe(2);
        if (kind !== "Task") {
          await row.locator('[data-long-message-toggle="collapse"]').click();
          await expect.poll(() => painting(row)).toEqual(["none"]);
        }
      } finally {
        await context.close();
      }
    }, 30_000);
  }
});
