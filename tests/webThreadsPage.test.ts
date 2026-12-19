/**
 * WebKit coverage of the Threads page (T-1213) beyond reading a thread there (`webThreadReplyBar`): where each row says
 * the thread is, how much it asks of the server for a long list, and the "Next unread" foot of a thread opened from it,
 * which opens the next thread where that thread's row would and fits a phone whatever the channel is called.
 */

import { expect } from "vitest";

import type { MessageDto } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const THREADS_HASH = "#/threads";
/** The longest name a channel may have (32 characters). */
const LONG = "mobile-header-and-composer-check";
/** Unread threads besides the three that mention the reader: more than a screen holds. */
const OTHERS = 22;

/** A lookup of the message a thread is under: one message of its channel, after the one before it. */
const rootLookup = (url: string): boolean => /\/api\/conversations\/[^/]+\/messages\?/.test(url) && /[?&]limit=1(&|$)/.test(url) && /[?&]after=\d+/.test(url);
const originLookup = (url: string): boolean => url.includes("/api/tasks?") && url.includes("origin_message_id=");
const filler = (n: number) => Array.from({ length: n }, (_, index) => `Step ${index + 1} of the check is done.`);
const rowFor = (target: string) => `a[data-thread-row="${target}"]`;
const seqOf = (target: string) => Number(target.slice(target.lastIndexOf(":") + 1));

describeWeb("The Threads page (T-1213)", () => {
  it("says where each thread is, asks only for what is in view, and opens the next thread where its row would", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { owner, agent } = workspace;
    const general = `#${workspace.channelName}`;
    const post = async (target: string, content: string, token?: string) =>
      (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
    await api("POST", "/api/channels", { name: LONG, private: false, members: [`@${agent.handle}`] });
    await api("POST", "/api/channels", { name: "vault", private: true, members: [`@${agent.handle}`] });

    // The owner starts each topic, so follows its thread; the agent's replies are what is unread.
    const thread = async (channel: string, topic: string, replies: readonly string[]) => {
      const root = await post(channel, topic);
      for (const reply of replies) await post(`${channel}:${root.conv_seq}`, reply, agent.token);
      return `${channel}:${root.conv_seq}`;
    };
    const vault = await thread("#vault", "Rotate the vault key before Friday.", ["Rotated on both runners."]);
    const questions: string[] = [];
    let made = "";
    for (let n = 1; n < OTHERS; n += 1) {
      questions.push(await thread(general, `Question ${n} about the release?`, [`Answer ${n}.`]));
      // A Task made from the fourth newest: its row shows the Task once the message it is under is known.
      if (n !== OTHERS - 4) continue;
      const body = { title: "Answer the release question", assignee: agent.handle, from_message: { target: general, seq: seqOf(questions.at(-1)!) } };
      made = (await api<{ task: { ref: string } }>("POST", "/api/tasks", body)).task.ref;
    }
    const tasked = questions.at(-4)!;
    // Three that mention the reader, the latest reply first: the first opens beside the list, the other two at the
    // reply that mentions the reader, deep in each.
    const deep = await thread(general, "Which avatar set do we ship?", [...filler(10), `@${owner.handle} the round set, then?`]);
    const long = await thread(`#${LONG}`, "The header is too tall on phones.", [...filler(10), `@${owner.handle} fixed, can you look?`]);
    const first = await thread(general, "Can you approve the shots?", [`@${owner.handle} both are attached.`]);

    // A phone first: the thread opens as a page, and once it is read its foot names the next one, a long name and all.
    const phone = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await phone.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${THREADS_HASH}`, { waitUntil: "networkidle" });
      const rows = page.locator("a[data-thread-row]");
      await expect.poll(() => rows.evaluateAll((links) => links.slice(0, 3).map((link) => link.getAttribute("data-thread-row")))).toEqual([first, long, deep]);
      const longHref = await page.locator(rowFor(long)).getAttribute("href");
      expect(longHref).toBe(`${hashForTarget(long)}?m=11`);
      await page.locator(rowFor(first)).click();
      const foot = page.locator("[data-next-unread-thread]");
      await foot.waitFor();
      // Where the row would open it: at the reply that mentions the reader.
      expect(await foot.getAttribute("href")).toBe(longHref);
      // The channel's name gives way: the count, what is left and the arrow stay on the line.
      expect(await foot.evaluate((link) => link.scrollWidth <= link.clientWidth)).toBe(true);
      const right = async (selector: string) => {
        const box = await foot.locator(selector).last().boundingBox();
        return box === null ? Number.POSITIVE_INFINITY : box.x + box.width;
      };
      expect(await right("svg")).toBeLessThanOrEqual(390);
      expect(await foot.textContent()).toContain("left");
    } finally {
      await phone.close();
    }

    const desktop = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await desktop.newPage();
      const asked: string[] = [];
      page.on("request", (request) => asked.push(request.url()));
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(general)}`, { waitUntil: "networkidle" });
      asked.length = 0;
      await page.locator('nav[aria-label="Conversations"]').locator(`a[href="${THREADS_HASH}"]`).click();
      // The thread read on the phone is gone; the next opens beside the list, at its mention.
      const pane = (target: string) => page.locator(`section[aria-label^="Thread under message ${target.slice(target.lastIndexOf(":") + 1)} of ${target.slice(0, target.lastIndexOf(":"))}"]`);
      await pane(long).waitFor();
      await page.waitForTimeout(1_500);

      // Where each is: a private channel's lock, not its sign.
      expect(await page.locator(`${rowFor(vault)} [data-thread-place]`).getAttribute("data-thread-place")).toBe("private");
      expect(await page.locator(`${rowFor(deep)} [data-thread-place]`).getAttribute("data-thread-place")).toBe("channel");

      // The open thread's message first, then only the rows near the view, and their Tasks in one request.
      const roots = asked.filter(rootLookup);
      // Asked by the channel's id, as the thread beside the list asks it: once between the two.
      const { channels } = await api<{ channels: { id: string; target: string }[] }>("GET", "/api/channels");
      const longId = channels.find((channel) => channel.target === `#${LONG}`)!.id;
      const openRoot = `/api/conversations/${longId}/messages?`;
      expect(roots[0]).toContain(openRoot);
      expect(new URL(roots[0]!).searchParams.get("after")).toBe(String(seqOf(long) - 1));
      expect(roots.filter((url) => url.includes(openRoot))).toHaveLength(1);
      expect(roots.length).toBeGreaterThan(1);
      // Eight rows or so are in view at 800px: not all 24 of them.
      expect(roots.length).toBeLessThanOrEqual(14);
      // The rows' Tasks in one request naming every one of those messages; the open thread asks for its own two.
      const origins = asked.filter(originLookup).map((url) => new URL(url).searchParams.get("origin_message_id")!.split(","));
      expect(origins.length).toBeLessThanOrEqual(3);
      expect(Math.max(...origins.map((ids) => ids.length))).toBeGreaterThanOrEqual(roots.length - 1);
      // A Task made anywhere asks again once for the rows, not once per thread (and the open thread its own two).
      asked.length = 0;
      await api("POST", "/api/tasks", { title: "Nothing to do with these threads", assignee: agent.handle });
      await page.waitForTimeout(2_000);
      expect(asked.filter(originLookup).length).toBeLessThanOrEqual(3);
      expect(asked.filter(rootLookup)).toEqual([]);

      // Read, its foot goes on to the next where that thread's row would: at the reply that mentions the reader.
      const foot = page.locator("[data-next-unread-thread]");
      await foot.waitFor();
      expect(await foot.getAttribute("href")).toBe(await page.locator(rowFor(deep)).getAttribute("href"));
      await foot.click();
      const mention = pane(deep).locator('li[data-conv-seq="11"]');
      await mention.waitFor();
      await expect.poll(async () => {
        const [box, view] = [await mention.boundingBox(), page.viewportSize()];
        return box !== null && view !== null && box.y >= 0 && box.y + box.height <= view.height;
      }).toBe(true);
      expect(await page.evaluate("decodeURIComponent(location.hash)")).toBe(`${THREADS_HASH}?pane=${hashForTarget(deep).slice(1)}?m=11`);
    } finally {
      await desktop.close();
    }

    // The newest question's message cannot be had: the other rows near the view still get theirs, and their Tasks.
    const failing = questions.at(-1)!;
    const broken = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await broken.newPage();
      const asked: string[] = [];
      page.on("request", (request) => asked.push(request.url()));
      const isFailing = (url: URL) =>
        rootLookup(url.href) && url.searchParams.get("after") === String(seqOf(failing) - 1) &&
        (url.pathname.includes(workspace.channelId) || url.pathname.includes(encodeURIComponent(general)));
      await page.route(isFailing, (route) =>
        route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND", message: "No such message." } }) }));
      await signIn(page);
      await page.goto(`${server.url}/${THREADS_HASH}`, { waitUntil: "networkidle" });
      const rows = page.locator("a[data-thread-row]");
      await expect.poll(() => rows.first().getAttribute("data-thread-row")).toBe(failing);
      await page.locator(`${rowFor(tasked)} [data-thread-task="${made}"]`).waitFor();
      expect(asked.filter((url) => rootLookup(url) && !isFailing(new URL(url))).length).toBeGreaterThanOrEqual(3);
      // Its own row reads as the thread inbox has it.
      expect(await rows.first().textContent()).toContain(`Question ${OTHERS - 1} about the release?`);
    } finally {
      await broken.close();
    }
  }, 180_000);
});
