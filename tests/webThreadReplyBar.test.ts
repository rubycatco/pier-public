/**
 * WebKit coverage of T-655: the reply bar under a message opens its thread wherever it is clicked (and, on a phone,
 * wherever the message is tapped), and a thread with unread replies shows in three places that clear together: its
 * reply bar, a mark beside its channel or direct conversation in the sidebar, and the sidebar's Threads entry.
 */

import { expect } from "vitest";

import { legacyDirectReply } from "../packages/server/src/db/testing.ts";
import type { MessageDto } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

const THREADS_HASH = "#/activity?kind=thread";

/** A long Chinese reply, as agents write them: a TL;DR line, then far more than one line of text. */
const longReply = (n: number) => `TL;DR: 第 ${n} 条回复的结论。\n\n${"这是一段很长的中文回复，用来测预览只取一行。".repeat(40)}`;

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

      // Threads lists both, the latest reply first, with nothing pinned above as waiting on the reader.
      await threadsEntry.click();
      await expect.poll(() => page.evaluate("location.hash")).toBe(THREADS_HASH);
      const rows = page.locator("a[data-activity-target]");
      await expect.poll(() => rows.evaluateAll((links) => links.map((link) => link.getAttribute("data-activity-target")))).toEqual([
        dmThread,
        channelThread,
      ]);
      expect(await page.locator('section[aria-label="Waiting on you"]').count()).toBe(0);
      expect(await page.getByRole("button", { name: "Threads", exact: true }).getAttribute("aria-pressed")).toBe("true");

      // Reading the channel's thread from the far end of its bar (no text there) clears it everywhere; the other stays.
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const box = (await channelBar.boundingBox())!;
      await page.mouse.click(box.x + box.width - 6, box.y + box.height / 2);
      await page.locator(`section[aria-label^="Thread under message ${channelRoot.conv_seq}"]`).getByText("Phones should get 44px.").waitFor();
      await expect.poll(async () => (await threadsEntry.textContent())?.replace(/\s+/g, "")).toBe("Threads@1");
      await threadsEntry.click();
      await expect.poll(() => rows.evaluateAll((links) => links.map((link) => link.getAttribute("data-activity-target")))).toEqual([
        dmThread,
      ]);
      expect(await channelMark.count()).toBe(0);
      expect(await dmMark.count()).toBe(1);

      // In the direct conversation the bar opens its thread too; then nothing is unread anywhere.
      await page.goto(`${server.url}/${hashForTarget(dm)}`, { waitUntil: "networkidle" });
      // A direct conversation has no threads (T-669): a message without replies offers none, even on hover.
      const plainRow = page.locator(`li[data-conv-seq="${dmPlain.conv_seq}"]`);
      await plainRow.getByText("No thread under this one.").hover();
      expect(await plainRow.locator("[data-thread-trigger]").count()).toBe(0);
      expect(await plainRow.getByRole("link", { name: /Reply in thread/ }).count()).toBe(0);
      const dmBar = page.locator(`a[data-reply-bar="${dmRoot.conv_seq}"]`);
      await expect.poll(() => dmBar.getAttribute("data-thread-tone")).toBe("mentioned");
      const dmBox = (await dmBar.boundingBox())!;
      await page.mouse.click(dmBox.x + dmBox.width - 6, dmBox.y + dmBox.height / 2);
      const dmThreadPane = page.locator(`section[aria-label^="Thread under message ${dmRoot.conv_seq}"]`);
      await dmThreadPane.getByText("Read-only scope").waitFor();
      // Kept to read: no composer, and a way back to the conversation itself.
      expect(await dmThreadPane.getByRole("textbox", { name: "Reply…" }).count()).toBe(0);
      expect(await dmThreadPane.locator("[data-direct-thread-notice] a").getAttribute("href")).toBe(hashForTarget(dm));
      await expect.poll(async () => (await threadsEntry.textContent())?.replace(/\s+/g, "")).toBe("Threads");
      expect(await dmMark.count()).toBe(0);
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
      const threadsRow = mPage.locator("a[data-mobile-threads]");
      await expect.poll(async () => (await threadsRow.textContent())?.replace(/\s+/g, "")).toBe("Threads1");

      // Threads, then the thread, then its back control: the same filter and history entry, and the read thread gone from it.
      await threadsRow.click();
      const historyLength = Number(await mPage.evaluate("history.length"));
      const row = mPage.locator(`a[data-activity-target="${channelThread}"]`);
      await row.click();
      await mPage.locator(`section[aria-label^="Thread under message ${channelRoot.conv_seq}"]`).getByText("Measured on an iPhone: 44px fits.").waitFor();
      await mPage.getByRole("link", { name: "Back to Threads" }).click();
      await expect.poll(() => mPage.evaluate("location.hash")).toBe(THREADS_HASH);
      // It went back to the list's entry rather than pushing the list again.
      expect(await mPage.evaluate("history.length")).toBe(historyLength + 1);
      expect(await mPage.getByRole("button", { name: "Threads", exact: true }).getAttribute("aria-pressed")).toBe("true");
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
    // A thread that only says a Task was made is asked about too (a Task may have ended there, T-1051), and shows no preview.
    const taskRoot = await post(api, channel, "Make this a Task");
    await api("POST", "/api/tasks", { title: "From a message", assignee: agent.handle, home: channel, from_message: { target: channel, seq: taskRoot.conv_seq } });

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const fetched: { readonly url: string; readonly bytes: number }[] = [];
    page.on("response", (response) => {
      if (!response.url().includes("/threads")) return;
      void response.body().then((body) => fetched.push({ url: response.url(), bytes: body.length }), () => undefined);
    });
    // The channel is addressed by its id; the page signs in on another channel first.
    const here = (call: { readonly url: string }) => call.url.includes(`/conversations/${roots[0]!.conversation_id}/`);
    const previewCalls = () => fetched.filter((call) => here(call) && call.url.includes("previews="));
    const listCalls = () => fetched.filter((call) => here(call) && call.url.endsWith("/threads"));
    try {
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const newest = roots.at(-1)!;
      const newestBar = page.locator(`a[data-reply-bar="${newest.conv_seq}"]`);
      // Unread: the last three replies, one line each, and how many more.
      await expect.poll(() => newestBar.locator("[data-reply-preview-line]").count()).toBe(3);
      expect((await newestBar.locator("[data-reply-preview-more]").textContent())?.trim()).toBe("2 more replies");
      const line = newestBar.locator("[data-reply-preview-line]").last();
      expect(await line.textContent()).toContain(`${agent.handle}: TL;DR: 第 5 条回复的结论。`);
      const lineBox = (await line.boundingBox())!;
      expect(lineBox.height).toBeLessThanOrEqual(22);
      expect(await page.locator(`a[data-thread-trigger="${taskRoot.conv_seq}"] [data-reply-preview-line]`).count()).toBe(0);

      await page.waitForLoadState("networkidle");
      const first = { list: listCalls().length, listBytes: listCalls().reduce((sum, call) => sum + call.bytes, 0), previews: previewCalls().length, previewBytes: previewCalls().reduce((sum, call) => sum + call.bytes, 0) };
      console.log(`T-655 first screen: ${first.list} /threads (${first.listBytes} B), ${first.previews} previews (${first.previewBytes} B)`);
      // Loading the channel may take more than one page of messages, so more than one batch; no thread is asked twice.
      const askedSeqs = previewCalls().flatMap((call) => new URL(call.url).searchParams.get("previews")!.split(","));
      expect(new Set(askedSeqs).size).toBe(askedSeqs.length);
      expect(askedSeqs).toHaveLength(31);
      expect(first.previewBytes).toBeLessThan(40_000);

      // A message in another conversation: /threads is fetched again, the previews are not.
      await post(api, `#${workspace.channelName}`, "Somewhere else entirely.", agent.token);
      await expect.poll(() => listCalls().length).toBeGreaterThan(first.list);
      await page.waitForLoadState("networkidle");
      expect(previewCalls().length).toBe(first.previews);
      console.log(`T-655 unrelated message: +${listCalls().length - first.list} /threads (${listCalls().at(-1)!.bytes} B), +0 previews`);

      // A new reply in the oldest thread: its preview alone is fetched again.
      const oldest = roots[0]!;
      await post(api, `${channel}:${oldest.conv_seq}`, "旧话题的新回复", agent.token);
      await expect.poll(() => previewCalls().length).toBe(first.previews + 1);
      expect(previewCalls().at(-1)!.url).toMatch(new RegExp(`previews=${oldest.conv_seq}$`));
      console.log(`T-655 reply in an old thread: 1 previews request (${previewCalls().at(-1)!.bytes} B)`);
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
    } finally {
      await context.close();
    }
  }, 120_000);
});
