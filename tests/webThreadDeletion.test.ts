import type { Page } from "playwright";
import { expect } from "vitest";

import type { SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget, withMessage } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

async function startThread({ api, workspace, server }: WebStack, topic: string) {
  const channel = `#${workspace.channelName}`;
  const post = async (target: string, content: string, token?: string) =>
    (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
  const root = await post(channel, topic);
  const target = `${channel}:${root.conv_seq}`;
  const reply = await post(target, "This reply should disappear.", workspace.agent.token);
  return {
    target, seq: root.conv_seq, key: `${root.conversation_id}:${root.conv_seq}`,
    url: `${server.url}/${hashForTarget(target)}`,
    parent: withMessage(hashForTarget(channel), root.conv_seq),
    path: `/api/conversations/${reply.conversation_id}`,
  };
}

const more = (page: Page) => page.getByRole("button", { name: "More for Thread", exact: true });
const replyBox = (page: Page) => page.locator("[data-side-pane] [data-composer-box] textarea");

async function confirmButton(page: Page) {
  await more(page).click();
  await page.getByRole("menuitem", { name: "Delete thread" }).click();
  const dialog = page.getByRole("dialog", { name: /Delete thread/ });
  await dialog.waitFor();
  return dialog.getByRole("button", { name: "Delete thread" });
}

async function checkParent(page: Page, thread: Awaited<ReturnType<typeof startThread>>, topic: string) {
  await expect.poll(() => new URL(page.url()).hash, { timeout: 10_000 }).toBe(thread.parent);
  await page.locator("[data-side-pane]").waitFor({ state: "detached" });
  const row = page.locator(`li[data-conv-seq="${thread.seq}"]`);
  await row.getByText(/deleted a thread/).first().waitFor();
  expect(await page.getByText(topic).count()).toBe(0);
  expect(await row.locator("[data-thread-trigger], [data-reply-bar]").count()).toBe(0);
  return row;
}

describeWeb("deleting a thread (T-1504)", () => {
  it("closes the other tab's pane, preserves both draft keys there and follows the old link on a phone", async ({ web }) => {
    const topic = "Check this draft before sending.";
    const thread = await startThread(web, topic);
    const context = await web.browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const desktop = await context.newPage();
      await web.signIn(desktop);
      const list = await context.newPage();
      await list.setViewportSize({ width: 375, height: 812 });
      await list.goto(`${web.server.url}/#/threads`);
      const listed = list.locator(`a[data-thread-row="${thread.target}"]`);
      await listed.waitFor();
      await desktop.goto(thread.url);
      await replyBox(desktop).waitFor();
      await confirmButton(desktop);
      const dialog = desktop.getByRole("dialog");
      expect(await dialog.innerText()).toContain("Run transcripts");
      expect(await dialog.innerText()).toContain("7 days");
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      await expect.poll(() => cancel.evaluate((node) => node.matches(":focus"))).toBe(true);
      await cancel.click();
      await expect.poll(() => more(desktop).evaluate((node) => node.matches(":focus"))).toBe(true);

      const phone = await context.newPage();
      await phone.setViewportSize({ width: 375, height: 812 });
      const saved = JSON.stringify({ [thread.target]: { text: "Written offline." } });
      await desktop.evaluate(`localStorage.setItem("pier.drafts.${web.workspace.owner.id}", ${JSON.stringify(saved)})`);
      await phone.goto(thread.url);
      await replyBox(phone).fill("  Keep my unsent reply.");
      await phone.getByText("Written offline.", { exact: true }).waitFor();
      // Reading a thread leaves its row in place until this visit ends. Deleting it must remove that row.
      expect(await listed.isVisible()).toBe(true);
      const request = desktop.waitForRequest((r) => r.method() === "DELETE" && new URL(r.url()).pathname === thread.path);
      await (await confirmButton(desktop)).click();
      await request;
      await desktop.getByText("Thread deleted", { exact: true }).first().waitFor();
      await checkParent(desktop, thread, topic);
      const row = await checkParent(phone, thread, topic);
      await listed.waitFor({ state: "detached" });
      expect(await row.locator("pre").allTextContents()).toEqual(["  Keep my unsent reply.", "Written offline."]);
      expect(await row.textContent()).toContain(thread.key);
      expect(await row.textContent()).toContain(thread.target);
      expect(await row.getByRole("button", { name: "Copy" }).count()).toBe(2);
      expect(await row.getByRole("button", { name: "Restore" }).count()).toBe(0);
      expect(await phone.locator("[data-channel-chat] textarea").inputValue()).toBe("");

      await phone.goto(thread.url);
      const recovered = await checkParent(phone, thread, topic);
      await recovered.locator("[data-legacy-draft-recovery]").getByRole("button", { name: "Discard" }).click();
      await expect.poll(() => recovered.locator("pre").allTextContents()).toEqual(["  Keep my unsent reply."]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("keeps the draft and original key across a refused retry and reload after the root was deleted", async ({ web }) => {
    const channel = `#${web.workspace.channelName}`;
    const topic = "Please keep this as a draft.";
    const context = await web.browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${web.server.url}/${hashForTarget(channel)}`);
      const box = page.getByRole("combobox", { name: `Message ${channel}`, exact: true });
      const send = page.getByRole("button", { name: "Send", exact: true });
      const keys: string[] = [];
      let seq: number | undefined;
      await page.route("**/api/conversations/*/messages", async (route) => {
        const request = route.request();
        if (request.method() !== "POST") return route.continue();
        keys.push(request.postDataJSON().idempotency_key);
        if (keys.length !== 1) return route.continue();
        // The server stored the first send but its successful response never reached the composer.
        const stored = await route.fetch();
        seq = ((await stored.json()) as SendMessageResponse).message.conv_seq;
        return route.fulfill({ status: 502, json: { error: { code: "INTERNAL", message: "Lost response." } } });
      });
      await box.fill(topic);
      await send.click();
      await page.getByRole("alert").filter({ hasText: "Try sending it again." }).waitFor();
      expect(keys[0]).toBeTruthy();
      expect(seq).toBeDefined();
      const thread = `${channel}:${seq}`;
      await web.api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "Reply.", force: true }, web.workspace.agent.token);
      const other = await context.newPage();
      await other.goto(`${web.server.url}/${hashForTarget(thread)}`);
      await (await confirmButton(other)).click();
      await page.locator(`li[data-conv-seq="${seq}"]`).getByText(/deleted a thread/).first().waitFor();
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await expect.poll(() => box.inputValue()).toBe(topic);
        const refused = page.waitForResponse((response) =>
          response.request().method() === "POST" && response.url().endsWith("/messages"));
        await send.click();
        const response = await refused;
        expect(response.status()).toBe(400);
        const body = await response.json();
        const warning = page.getByRole("alert").filter({ hasText: "Change it before sending again." });
        await warning.waitFor();
        const text = await warning.innerText();
        expect(text).toContain(body.error.message);
        expect(text).not.toContain("Try sending it again.");
        expect(await box.inputValue()).toBe(topic);
      }
      expect(keys).toEqual([keys[0], keys[0], keys[0]]);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("keeps a live thread on an unrelated 404 and recovers a missed deletion on Send, Delete or ready", async ({ web }) => {
    const context = await web.browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 } });
    try {
      const phone = await context.newPage();
      await web.signIn(phone);
      const other = await context.newPage();
      let ready: () => void;
      await other.routeWebSocket("**/ws/web", (socket) => {
        const upstream = socket.connectToServer();
        upstream.onMessage((message) => {
          if (typeof message === "string" && message.includes("thread:deleted")) return;
          socket.send(message);
        });
        ready = () => socket.send(JSON.stringify({ type: "ready" }));
      });
      for (const action of ["send", "delete", "reconnect"]) {
        const topic = `Missed notification on ${action}.`;
        const thread = await startThread(web, topic);
        if (action === "send") {
          const saved = JSON.stringify({ [thread.target]: { text: "Keep this text." } });
          await phone.evaluate(`localStorage.setItem("pier.drafts.${web.workspace.owner.id}", ${JSON.stringify(saved)})`);
        }
        await other.goto(thread.url, { waitUntil: "networkidle" });
        if (action === "send") {
          // A live thread can still restore its offline draft before another tab deletes it.
          await other.locator("[data-legacy-draft-recovery]").getByRole("button", { name: "Restore" }).click();
          await expect.poll(() => replyBox(other).inputValue()).toBe("Keep this text.");
        } else {
          await replyBox(other).fill("Keep this text.");
        }
        await phone.goto(thread.url);
        await replyBox(phone).waitFor();
        if (action === "send") {
          await phone.route(`**${thread.path}`, (route) => route.fulfill({
            status: 404, json: { error: { code: "CONVERSATION_NOT_FOUND", message: "Unavailable." } },
          }), { times: 1 });
          await (await confirmButton(phone)).click();
          await phone.getByRole("dialog").getByText("Unavailable.", { exact: true }).waitFor();
          await phone.getByRole("dialog").getByRole("button", { name: "Delete thread" }).click();
        } else {
          await (await confirmButton(phone)).click();
        }
        await checkParent(phone, thread, topic);
        expect(await replyBox(other).inputValue()).toBe("Keep this text.");
        if (action === "send") await other.locator("[data-side-pane]").getByRole("button", { name: "Reply", exact: true }).click();
        else if (action === "delete") await (await confirmButton(other)).click();
        else ready!();
        const row = await checkParent(other, thread, topic);
        expect(await row.locator("pre").textContent()).toBe("Keep this text.");
      }
    } finally {
      await context.close();
    }
  }, 90_000);
});
