import { expect } from "vitest";

import type { DocResponse, InboxEntry, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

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
});
