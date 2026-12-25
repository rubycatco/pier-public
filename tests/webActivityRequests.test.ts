import { expect } from "vitest";

import type { Route } from "playwright";

import { conversationMembers } from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { inboxAttentionCount, type AskOwnerResponse, type DocResponse, type InboxEntry, type InboxResponse, type MessageDto, type TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** The side pane shows a conversation at this message. */
const shownAt = (seq: number) => new RegExp(`[?&]m=${seq}(?!\\d)`);

describeWeb("Responding from Activity", () => {
  it("distinguishes an incomplete waiting list from an empty one", async ({ web }) => {
    const { browser, server, signIn } = web;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const route = "**/api/tasks?waiting_for=me*";
      await page.route(route, (request) => request.fulfill({ json: { tasks: [], truncated: true } }));
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      await page.getByText("Some live information is unavailable.").waitFor();
      const waiting = page.getByRole("region", { name: "Waiting on you" });
      const heading = waiting.getByRole("heading");
      expect(await heading.textContent()).toContain("…");
      await page.unroute(route);
      await page.reload();
      await expect.poll(() => heading.textContent()).toContain("0");
      expect(await waiting.locator("[data-request-target]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("moves a confirmed zero into the phone header and leaves the whole width for long titles", async ({ web }) => {
    const { browser, server, signIn } = web;
    const context = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const inbox = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await signIn(page);
      const title = "Editorial components on phones · 改进 Markdown 和表格预览";
      const entry: InboxEntry = {
        conversation: { id: crypto.randomUUID(), kind: "task", name: null, target: "T-42" },
        unread: 12, unread_capped: false, mentioned: false, last_chat_at: new Date().toISOString(),
        task: { title, status: "done", assignee: null, waiting_for: null, waiting_for_kind: null, waiting_note: null, waiting_on: null },
        home: "#studio", private: true,
        last_message: { sender_handle: "keel", kind: "event", text: "in progress → done; result: Ready to preview." },
      };
      await page.route("**/api/inbox?include_read=*", (route) => route.fulfill({ json: { entries: [entry] } }));
      await page.route("**/api/inbox", async (route) => {
        await inbox.promise;
        await route.fulfill({ json: { entries: [entry] } });
      });
      await page.goto(`${server.url}/#/activity`);
      await page.reload();
      const row = page.locator('[data-activity-target="T-42"]');
      await row.waitFor();
      const waiting = page.getByRole("region", { name: "Waiting on you" });
      expect(await waiting.getByRole("heading").textContent()).toContain("…");
      const only = page.locator("main header").getByRole("button", { name: "Show only Waiting on you (0)" });
      expect(await only.count()).toBe(0);
      inbox.resolve();
      await only.waitFor();
      expect(await waiting.count()).toBe(0);
      expect(await page.locator("main header").innerText()).toContain("1 unread");
      expect(await row.textContent()).toContain("Ready to preview.");
      expect(await row.textContent()).not.toContain("in progress → done");
      expect(await row.textContent()).toContain("Private channel");
      await page.evaluate("document.fonts.ready");
      const heading = (await row.getByText(title, { exact: true }).boundingBox())!;
      const badge = (await row.locator('[aria-label="12 unread"]').boundingBox())!;
      expect(heading.width).toBeGreaterThanOrEqual(290);
      expect(heading.height).toBeGreaterThan(30);
      expect(heading.height).toBeLessThanOrEqual(46);
      expect(heading.y).toBeGreaterThanOrEqual(badge.y + badge.height);
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(320);

      await only.tap();
      await waiting.getByRole("button", { name: "Show all activity" }).tap();
      await row.waitFor();
      await only.waitFor();
      await page.getByRole("button", { name: "Unread & waiting" }).tap();
      expect(await page.getByRole("button", { name: "Unread & waiting" }).getAttribute("aria-pressed")).toBe("false");
    } finally {
      inbox.resolve();
      await context.close();
    }
  }, 60_000);

  it("fits thirteen requests above the phone navigation and answers a short question in place", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    const pr = "https://github.com/example/pier/pull/42";
    const ask = async (title: string, note: string, approval = false) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      const path = `/api/tasks/${task.ref}`;
      await api("PATCH", path, { status: "in_progress" }, agent.token);
      const waiting = await api<TaskResponse>("PATCH", path, {
        status: "waiting", waiting_for: owner.handle, waiting_note: note, waiting_on: approval ? "approval" : "answer",
        waiting_options: approval
          ? [{ text: "Ship", decision: "approved" }, { text: "Hold", decision: "declined" }]
          : [{ text: "List" }, { text: "Grid" }],
      }, agent.token);
      return waiting.task;
    };
    const first = await ask("Pick a layout", "Which layout?");
    const second = await ask("Ship", `May I release this? (${pr}1)`, true);
    const third = await ask("Merge", `Please merge PR #42 (${pr}).`);
    const more = [];
    for (let i = 0; i < 10; i++) {
      more.push(await ask(`Task ${i} with a long title. ${"More details. ".repeat(6)}`, "请确认要使用哪个版本？".repeat(12)));
    }
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/inbox`);
      const section = page.getByRole("region", { name: "Waiting on you" });
      const targets = section.locator("[data-activity-target]");
      const only = section.getByRole("button", { name: "Waiting on you (13)" });
      await only.waitFor();
      expect(await targets.count()).toBe(13);
      expect(await targets.first().getAttribute("data-activity-target")).toBe(first.ref);
      expect(await section.locator("[data-waiting-option]").count()).toBe(0);
      expect(await section.getByRole("link", { name: `Open PR #42 on GitHub for ${third.ref}` }).getAttribute("href")).toBe(pr);
      await page.evaluate("document.fonts.ready");
      const bottom = await targets.last().boundingBox();
      expect(bottom!.y + bottom!.height).toBeLessThanOrEqual((await page.locator("[data-mobile-bottom-nav]").boundingBox())!.y);
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(375);
      await only.tap();
      expect(await page.getByRole("heading", { name: "Other activity" }).count()).toBe(0);
      await page.keyboard.press("j");
      expect(await page.evaluate("document.activeElement?.dataset.activityTarget")).toBe(first.ref);

      for (const task of more) await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      const choose = section.getByRole("button", { name: "Answer: Grid" });
      await choose.waitFor();
      // The PR needs context. Approval buttons belong only in the full request.
      expect(await section.locator("[data-waiting-option]").count()).toBe(2);
      await section.getByRole("button", { name: "Other…" }).tap();
      await page.locator(`[data-task-waiting="${first.ref}"]`).getByRole("textbox", { name: "Answer" }).waitFor();
      await page.goBack();
      await choose.waitFor();
      // The list can still move while the page is read again.
      await page.waitForTimeout(600);
      const reply = page.waitForRequest(`**/api/tasks/${first.ref}/answer`);
      await choose.tap();
      expect((await reply).postDataJSON()).toEqual({ answer: "Grid", waiting_event_id: first.waiting_event_id });
      await expect.poll(() => targets.count()).toBe(2);
      expect(page.url()).toBe(`${server.url}/#/inbox`);
      expect((await api<TaskResponse>("GET", `/api/tasks/${first.ref}`)).task.status).toBe("in_progress");
      const review = section.locator(`[data-activity-target="${second.ref}"]`);
      expect(await review.textContent()).toContain("Review");
      await review.tap();
      await page.locator(`[data-task-waiting="${second.ref}"]`).getByRole("button", { name: "Approve: Ship" }).waitFor();
      expect((await api<TaskResponse>("GET", `/api/tasks/${second.ref}`)).task.status).toBe("waiting");
    } finally {
      await context.close();
    }
  }, 90_000);

  it("opens direct reviews in Comments without changing the saved pane preference", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Guide", content: "Read these steps.\n\n".repeat(60) });
    const context = await browser.newContext({ viewport: { width: 1366, height: 830 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.evaluate('localStorage.setItem("pier.docCommentsCollapsed", "1")');
      for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 830 });
        await api("POST", `/api/docs/${doc.ref}/comments`, { body: `@${owner.handle} please review at ${width}.` }, agent.token);
        await page.goto(`${server.url}/#/activity`);
        await page.locator(`[data-request-target="${doc.ref}"] a`).click();
        const comments = page.getByRole("complementary", { name: "Comments" });
        await comments.getByText(new RegExp(`review at ${width}`)).waitFor();
        await expect.poll(async () => (await comments.boundingBox())?.y).toBeLessThan(760);
        expect(await page.evaluate('localStorage.getItem("pier.docCommentsCollapsed")')).toBe("1");
        await page.getByRole("link", { name: "Back to Activity" }).click();
        await page.waitForURL("**/#/activity");
      }
    } finally {
      await context.close();
    }
  }, 60_000);
  it("shows a mention apart from the questions, as its newest message, and opens its Task there; a closed Task's is only unread (T-585)", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, owner } } = web;
    const say = async (ref: string, content: string) =>
      (await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/${ref}/messages`, { content, force: true }, agent.token)).message.conv_seq;
    const { task: asked } = await api<TaskResponse>("POST", "/api/tasks", { title: "Pick a colour", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${asked.ref}`, { status: "in_progress" }, agent.token);
    await api("PATCH", `/api/tasks/${asked.ref}`, { status: "waiting", waiting_for: owner.handle, waiting_on: "answer", waiting_note: "Red or blue?" }, agent.token);
    const { task: busy } = await api<TaskResponse>("POST", "/api/tasks", { title: "Ship the release", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${busy.ref}`, { status: "in_progress" }, agent.token);
    await say(busy.ref, `@${owner.handle} the first build failed`);
    const second = await say(busy.ref, `@${owner.handle} the second build is green, please look`);
    for (let i = 0; i < 30; i++) await say(busy.ref, `Log line ${i}`);
    const { task: closed } = await api<TaskResponse>("POST", "/api/tasks", { title: "Old work", assignee: agent.handle });
    await api("PATCH", `/api/tasks/${closed.ref}`, { status: "in_progress" }, agent.token);
    await say(closed.ref, `@${owner.handle} please approve below`);
    await api("PATCH", `/api/tasks/${closed.ref}`, { status: "done", result: "Merged." }, agent.token);

    const context = await browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const section = page.getByRole("region", { name: "Waiting on you" });
      const mentions = section.locator("[data-activity-mentions]");
      const row = mentions.locator(`[data-activity-target="${busy.ref}"]`);
      await row.waitFor();
      // The question stays in its own box; the mention row says who, what and where, and links to that message.
      expect(await mentions.locator(`[data-activity-target="${asked.ref}"]`).count()).toBe(0);
      expect(await section.locator(`[data-activity-target="${asked.ref}"]`).count()).toBe(1);
      const text = await row.textContent();
      expect(text).toContain(`@${agent.handle} mentioned you`);
      expect(text).toContain("Ship the release");
      expect(text).toContain("the second build is green");
      expect(text).not.toContain("Log line");
      expect(await row.getAttribute("href")).toBe(`#/t/${busy.ref}?m=${second}`);
      // A closed Task's mention waits on nobody: it is only unread, below.
      expect(await section.locator(`[data-activity-target="${closed.ref}"]`).count()).toBe(0);
      await page.locator(`[data-activity-day="Today"] [data-activity-target="${closed.ref}"]`).waitFor();
      expect(await page.getByRole("heading", { name: "Unread", exact: true }).count()).toBe(0);
      // Keyboard order is the order on screen: the questions' box, then the mentions'.
      const order = await section.locator("[data-activity-target]").evaluateAll((links) => links.map((link) => link.getAttribute("data-activity-target")));
      await page.locator("body").click({ position: { x: 5, y: 5 } });
      const stepped: (string | undefined)[] = [];
      for (let i = 0; i < order.length; i++) {
        await page.keyboard.press("j");
        stepped.push(await page.evaluate<string | undefined>("document.activeElement?.dataset.activityTarget"));
      }
      expect(stepped).toEqual(order);
      expect(order.indexOf(asked.ref)).toBeLessThan(order.indexOf(busy.ref));
      // It opens the Task beside the list, at the second mention.
      await row.click();
      const message = page.locator(`[data-side-pane] [data-conv-seq="${second}"]`);
      await message.waitFor();
      await expect.poll(async () => {
        const box = await message.boundingBox();
        return box !== null && box.y >= 0 && box.y + Math.min(box.height, 40) <= 830;
      }).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);
  it("lists a request in a message, read or not, and the title counts it once, not the unread messages around it (T-1186)", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, channelName, owner } } = web;
    const post = async (target: string, content: string, token?: string) =>
      (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
    const channel = `#${channelName}`;
    const topic = await post(channel, "Could we have a reviewer agent?");
    const thread = `${channel}:${topic.conv_seq}`;
    for (let i = 0; i < 7; i++) await post(channel, `Status line ${i}`, agent.token);
    const asked = await post(thread, "Create agent @keel:\n- runtime: codex", agent.token);
    // A mention beside it in the same thread has a row of its own.
    await post(thread, `@${owner.handle} the request is above`, agent.token);
    const request = { kind: "create_agent", state: "open", options: [{ text: "Create @keel", decision: "approved" }, { text: "Don't", decision: "declined" }] };
    // The server lists it as waiting, read or not (inbox/requests.ts); the page takes it from there.
    const withRequest = async (route: Route) => {
      try {
        const response = await route.fetch();
        const body = (await response.json()) as InboxResponse;
        await route.fulfill({ response, json: { ...body, requests: [{ message: { ...asked, request }, target: thread }] } });
      } catch {
        // The page closed while it asked.
      }
    };

    const inbox = await api<InboxResponse>("GET", "/api/inbox");
    expect(inbox.entries.find((entry) => entry.conversation.target === channel)?.unread).toBe(7);
    const before = inboxAttentionCount(inbox);

    const context = await browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await page.route("**/api/inbox", withRequest);
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const rows = page.getByRole("region", { name: "Waiting on you" }).locator(`[data-activity-target="${thread}"]`);
      const row = rows.filter({ hasText: "asks for your approval" });
      await row.waitFor();
      const text = await row.textContent();
      expect(text).toContain(`@${agent.handle} asks for your approval`);
      expect(text).toContain("Create agent @keel");
      expect(await row.getAttribute("href")).toBe(`#/c/${encodeURIComponent(thread.slice(1))}?m=${asked.conv_seq}`);
      // Seven unread status lines need nobody: the title counts the request, beside what earlier cases left waiting.
      await expect.poll(() => page.title(), { timeout: 15_000 }).toBe(`(${before + 1}) Pier`);

      // Two rows for one thread: stepping goes from one to the other and on, not stuck on the first (Codex on #619).
      expect(await rows.count()).toBe(2);
      const hrefs = await rows.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
      await rows.first().focus();
      const focused = () => page.evaluate('document.activeElement?.closest("[data-activity-target]")?.getAttribute("href")');
      await page.keyboard.press("ArrowDown");
      await expect.poll(focused).toBe(hrefs[1]);
      await page.keyboard.press("ArrowUp");
      await expect.poll(focused).toBe(hrefs[0]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("steps through a request and a mention of one thread one row at a time, returns to its row on a phone, and puts it off and back (T-1186)", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const admin = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: actor.id });
      return actor;
    });
    const post = async (target: string, content: string, token?: string) =>
      (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
    const channel = `#${workspace.channelName}`;
    const thread = `${channel}:${(await post(channel, "Who reviews the release?")).conv_seq}`;
    const { message: asked } = await api<AskOwnerResponse>("POST", `/api/conversations/${encodeURIComponent(thread)}/requests`, {
      action: { kind: "create_agent", handle: "release-review", runtime: "claude", runner: `laptop-${workspace.owner.handle}` },
      reason: "Review the release.",
    }, admin.token);
    const mention = await post(thread, `@${workspace.owner.handle} the request is above`, admin.token);
    await post(`@${workspace.owner.handle}`, "Lunch at noon?", workspace.agent.token);

    const desk = await browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await desk.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const mentions = page.getByRole("region", { name: "Waiting on you" }).locator("[data-activity-mentions]");
      const links = mentions.locator("a[data-activity-target]");
      const ours = mentions.locator(`a[data-activity-target="${thread}"]`);
      await expect.poll(() => ours.count(), { timeout: 10_000 }).toBe(2);
      await mentions.locator(`a[data-activity-target="@${workspace.agent.handle}"]`).waitFor();
      // Every row, from the first down one at a time and back up one: both rows of the thread are reached and passed.
      const hrefs = await links.evaluateAll((all) => all.map((link) => link.getAttribute("href")));
      expect(hrefs).toContain(`#/c/${encodeURIComponent(thread.slice(1))}?m=${asked.conv_seq}`);
      expect(hrefs).toContain(`#/c/${encodeURIComponent(thread.slice(1))}?m=${mention.conv_seq}`);
      const focused = () => page.evaluate('document.activeElement?.closest("a[data-activity-target]")?.getAttribute("href")');
      const current = () => mentions.locator('a[aria-current="true"]').count();
      await links.first().focus();
      for (const [key, at] of [...hrefs.slice(1).map((_, index) => ["j", index + 1] as const), ["k", hrefs.length - 2] as const]) {
        await page.keyboard.press(key);
        await expect.poll(focused).toBe(hrefs[at]);
        await expect.poll(current).toBeLessThanOrEqual(1);
      }
      // Opened beside the list, the request's row is the one marked, not its thread's mention as well.
      const opened = ours.filter({ hasText: "asks for your approval" });
      await opened.click();
      await expect.poll(() => opened.getAttribute("aria-current")).toBe("true");
      expect(await ours.and(page.locator('[aria-current="true"]')).count()).toBe(1);

      // On a phone the request opens its message, and the way back is to Activity, at its row.
      const small = await phone.newPage();
      await signIn(small);
      await small.goto(`${server.url}/#/activity`);
      const row = small.locator(`a[href="${hrefs.find((href) => href?.endsWith(`?m=${asked.conv_seq}`))}"]`);
      await row.click();
      await expect.poll(() => small.evaluate("location.hash")).toContain(`?m=${asked.conv_seq}`);
      await small.getByRole("link", { name: "Back to Activity" }).or(small.getByRole("button", { name: "Back to Activity" })).first().click();
      await expect.poll(() => small.evaluate("location.hash")).toBe("#/activity");
      await expect.poll(() => small.evaluate('document.activeElement?.getAttribute("href")')).toBe(await row.getAttribute("href"));

      // Read, put off and brought back by hand: out of the count and back in it.
      await page.goto(`${server.url}/#/c/${encodeURIComponent(thread.slice(1))}`);
      await page.goto(`${server.url}/#/activity`);
      const title = async () => Number(/^\((\d+)\+?\)/.exec(await page.title())?.[1] ?? 0);
      const request = mentions.locator("[data-request-target]").filter({ hasText: "asks for your approval" });
      await request.waitFor();
      // The thread is read: its mention row goes, the request stays.
      await expect.poll(() => ours.count()).toBe(1);
      const counted = await title();
      await request.locator("[data-later-menu]").click();
      await page.getByRole("menuitem", { name: "1 hour" }).click();
      await expect.poll(title, { timeout: 15_000 }).toBe(counted - 1);
      const fold = page.getByRole("region", { name: "Waiting on you" }).locator("[data-later-fold]");
      await fold.locator("summary").click();
      const back = fold.getByRole("button", { name: `Bring back ${thread} now` });
      const brought = page.waitForResponse((response) => response.url().includes("/api/inbox/later/") && response.request().method() === "DELETE");
      await back.click();
      expect((await brought).status()).toBe(200);
      await expect.poll(title, { timeout: 15_000 }).toBe(counted);
      await request.waitFor();
    } finally {
      await phone.close();
      await desk.close();
    }
  }, 90_000);
  it("opens each of two requests in one thread when stepping from one to the other (Codex on #619)", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const admins = await database.db.transaction(async (tx) => {
      const made = [];
      for (let i = 0; i < 2; i++) {
        const actor = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" });
        await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: actor.id });
        made.push(actor);
      }
      return made;
    });
    const channel = `#${workspace.channelName}`;
    const topic = (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Who checks the build?", force: true })).message;
    const thread = `${channel}:${topic.conv_seq}`;
    const asks: MessageDto[] = [];
    for (const [index, admin] of admins.entries()) {
      // The second agent has seen the first one's request in the thread.
      const response = await fetch(`${server.url}/api/conversations/${encodeURIComponent(thread)}/requests`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json", "x-pier-seen-seq": String(asks.at(-1)?.conv_seq ?? 0) },
        body: JSON.stringify({
          action: { kind: "create_agent", handle: `build-check-${index}`, runtime: "claude", runner: `laptop-${workspace.owner.handle}` },
          reason: "Check the build.",
        }),
      });
      expect(response.status).toBe(201);
      asks.push(((await response.json()) as AskOwnerResponse).message);
    }

    const context = await browser.newContext({ viewport: { width: 1366, height: 830 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      const links = page.getByRole("region", { name: "Waiting on you" }).locator("a[data-activity-target]");
      const hrefOf = (seq: number) => `#/c/${encodeURIComponent(thread.slice(1))}?m=${seq}`;
      const rowOf = (seq: number) => links.and(page.locator(`[href="${hrefOf(seq)}"]`));
      await rowOf(asks[1]!.conv_seq).waitFor();
      const hrefs = await links.evaluateAll((all) => all.map((link) => link.getAttribute("href")));
      const [from, to] = asks.map((ask) => hrefs.indexOf(hrefOf(ask.conv_seq)));
      expect(Math.abs(from! - to!)).toBe(1);
      const hash = () => page.evaluate("decodeURIComponent(location.hash)");

      // Both rows open the same thread, each at its own request: the step opens the other one beside the list.
      const first = rowOf(asks[0]!.conv_seq);
      await first.click();
      await expect.poll(hash, { timeout: 15_000 }).toMatch(shownAt(asks[0]!.conv_seq));
      await first.focus();
      await page.keyboard.press(to! > from! ? "j" : "k");
      await expect.poll(hash, { timeout: 15_000 }).toMatch(shownAt(asks[1]!.conv_seq));
      await expect.poll(() => rowOf(asks[1]!.conv_seq).getAttribute("aria-current"), { timeout: 15_000 }).toBe("true");
      await page.keyboard.press(to! > from! ? "k" : "j");
      await expect.poll(hash, { timeout: 15_000 }).toMatch(shownAt(asks[0]!.conv_seq));
      await expect.poll(() => first.getAttribute("aria-current"), { timeout: 15_000 }).toBe("true");

      // After a reload the row marked is the one open beside the list, not its thread's, and stepping goes on from it.
      await page.keyboard.press(to! > from! ? "j" : "k");
      await expect.poll(hash, { timeout: 15_000 }).toMatch(shownAt(asks[1]!.conv_seq));
      await page.reload();
      const marked = page.locator(`a[data-activity-target="${thread}"][aria-current="true"]`);
      await expect.poll(() => marked.evaluateAll((all) => all.map((link) => link.getAttribute("href"))), { timeout: 15_000 }).toEqual([hrefOf(asks[1]!.conv_seq)]);
      await page.evaluate("document.activeElement?.blur()");
      await page.keyboard.press(to! > from! ? "k" : "j");
      await expect.poll(hash, { timeout: 15_000 }).toMatch(shownAt(asks[0]!.conv_seq));
      await expect.poll(() => marked.evaluateAll((all) => all.map((link) => link.getAttribute("href"))), { timeout: 15_000 }).toEqual([hrefOf(asks[0]!.conv_seq)]);
    } finally {
      await context.close();
    }
  }, 60_000);
});
