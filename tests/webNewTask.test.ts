import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import type { CreateTaskBody, DocResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

const send = async (api: WebApi, target: string, content: string) =>
  (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content })).message;

const created = (page: Page) => page.waitForResponse((response) =>
  response.request().method() === "POST" && response.url().endsWith("/api/tasks"),
);

describeWeb("New Task", () => {
  it("uses a private channel's message and the selected reply, keeps drafts apart and recovers a lost receipt", async ({ web }) => {
    const { api, server, browser, workspace } = web;
    const name = "ship-room";
    const channel = `#${name}`;
    await api("POST", "/api/channels", { name, private: true, members: [workspace.agent.handle] });
    const root = await send(api, channel, "How does this look on a phone?");
    const thread = `${channel}:${root.conv_seq}`;
    await send(api, thread, "Please check first.");
    const reply = await send(api, thread, `I see two buttons. @${workspace.agent.handle} can you check?`);
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${server.url}/#/c/${name}`);
      const action = page.getByRole("menuitem", { name: "New Task…" });
      const pane = page.locator('section[aria-label^="Thread under"]');
      const open = async (seq: number, inThread: boolean) => {
        const list = inThread ? pane : page.locator("main");
        const row = list.locator(`li[data-conv-seq="${seq}"]`);
        await row.hover();
        const trigger = row.getByRole("button", { name: `More actions for message ${seq}`, exact: true });
        await trigger.click();
        await action.click();
        return trigger;
      };
      const dialog = page.getByRole("dialog", { name: /^New Task from / });
      const waitForReturn = async (trigger: Locator) => {
        await dialog.waitFor({ state: "detached" });
        await expect.poll(() => trigger.evaluate((button) => button === button.ownerDocument.activeElement)).toBe(true);
      };
      const rootTrigger = await open(root.conv_seq, false);
      const home = dialog.getByRole("combobox", { name: "Home channel of the new Task" });
      const title = dialog.getByLabel("Title of the new Task");
      const brief = dialog.getByLabel("Brief");
      const submit = dialog.getByRole("button", { name: "Add Task" });
      await dialog.getByText(`New Task from ${thread}`, { exact: true }).waitFor();
      expect(await home.isDisabled()).toBe(true);
      expect(await dialog.innerText()).toContain(`Only members of ${channel}`);
      await title.fill("Review header");
      await brief.fill("Root draft");
      await page.keyboard.press("Escape");
      await waitForReturn(rootTrigger);

      await page.goto(`${server.url}/#/c/${name}%3A${root.conv_seq}`);
      const replyTrigger = await open(reply.conv_seq, true);
      await dialog.getByText(`New Task from ${thread}:${reply.conv_seq}`).waitFor();
      expect(await dialog.innerText()).toContain(reply.content);
      expect(await brief.inputValue()).toBe("");
      expect(await home.isDisabled()).toBe(true);
      await title.fill("Check duplicate action");
      await brief.fill("Start at 375px.\nReview both themes.");
      await dialog.getByRole("combobox", { name: "Who the new Task is for" }).click();
      await page.getByRole("option", { name: `For ${workspace.agent.handle}` }).click();

      const requests: CreateTaskBody[] = [];
      let ref = "";
      await page.route("**/api/tasks", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        requests.push(route.request().postDataJSON() as CreateTaskBody);
        if (requests.length !== 1) return route.continue();
        const response = await route.fetch();
        ref = ((await response.json()) as TaskResponse).task.ref;
        await route.fulfill({ status: 502, json: { error: { code: "INTERNAL", message: "Lost response" } } });
      });
      await submit.click();
      await dialog.getByRole("alert").filter({ hasText: "Lost response" }).waitFor();
      await page.keyboard.press("Escape");
      await waitForReturn(replyTrigger);
      await open(reply.conv_seq, true);
      expect(await brief.inputValue()).toBe("Start at 375px.\nReview both themes.");
      await title.fill("A change after the first attempt");
      const retry = created(page);
      await submit.click();
      expect(await (await retry).json()).toMatchObject({ replayed: true, task: { ref, origin_message_id: reply.id, home: { target: channel } } });
      expect(requests[0]).toMatchObject({
        from_message: { target: reply.conversation_id, seq: reply.conv_seq }, home: root.conversation_id,
        brief: "Start at 375px.\nReview both themes.", assignee: workspace.agent.handle, idempotency_key: expect.any(String),
      });
      expect(requests[1]?.idempotency_key).toBe(requests[0]?.idempotency_key);
      await page.getByText(`Already added ${ref}`).waitFor();
      await page.getByText(/Changes made on retry were not applied/).waitFor();

      // The toast can appear before the dialog restores focus to the reply.
      await waitForReturn(replyTrigger);

      // The original post is also available at the top of the thread. It has the channel draft.
      const top = pane.locator("[data-thread-root-card]")
        .getByRole("button", { name: `More actions for message ${root.conv_seq}`, exact: true });
      await top.press("Enter");
      await action.click();
      expect(await brief.inputValue()).toBe("Root draft");
      const next = created(page);
      await submit.click();
      const { task } = await (await next).json() as TaskResponse;
      expect(task.origin_message_id).toBe(root.id);
      expect(requests[2]?.idempotency_key).not.toBe(requests[0]?.idempotency_key);
      await dialog.waitFor({ state: "detached" });
      await page.getByRole("link", { name: `Open ${task.ref}`, exact: true }).click();
      await expect.poll(() => page.evaluate("location.hash")).toBe(`#/t/${task.ref}`);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("uses the same work and draft from the Board, shortcut and palette, and detaches on request", async ({ web }) => {
    const { api, server, browser, workspace } = web;
    const home = `#${workspace.channelName}`;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Work", content: "Goals", home });
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${server.url}/#/board?outcome=${doc.ref}`);
      await page.locator("main header").getByRole("button", { name: "New Task" }).tap();
      const dialog = page.getByRole("dialog", { name: "New Task" });
      const title = dialog.getByLabel("Title of the new Task");
      const brief = dialog.getByLabel("Brief");
      await expect.poll(() => dialog.innerText()).toContain(`In ${home}`);
      await title.fill("Work from Board");
      await brief.fill("Keep this across shortcuts.");
      await dialog.getByRole("button", { name: "Close" }).tap();
      await dialog.waitFor({ state: "detached" });
      await page.keyboard.press("ControlOrMeta+k");
      await page.locator('[data-palette-item="action:new-task"]').click();
      expect(await brief.inputValue()).toBe("Keep this across shortcuts.");
      const first = created(page);
      await dialog.getByRole("button", { name: "Add Task" }).tap();
      expect(await (await first).json()).toMatchObject({ task: { home: { target: home }, labels: { outcome: doc.ref } } });
      await dialog.waitFor({ state: "detached" });
      await page.keyboard.press("c");
      expect(await brief.inputValue()).toBe("");
      await title.fill("Outside that work");
      await dialog.getByRole("button", { name: `Remove the label outcome=${doc.ref}` }).tap();
      const second = created(page);
      await dialog.getByRole("button", { name: "Add Task" }).tap();
      const response = await second;
      expect(response.request().postDataJSON()).not.toHaveProperty("from_doc");
      expect(await response.json()).toMatchObject({ task: { home: { target: home }, labels: {} } });
    } finally {
      await context.close();
    }
  }, 90_000);

  it("returns the shortcut and palette to the filtered Board after a Doc pane closes", async ({ web }) => {
    const { api, server, browser, workspace } = web;
    const home = `#${workspace.channelName}`;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Board work", content: "Goals", home });
    const { doc: other } = await api<DocResponse>("POST", "/api/docs", { title: "Side pane", content: "Unrelated notes" });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const held = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      await web.signIn(page);
      const base = `${server.url}/#/board?outcome=${doc.ref}`;
      await page.goto(base);
      await page.locator("[data-board-desk]").waitFor();
      // Even while the Doc loads, its shortcut must not act on the Board behind it.
      await page.route(`**/api/docs/${other.ref}`, async (route) => {
        await held.promise;
        await route.continue();
      });
      await page.goto(`${base}&pane=${encodeURIComponent(`/d/${other.ref}`)}`);
      const pane = page.locator("[data-side-pane]");
      await pane.waitFor();
      await page.keyboard.press("c");
      held.resolve();
      const fromPane = page.getByRole("dialog", { name: `New Task from ${other.ref}` });
      await fromPane.waitFor();
      await page.keyboard.press("Escape");
      await fromPane.waitFor({ state: "detached" });
      await pane.getByRole("button", { name: `Close ${other.ref}`, exact: true }).click();
      await pane.waitFor({ state: "detached" });
      await page.keyboard.press("c");
      const dialog = page.getByRole("dialog", { name: "New Task", exact: true });
      await dialog.waitFor();
      await dialog.getByLabel("Brief").fill("Board instructions");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.keyboard.press("ControlOrMeta+k");
      await page.locator('[data-palette-item="action:new-task"]').click();
      expect(await dialog.getByLabel("Brief").inputValue()).toBe("Board instructions");
      await expect.poll(() => dialog.innerText()).toContain(`In ${home}`);
      await dialog.getByRole("button", { name: `Remove the label outcome=${doc.ref}` }).waitFor();
    } finally {
      held.resolve();
      await context.close();
    }
  }, 60_000);

  it("uses the active Home filter in By work without guessing a Doc", async ({ web }) => {
    const { server, browser, workspace } = web;
    const home = `#${workspace.channelName}`;
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${server.url}/#/board?by=work`);
      await page.getByRole("combobox", { name: "Filter Tasks by Home channel" }).click();
      await page.getByRole("option", { name: home, exact: true }).click();
      await page.locator("main header").getByRole("button", { name: "New Task" }).click();
      const dialog = page.getByRole("dialog", { name: "New Task" });
      await expect.poll(() => dialog.innerText()).toContain(`In ${home}`);
      await dialog.getByLabel("Title of the new Task").fill("New work in this channel");
      const result = created(page);
      await dialog.getByRole("button", { name: "Add Task" }).click();
      expect(await (await result).json()).toMatchObject({ task: { home: { target: home }, labels: {} } });
    } finally {
      await context.close();
    }
  }, 60_000);

  it("locks private work to its Home and restores that scope after an unrelated Task", async ({ web }) => {
    const { api, server, browser } = web;
    const home = "#private-work";
    await api("POST", "/api/channels", { name: home.slice(1), private: true, members: [] });
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Private plan", content: "Draft", home });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${server.url}/#/board?outcome=${doc.ref}`);
      const start = page.locator("main header").getByRole("button", { name: "New Task" });
      const dialog = page.getByRole("dialog", { name: "New Task" });
      const selector = dialog.getByRole("combobox", { name: "Home channel of the new Task" });
      const detach = dialog.getByRole("button", { name: `Remove the label outcome=${doc.ref}` });
      await start.click();
      await dialog.getByText(`Only members of ${home} can see this Task.`).waitFor();
      expect(await selector.isDisabled()).toBe(true);
      await detach.click();
      expect(await selector.innerText()).toContain(home);
      await selector.click();
      await page.getByRole("option", { name: "For everyone" }).click();
      await dialog.getByLabel("Title of the new Task").fill("Unrelated public Task");
      const result = created(page);
      await dialog.getByRole("button", { name: "Add Task" }).click();
      expect(await (await result).json()).toMatchObject({ task: { labels: {}, home: null } });
      await dialog.waitFor({ state: "detached" });
      await start.click();
      await detach.waitFor();
      await dialog.getByText(`Only members of ${home} can see this Task.`).waitFor();
      expect(await selector.isDisabled()).toBe(true);
      expect(await dialog.getByLabel("Title of the new Task").inputValue()).toBe("");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("offers no conversion for a direct message", async ({ web }) => {
    const { api, server, browser, workspace } = web;
    const dm = await send(api, `@${workspace.agent.handle}`, "For us only");
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${server.url}/#/dm/${workspace.agent.handle}`);
      await page.getByRole("button", { name: `More actions for message ${dm.conv_seq}` }).tap();
      await page.getByRole("menuitem", { name: "Copy text" }).waitFor();
      expect(await page.getByRole("menuitem", { name: "New Task…" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
