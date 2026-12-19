import { expect } from "vitest";

import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const messagesPath = (target: string) => `/api/conversations/${encodeURIComponent(target)}/messages`;

describeWeb("Reading through a channel's unread threads (T-1193)", () => {
  it("lists them from the top bar, mentions first, and goes from each to the next until none is left", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, owner, agent } } = web;
    const channel = `#${channelName}`;
    const post = async (target: string, content: string, token = owner.token) => {
      await api("GET", `${messagesPath(target)}?limit=50`, undefined, token).catch(() => undefined);
      return api<{ message: { conv_seq: number } }>("POST", messagesPath(target), { content }, token);
    };
    // The owner starts three topics, so follows their threads; the agent's replies are what is unread.
    const backup = (await post(channel, "Why did last night's backup take 40 minutes?")).message.conv_seq;
    const header = (await post(channel, "The phone header has too much padding.")).message.conv_seq;
    const release = (await post(channel, "What is left before the release?")).message.conv_seq;
    await post(`${channel}:${backup}`, "The dump went to the slow disk.", agent.token);
    await post(`${channel}:${header}`, `Fixed in the branch. @${owner.handle} can you look?`, agent.token);
    // Long enough that its end is below the fold when it opens at the first new reply.
    const long = "The header keeps its height on every width; the composer below it no longer grows when the keyboard opens. ".repeat(4);
    for (let n = 1; n <= 8; n += 1) await post(`${channel}:${header}`, `${n}. ${long}`, agent.token);
    await post(`${channel}:${release}`, "Only your approval is left.", agent.token);
    await post(`${channel}:${release}`, "CI is green on both.", agent.token);

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`);
      const trigger = page.locator("main header [data-header-unread-threads]");
      await expect.poll(() => trigger.getAttribute("aria-label")).toBe(`3 unread threads in ${channel}, 1 mentions you`);

      await trigger.click();
      const rows = page.locator("[data-unread-thread-row]");
      await rows.first().waitFor();
      // The thread that mentions the reader first, then the latest reply first.
      expect(await rows.evaluateAll((all) => all.map((row) => Number(row.getAttribute("data-unread-thread-row"))))).toEqual([header, release, backup]);
      expect(await rows.first().getAttribute("aria-label")).toBe(`${channel}:${header}, 9 new, mentions you: The phone header has too much padding.`);
      expect(await page.getByRole("menuitem", { name: `${channel}:${release}, 2 new: What is left before the release?` }).count()).toBe(1);

      await rows.first().click();
      const pane = (seq: number) => page.locator(`section[aria-label="Thread under message ${seq} of ${channel}"]`);
      await pane(header).waitFor();
      const next = page.locator("[data-next-unread-thread]");
      // Until its newest reply has been on screen it is still unread: neither "next" nor "done" (T-1193:10).
      const peek = () => api<{ last_seq: number; last_read_seq: number }>("GET", `${messagesPath(`${channel}:${header}`)}?limit=1&peek=true`);
      await page.waitForTimeout(500);
      expect(await page.locator("[data-next-unread-thread], [data-unread-threads-done]").count()).toBe(0);
      const before = await peek();
      expect(before.last_read_seq).toBeLessThan(before.last_seq);
      await pane(header).locator("li[data-conv-seq]").last().scrollIntoViewIfNeeded();
      await expect.poll(() => next.getAttribute("aria-label")).toBe(
        `Next unread thread, 2 left: ${channel}:${release}, 2 new: What is left before the release?`,
      );
      // The open thread is being read: the top bar counts the others.
      await expect.poll(() => trigger.getAttribute("aria-label")).toBe(`2 unread threads in ${channel}`);

      await next.click();
      await pane(release).waitFor();
      await expect.poll(() => next.getAttribute("aria-label")).toBe(
        `Next unread thread, the last one: ${channel}:${backup}, 1 new: Why did last night's backup take 40 minutes?`,
      );
      await next.click();
      await pane(backup).waitFor();
      const done = page.locator("[data-unread-threads-done]");
      await done.waitFor();
      expect(await done.getAttribute("role")).toBe("status");
      expect(await done.textContent()).toBe(`No more unread threads in ${channel}`);
      await trigger.waitFor({ state: "detached" });
      // Each next thread took the place of the one before: one close goes back to the channel.
      await page.getByRole("button", { name: "Close the thread" }).click();
      await expect.poll(() => new URL(page.url()).hash).toBe(`#/c/${channelName}`);
      expect(await page.locator('section[aria-label^="Thread under message"]').count()).toBe(0);

      // All three were read on the way: none is unread on the server, and a thread opened read offers nothing.
      const threads = await api<{ entries: { unread: number }[] }>("GET", "/api/inbox?kind=thread");
      expect(threads.entries.filter((entry) => entry.unread > 0)).toEqual([]);
      await page.goto(`${server.url}/#/c/${channelName}:${header}`);
      await pane(header).waitFor();
      await page.waitForTimeout(300);
      expect(await page.locator("[data-next-unread-thread], [data-unread-threads-done]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("offers the next one in a thread opened by its immutable link, before the channel's name is known (Codex on f643648)", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelId, channelName, owner, agent } } = web;
    const channel = `#${channelName}`;
    const post = async (target: string, content: string, token = owner.token) => {
      await api("GET", `${messagesPath(target)}?limit=50`, undefined, token).catch(() => undefined);
      return api<{ message: { conv_seq: number } }>("POST", messagesPath(target), { content }, token);
    };
    const first = (await post(channel, "Is the nightly build green?")).message.conv_seq;
    const second = (await post(channel, "Who owns the release notes?")).message.conv_seq;
    await post(`${channel}:${first}`, "Green since 06:00.", agent.token);
    await post(`${channel}:${second}`, "Pele does.", agent.token);

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      // The thread inbox is loaded by the time the thread is opened by `<channel id>:<seq>`.
      await page.goto(`${server.url}/#/board`);
      await page.locator("main header [data-header-unread-threads], nav [data-sidebar-threads], nav").first().waitFor();
      await page.waitForTimeout(500);
      await page.goto(`${server.url}/${hashForTarget(`${channelId}:${first}`)}`);
      await expect.poll(() => page.locator("[data-next-unread-thread]").getAttribute("aria-label")).toBe(
        `Next unread thread, the last one: ${channel}:${second}, 1 new: Who owns the release notes?`,
      );
    } finally {
      await context.close();
    }
  }, 60_000);
});
