/**
 * WebKit coverage of T-1051: what Tasks reported in a thread is read where the thread is listed, its reply bar in the
 * channel or its row in Activity or Threads, and being seen there for a moment clears it from every place that counts it. A Task
 * that waits for the reader, and a thread with a reply, stay unread until they are answered or opened.
 */

import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import type { InboxResponse, MessageDto, TaskDto } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

const THREADS_HASH = "#/threads";

const helpers = (api: WebApi, agent: { readonly handle: string; readonly token: string }, channel: string) => {
  const post = async (target: string, content: string, token?: string) =>
    (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
  const update = (ref: string, body: object) => api("PATCH", `/api/tasks/${ref}`, body, agent.token);
  const makeTask = async (seq: number, title: string) => {
    const { task } = await api<{ task: TaskDto }>("POST", "/api/tasks", { title, assignee: agent.handle, from_message: { target: channel, seq } }, agent.token);
    await update(task.ref, { status: "in_progress" });
    return task.ref;
  };
  const unreadOf = async (seq: number) => {
    const inbox = await api<InboxResponse>("GET", "/api/inbox?kind=thread");
    return inbox.entries.find((entry) => entry.conversation.target === `${channel}:${seq}`)?.unread ?? 0;
  };
  return { post, update, makeTask, unreadOf };
};

describeWeb("Task reports read in place in WebKit (T-1051)", () => {
  it("clears endings seen under their message, keeps them readable, and leaves a question and a reply unread", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent, owner } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = helpers(api, agent, channel);

    // Only made; four endings; a question; and a reply before an ending.
    const made = await post(channel, "Only made.");
    const madeRef = await makeTask(made.conv_seq, "Just made");
    const ended = await post(channel, "Four parts.");
    const parts: string[] = [];
    for (const n of [1, 2, 3, 4]) parts.push(await makeTask(ended.conv_seq, `Part ${n}`));
    const asked = await post(channel, "Ask me first.");
    const askedRef = await makeTask(asked.conv_seq, "Deploy");
    const mixed = await post(channel, "And this one?");
    const mixedRef = await makeTask(mixed.conv_seq, "Mixed");

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 1000 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const bar = (seq: number) => page.locator(`a[data-reply-bar="${seq}"]`);
      const reports = (seq: number) => bar(seq).locator("[data-task-report]").allTextContents();
      const threadsEntry = page.locator('nav[aria-label="Conversations"]').locator(`a[href="${THREADS_HASH}"]`);
      const threadsText = async () => (await threadsEntry.textContent())?.replace(/\s+/g, "");
      // That a Task was made is not news: the message has its Task's chip, and no reply bar.
      await page.locator(`li[data-conv-seq="${made.conv_seq}"] [data-origin-task="${madeRef}"]`).waitFor();
      expect(await threadsText()).toBe("Threads");
      expect(await bar(made.conv_seq).count()).toBe(0);

      await update(askedRef, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I deploy build 41?" });
      await post(`${channel}:${mixed.conv_seq}`, "I found something odd.", agent.token);
      await update(mixedRef, { status: "done", result: "Fixed it anyway." });
      for (const [n, ref] of parts.entries()) await update(ref, { status: "done", result: `Part ${n + 1} is in.` });

      // Seen without opening anything: read by twos and threes as they come, all four still there to read, in order.
      await expect.poll(() => unreadOf(ended.conv_seq), { timeout: 15_000 }).toBe(0);
      await expect.poll(() => bar(ended.conv_seq).getAttribute("data-thread-tone")).toBe("read");
      expect(await reports(ended.conv_seq)).toEqual(parts.map((ref, n) => `${ref} is done: Part ${n + 1} is in.`));
      expect(await page.evaluate("location.hash")).toBe(hashForTarget(channel));

      // As long in view, the question and the thread with a reply are as unread as before.
      expect(await reports(asked.conv_seq)).toEqual([`${askedRef} waits for your approval: May I deploy build 41?`]);
      expect(await bar(asked.conv_seq).getAttribute("data-thread-tone")).toBe("unread");
      expect(await unreadOf(asked.conv_seq)).toBe(1);
      expect(await bar(mixed.conv_seq).textContent()).toContain("1 reply · 2 new");
      expect(await bar(mixed.conv_seq).textContent()).toContain("I found something odd.");
      expect(await reports(mixed.conv_seq)).toEqual([`${mixedRef} is done: Fixed it anyway.`]);
      expect(await unreadOf(mixed.conv_seq)).toBe(2);
      await expect.poll(threadsText).toBe("Threads2");

      // Answered, the question is no news any more, and nothing was opened for it.
      await api("POST", `/api/tasks/${askedRef}/approve`, {});
      await expect.poll(threadsText).toBe("Threads1");
      await expect.poll(() => reports(asked.conv_seq)).toEqual([]);

      // Another visit: the last ending is still under the message.
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => reports(ended.conv_seq)).toEqual([`${parts[3]} is done: Part 4 is in.`]);

      // At work again, it is not said to be done, though nothing new is in the thread; done again, it is.
      await update(parts[3]!, { status: "todo" });
      await expect.poll(() => reports(ended.conv_seq)).toEqual([]);
      await update(parts[3]!, { status: "in_progress" });
      await update(parts[3]!, { status: "done", result: "Part 4 is in, with its tests." });
      await expect.poll(() => reports(ended.conv_seq)).toEqual([`${parts[3]} is done: Part 4 is in, with its tests.`]);
      await expect.poll(() => unreadOf(ended.conv_seq), { timeout: 15_000 }).toBe(0);
      await update(parts[3]!, { status: "todo" });
      await expect.poll(() => reports(ended.conv_seq)).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("shows how each report begins before it is read, in the narrowest list with one line a message and beside many old replies (T-1538:16)", async ({
    web: { api, browser, database, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = helpers(api, agent, channel);
    const repliers = await database.db.transaction(async (tx) => {
      const made = [await createActor(tx, "agent"), await createActor(tx, "agent"), await createActor(tx, "agent")];
      await tx.insert(schema.conversationMembers).values(made.map(({ id }) => ({ conversationId: workspace.channelId, actorId: id })));
      return made;
    });
    const daysAgo = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    const threads: { readonly seq: number; readonly refs: readonly string[] }[] = [];
    for (const replies of [3, 12]) {
      const { conv_seq: seq } = await post(channel, `Please confirm, with ${replies} replies.`);
      const refs = [await makeTask(seq, "One"), await makeTask(seq, "Two")];
      let last = 0;
      for (let n = 0; n < replies; n += 1) {
        const reply = await post(`${channel}:${seq}`, `Reply ${n + 1}.`, repliers[n % 3]!.token);
        last = reply.conv_seq;
        await database.db.insert(schema.messages)
          .values({ id: reply.id, conversationId: reply.conversation_id, convSeq: last, senderId: reply.sender_id, kind: "chat", content: reply.content, createdAt: daysAgo })
          .onConflictDoUpdate({ target: schema.messages.id, set: { createdAt: daysAgo } });
      }
      await api("POST", `/api/conversations/${encodeURIComponent(`${channel}:${seq}`)}/read`, { up_to_seq: last });
      threads.push({ seq, refs });
    }

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      await page.locator("main [data-message-scroller]").locator("..").evaluate((node) => { (node as unknown as { style: Record<string, string> }).style.width = "544px"; });
      // What is read waits, so that the lines are measured as they are while they count as unread.
      const reading = Promise.withResolvers<void>();
      await page.route(/\/read$/, async (route) => { await reading.promise; await route.continue(); });
      for (const { seq, refs } of threads) {
        for (const ref of refs) await update(ref, { status: "done", result: "Both sides have the same numbers, so it is safe to release." });
        const bar = page.locator(`a[data-reply-bar="${seq}"]`);
        const lines = bar.locator("[data-task-report]");
        await expect.poll(() => lines.count()).toBe(2);
        expect(await bar.getAttribute("data-thread-tone")).toBe("unread");
        const box = (await bar.boundingBox())!;
        for (const [n, ref] of refs.entries()) {
          const line = lines.nth(n);
          expect(await line.textContent()).toContain(`${ref} is done: Both sides`);
          // Room for the number, what became of it and how its words begin: the text alone is there however little shows.
          const shown = (await line.boundingBox())!;
          expect(shown.width).toBeGreaterThanOrEqual(280);
          expect(shown.x).toBeGreaterThanOrEqual(box.x);
          expect(shown.x + shown.width).toBeLessThanOrEqual(box.x + box.width);
        }
      }
      reading.resolve();
      for (const { seq } of threads) await expect.poll(() => unreadOf(seq), { timeout: 15_000 }).toBe(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("reads nothing out of view or scrolled past, nor what a reply joins before its time is up", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = helpers(api, agent, channel);
    const above = await post(channel, "Far above.");
    const aboveRef = await makeTask(above.conv_seq, "Far above");
    for (let n = 0; n < 30; n += 1) await post(channel, `Filler ${n}\n\nwith a second paragraph.`);
    const last = await post(channel, "At the end.");
    const lastRef = await makeTask(last.conv_seq, "At the end");

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 700 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      const line = (seq: number) => page.locator(`a[data-reply-bar="${seq}"] [data-task-report]`);
      await update(aboveRef, { status: "done", result: "Above is in." });
      await update(lastRef, { status: "done", result: "The end is in." });
      await line(last.conv_seq).waitFor();
      // A reply comes within the second: the thread is then read by opening it.
      await post(`${channel}:${last.conv_seq}`, "One more thing.", agent.token);
      await expect.poll(() => page.locator(`a[data-reply-bar="${last.conv_seq}"]`).textContent()).toContain("One more thing.");
      await page.waitForTimeout(2_000);
      expect(await unreadOf(last.conv_seq)).toBeGreaterThanOrEqual(1);
      expect(await unreadOf(above.conv_seq)).toBe(1);

      await line(above.conv_seq).scrollIntoViewIfNeeded();
      await expect.poll(() => unreadOf(above.conv_seq), { timeout: 10_000 }).toBe(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("stops asking on a Threads row once the request is approved elsewhere, and keeps the row (T-1213:17)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent, owner } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask } = helpers(api, agent, channel);
    const root = await post(channel, "Can we deploy build 41 today?");
    const ref = await makeTask(root.conv_seq, "Deploy build 41");
    await update(ref, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I deploy build 41?" });
    const target = `${channel}:${root.conv_seq}`;

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${THREADS_HASH}`, { waitUntil: "networkidle" });
      const row = page.locator(`a[data-thread-row="${target}"]`);
      // Asking is not read by being seen.
      await expect.poll(() => row.locator("[data-task-report]").allTextContents()).toEqual([`${ref} waits for your approval: May I deploy build 41?`]);
      await page.waitForTimeout(1_500);
      expect(await row.getAttribute("data-read")).toBeNull();

      // Approved on another device: the row stays, read, and asks nothing any more. Its agent is called, on a machine
      // that is not connected here.
      await api("POST", `/api/tasks/${ref}/approve`, {});
      await expect.poll(() => row.getAttribute("data-read")).toBe("true");
      await expect.poll(() => row.locator("[data-task-report]").count()).toBe(0);
      await expect.poll(() => row.locator(`[data-thread-task="${ref}"]`).textContent()).toContain("machine offline");
    } finally {
      await context.close();
    }
  }, 120_000);

  it("keeps an ending read on a Threads row there as the next one comes in (Codex on 1a65608)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = helpers(api, agent, channel);
    const root = await post(channel, "Two parts to the header fix.");
    const [one, two] = [await makeTask(root.conv_seq, "Header height"), await makeTask(root.conv_seq, "Composer growth")];
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await update(one, { status: "done", result: "The header is 44px." });
      await page.goto(`${server.url}/${THREADS_HASH}`, { waitUntil: "networkidle" });
      const row = page.locator(`a[data-thread-row="${channel}:${root.conv_seq}"]`);
      const lines = () => row.locator("[data-task-report]").allTextContents();
      await expect.poll(() => row.getAttribute("data-read"), { timeout: 15_000 }).toBe("true");
      expect(await lines()).toEqual([`${one} is done: The header is 44px.`]);

      // The next ending makes the thread unread again; the inbox gives only it, and the row keeps the first above it.
      await update(two, { status: "done", result: "The composer no longer grows." });
      await expect.poll(lines).toEqual([`${one} is done: The header is 44px.`, `${two} is done: The composer no longer grows.`]);
      await expect.poll(() => unreadOf(root.conv_seq), { timeout: 15_000 }).toBe(0);
      await expect.poll(() => row.getAttribute("data-read")).toBe("true");
      expect(await lines()).toEqual([`${one} is done: The header is 44px.`, `${two} is done: The composer no longer grows.`]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("reads an ending on its row in Activity and in Threads, where the row stays until the reader leaves", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const { post, update, makeTask, unreadOf } = helpers(api, agent, channel);
    const root = await post(channel, "Which header height should phones get?");
    const ref = await makeTask(root.conv_seq, "Header height");
    const target = `${channel}:${root.conv_seq}`;

    for (const [hash, viewport] of [
      ["#/activity", { width: 1280, height: 800 }],
      [THREADS_HASH, { width: 375, height: 812 }],
    ] as const) {
      const context = await browser.newContext({ serviceWorkers: "block", viewport });
      const page = await context.newPage();
      try {
        await signIn(page);
        // The channel or Threads opened on sign-in can read a visible report before we visit the row under test.
        await page.goto("about:blank");
        await update(ref, { status: "done", result: `The header is 44px at ${viewport.width}.` });
        expect(await unreadOf(root.conv_seq)).toBe(1);
        await page.goto(`${server.url}/${hash}`, { waitUntil: "networkidle" });
        const threads = hash === THREADS_HASH;
        const row = page.locator(threads ? `a[data-thread-row="${target}"]` : `a[data-activity-target="${target}"]`);
        await expect.poll(() => unreadOf(root.conv_seq), { timeout: 15_000 }).toBe(0);
        if (threads) await expect.poll(() => row.getAttribute("data-read")).toBe("true");
        else await expect.poll(() => row.getAttribute("data-highlighted")).toBeNull();
        expect(await row.locator("[data-task-report]").allTextContents()).toEqual([`${ref} is done: The header is 44px at ${viewport.width}.`]);
        if (threads) {
          // Reopened elsewhere, which says nothing in the thread: the kept row stops saying it is done (T-1213:12).
          await update(ref, { status: "todo" });
          await expect.poll(() => row.locator("[data-task-report]").count()).toBe(0);
          await expect.poll(() => row.locator(`[data-thread-task="${ref}"]`).textContent()).toContain("machine offline");
          expect(await row.getAttribute("data-read")).toBe("true");
        }

        await page.goto(`${server.url}/${hashForTarget(channel)}`);
        await page.locator(`li[data-conv-seq="${root.conv_seq}"]`).waitFor();
        await page.goto(`${server.url}/${hash}`);
        // Once the list has loaded again, the row is gone from it.
        // The file's other tests may leave threads of their own unread here, so the list need not be empty.
        if (threads) await page.locator('ul[aria-label="Unread threads"]').or(page.getByText("No unread threads.")).waitFor();
        else await expect.poll(() => page.locator(".activity-list").textContent()).not.toContain("Loading…");
        await expect.poll(() => row.count()).toBe(0);
      } finally {
        await context.close();
      }
      // Threads, the last, reopened it already.
      if (hash !== THREADS_HASH) await update(ref, { status: "todo" });
      await update(ref, { status: "in_progress" });
    }
  }, 120_000);
});
