/**
 * WebKit coverage of the Threads page (T-1213) beyond reading a thread there (`webThreadReplyBar`): where each row says
 * the thread is, how much it asks of the server for a long list, and the "Next unread" foot of a thread opened from it,
 * which opens the next thread where that thread's row would and fits a phone whatever the channel is called. Its All
 * (T-1241): the threads the reader follows, read ones too, a view of its own that keeps the thread open beside it.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { MessageDto } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// It counts the threads there are, and makes channels under fixed names.
const it = webTests({ ownPier: true });

const THREADS_HASH = "#/threads";
/** The longest name a channel may have (32 characters). */
const LONG = "mobile-header-and-composer-check";
/** Unread threads besides the three that mention the reader: more than a screen holds. */
const OTHERS = 22;

/** A lookup of the message a thread is under: one message of its channel, after the one before it. */
const rootLookup = (url: string): boolean => /\/api\/conversations\/[^/]+\/messages\?/.test(url) && /[?&]limit=1(&|$)/.test(url) && /[?&]after=\d+/.test(url);
const originLookup = (url: string): boolean => url.includes("/api/tasks?") && url.includes("origin_message_id=");
/** How many messages each of these lookups names. */
const originsNamed = (urls: readonly string[]) => urls.filter(originLookup).map((url) => new URL(url).searchParams.get("origin_message_id")!.split(",").length);
const filler = (n: number) => Array.from({ length: n }, (_, index) => `Step ${index + 1} of the check is done.`);
const rowFor = (target: string) => `a[data-thread-row="${target}"]`;
const seqOf = (target: string) => Number(target.slice(target.lastIndexOf(":") + 1));
/** Unread or All (T-1241). */
const views = (page: Page) => page.locator('nav[aria-label="Which threads to list"]');
/** The threads the page lists, in order. */
const listed = (page: Page) => page.locator("a[data-thread-row]").evaluateAll((links) => links.map((link) => link.getAttribute("data-thread-row")));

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
      await page.evaluate(`location.hash = ${JSON.stringify(hashForTarget(general))}`);
      // The channel asks for the Tasks of its own messages once they are drawn: before the count starts (T-1788).
      await expect.poll(() => Math.max(0, ...originsNamed(asked))).toBeGreaterThan(OTHERS);
      asked.length = 0;
      await page.locator('nav[aria-label="Conversations"]').locator(`a[href="${THREADS_HASH}"]`).click();
      // The thread read on the phone is gone; the next opens beside the list, at its mention.
      const pane = (target: string) => page.locator(`section[aria-label^="Thread under message ${target.slice(target.lastIndexOf(":") + 1)} of ${target.slice(0, target.lastIndexOf(":"))}"]`);
      await pane(long).waitFor();
      // The rows' Tasks are asked for after their messages, and the open thread's own two around then: on a busy machine
      // late, and one still to come would count below as asked again. Then time for one too many to show.
      await expect.poll(() => {
        const named = originsNamed(asked);
        return named.length >= 3 && Math.max(...named) >= asked.filter(rootLookup).length - 1;
      }).toBe(true);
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
      const origins = originsNamed(asked);
      expect(origins.length).toBeLessThanOrEqual(3);
      expect(Math.max(...origins)).toBeGreaterThanOrEqual(roots.length - 1);
      // A Task made anywhere asks again once for the rows, not once per thread (and the open thread its own two).
      asked.length = 0;
      // Give it to a person. A change to an agent's waiting wakes can send a second task:updated of its own.
      await api("POST", "/api/tasks", { title: "Nothing to do with these threads", assignee: owner.handle });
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

  it("lists the threads followed under All, read ones too, as a view of its own that keeps the open thread (T-1241)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = "#history";
    await api("POST", "/api/channels", { name: "history", private: false, members: [`@${agent.handle}`] });
    const post = async (target: string, content: string, token?: string) =>
      (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
    const thread = async (topic: string, reply: string, token?: string) => {
      const root = await post(channel, topic, token);
      return { target: `${channel}:${root.conv_seq}`, reply: await post(`${channel}:${root.conv_seq}`, reply, agent.token) };
    };
    // The owner started it and has read the answer.
    const read = await thread("Did the nightly backup finish?", "Yes, at 04:10, in six minutes.");
    await api("POST", `/api/conversations/${encodeURIComponent(read.target)}/read`, { up_to_seq: read.reply.conv_seq });
    // The owner started it; the answer is unread, and newer.
    const unread = (await thread("Which runner is slow today?", "The mini, at load 30.")).target;
    // Only the agent is in it: the owner follows it neither way.
    const others = (await thread("The CI cache key changed.", "First builds will be slow.", agent.token)).target;

    const desktop = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await desktop.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${THREADS_HASH}`, { waitUntil: "networkidle" });
      await expect.poll(() => listed(page)).toContain(unread);
      expect(await listed(page)).not.toContain(read.target);
      // Wide, a thread opened beside the list; switching views keeps it there, as it was shown, both ways.
      const paneParam = () => page.evaluate("new URLSearchParams(location.hash.split('?')[1] ?? '').get('pane')");
      const shown = () => page.locator("[data-side-pane]").getAttribute("data-side-pane");
      await expect.poll(paneParam).not.toBeNull();
      await expect.poll(shown).toBe("docked");
      const open = await paneParam();
      expect(await views(page).locator('a[aria-current="page"]').textContent()).toBe("Unread");
      await views(page).getByRole("link", { name: "All" }).click();
      await page.waitForURL(/#\/threads\?view=all/);
      expect(await paneParam()).toBe(open);
      await page.waitForTimeout(300);
      expect(await shown()).toBe("docked");
      await views(page).getByRole("link", { name: "Unread" }).click();
      await expect.poll(() => page.evaluate("location.hash.includes('view=all')")).toBe(false);
      await page.waitForTimeout(300);
      expect([await paneParam(), await shown()]).toEqual([open, "docked"]);
      // Floated by hand, it stays floating.
      await page.getByRole("button", { name: "Float over page" }).click();
      await expect.poll(shown).toBe("floating");
      await views(page).getByRole("link", { name: "All" }).click();
      await page.waitForURL(/#\/threads\?view=all/);
      await page.waitForTimeout(300);
      expect([await paneParam(), await shown()]).toEqual([open, "floating"]);
      await page.reload({ waitUntil: "networkidle" });
      expect([await paneParam(), await shown()]).toEqual([open, "floating"]);
      await page.getByRole("button", { name: "Show side by side" }).click();
      await expect.poll(shown).toBe("docked");
      await expect.poll(() => listed(page)).toContain(read.target);

      // A Task opened beside All, from a link: closing it leaves All as it was.
      const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Check the backup timings", assignee: agent.handle });
      await page.goto(`${server.url}/${THREADS_HASH}?view=all&task=${task.ref}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: `Close ${task.ref}` }).click();
      await page.waitForURL(/#\/threads\?view=all$/);
      expect(await views(page).locator('a[aria-current="page"]').textContent()).toBe("All");
      const all = await listed(page);
      expect(all).not.toContain(others);
      // The latest reply first, whether read or not; a read one says so only by how it looks.
      expect(all.indexOf(unread)).toBeLessThan(all.indexOf(read.target));
      const readRow = page.locator(rowFor(read.target));
      expect(await readRow.getAttribute("data-read")).toBe("true");
      expect(await readRow.textContent()).not.toContain("Read");
      expect(await readRow.textContent()).toContain("Yes, at 04:10");

      // A place of its own: a reload stays on All, and Unread goes back.
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => listed(page)).toContain(read.target);
      expect(await views(page).locator('a[aria-current="page"]').textContent()).toBe("All");
      await views(page).getByRole("link", { name: "Unread" }).click();
      await expect.poll(() => page.evaluate("location.hash.includes('view=all')")).toBe(false);
      await expect.poll(() => listed(page)).not.toContain(read.target);
    } finally {
      await desktop.close();
    }

    // On a phone, a thread opened from All goes back to All.
    const phone = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await phone.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${THREADS_HASH}?view=all`, { waitUntil: "networkidle" });
      await page.locator(rowFor(read.target)).click();
      await page.waitForURL(`**/${hashForTarget(read.target)}`);
      await page.locator('[aria-label="Back to Threads"]').locator("visible=true").first().click();
      await page.waitForURL(/#\/threads\?view=all$/);
      await expect.poll(() => listed(page)).toContain(read.target);
    } finally {
      await phone.close();
    }
  }, 120_000);
});
