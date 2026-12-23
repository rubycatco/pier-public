import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, createConversation } from "../packages/server/src/db/testing.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import type { SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A channel on a phone (T-1003)", () => {
  it("keeps the byline, opens a thread from its second preview line, and reveals the records behind settled events", async ({
    web: { api, database, browser, server, signIn, workspace },
  }) => {
    const { owner, agent, channelId, channelName } = workspace;
    const channel = `#${channelName}`;
    const post = (target: string, content: string, token = owner.token) =>
      api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token);
    const event = (content: string, senderId = agent.id) => database.db.transaction((tx) =>
      appendMessage(tx, { senderId, conversationId: channelId, kind: "event", content, wakeDepth: 0, countsUnread: false, breaksFreshness: false }),
    );
    await event(`removed @bay from ${channel}`);
    const removal = await event(`removed @fin from ${channel}`);
    const reason = "Check that the new map is visible.\n" + "LongNote".repeat(40);
    const due = "2026-12-14 10:23 UTC";
    const set = await event(`will come back here at ${due}, in 4 min (wake 8): ${reason}`);
    const cancel = await event(`called off @${agent.handle}'s return at ${due} (wake 8)`, owner.id);
    await event(`will come back here at ${due}, in 4 min (wake 9): Still to come.`);
    const { message } = await post(channel, `@${agent.handle} Can we keep the daily sync?`);
    const reply = "Yes, the daily sync will continue. " + "The old map will stay available. ".repeat(8);
    await post(`${channel}:${message.conv_seq}`, reply, agent.token);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark", serviceWorkers: "block",
    });
    const page = await context.newPage();
    const url = `${server.url}/#/c/${channelName}`;
    try {
      await signIn(page);
      await page.goto(url, { waitUntil: "networkidle" });
      const tabs = page.locator("[data-channel-views]");
      const sail = () => page.evaluate('getComputedStyle(document.querySelector("[data-channel-views]"), "::after").backgroundImage');
      expect(await sail()).toContain("url(");
      expect(await tabs.locator("[aria-current=page]").innerText()).toBe("Chat");
      const topic = page.locator(`li[data-conv-seq="${message.conv_seq}"]`);
      const preview = topic.locator("[data-reply-preview-line]").last();
      const body = (await topic.locator(".message-prose").boundingBox())!;
      const avatar = (await topic.locator("[data-finger-avatar-trigger]").boundingBox())!;
      expect(avatar.width).toBe(28);
      expect(body.x).toBe(avatar.x + avatar.width + 8);
      // With just replies, the frame sits flush with the words and leaves no space for branches.
      const frame = (await topic.locator("a[data-reply-bar]").boundingBox())!;
      expect(frame.x).toBe(body.x);
      expect(frame.width).toBe(body.width);
      expect(body.width).toBeGreaterThanOrEqual(390 - 32 - 36);
      for (const part of ["[data-message-receipts]", "[data-seq-anchor]", "button[aria-label^='More actions']"]) {
        const box = (await topic.locator(part).boundingBox())!;
        // The menu's 24 px button is centered on a 20 px line; its mark stays on that line.
        expect(box.y + box.height).toBeLessThanOrEqual(body.y + (part.startsWith("button") ? 2 : 0));
      }
      const mark = (await topic.locator("button[aria-label^='More actions'] svg").boundingBox())!;
      expect(mark.y + mark.height).toBeLessThanOrEqual(body.y);
      await preview.waitFor();
      const box = (await preview.boundingBox())!;
      expect(box.height).toBe(40);
      await preview.tap({ position: { x: box.width - 8, y: box.height - 5 } });
      await page.locator(`section[aria-label^="Thread under message ${message.conv_seq}"]`).getByText(reply).waitFor();
      await page.goto(url, { waitUntil: "networkidle" });

      const members = page.getByRole("button", { name: /removed bay and fin/ });
      await members.tap();
      await page.getByText(`removed @fin from ${channel}`).waitFor();
      await members.tap();
      const reminder = page.getByRole("button", { name: /canceled the .* reminder/ });
      expect(await reminder.innerText()).toContain(owner.handle);
      expect(await page.getByText("Still to come.").isVisible()).toBe(true);
      expect(await page.getByText(reason).count()).toBe(0);
      await reminder.tap();
      const detail = page.locator(`li[data-conv-seq="${set.convSeq}"]`);
      expect(await detail.innerText()).toContain(`Set by ${agent.handle}`);
      expect(await detail.innerText()).toContain(reason);
      expect(await reminder.locator("time").last().getAttribute("datetime")).toBe(cancel.createdAt.toISOString());
      await reminder.tap();

      // Links to either an absorbed outcome or a member inside a group reveal its details.
      await page.goto(`${url}?m=${cancel.convSeq}`);
      await page.getByText(reason).waitFor();
      await reminder.tap();
      expect(await reminder.getAttribute("aria-expanded")).toBe("false");
      await page.goto(`${url}?m=${removal.convSeq}`);
      await page.getByText(`removed @fin from ${channel}`).waitFor();

      await tabs.getByRole("link", { name: "Docs" }).tap();
      await tabs.getByRole("link", { name: "All channels" }).waitFor();
      expect(await sail()).toBe("none");
      await page.setViewportSize({ width: 320, height: 720 });
      for (const view of ["Board", "Docs", "Chat"]) {
        await tabs.getByRole("link", { name: view }).tap();
        await tabs.locator("[aria-current=page]").filter({ hasText: view }).waitFor();
        expect(await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        if (view !== "Chat") await tabs.getByRole("link", { name: "All channels" }).waitFor();
      }
      expect(await sail()).toBe("none");
      expect(await page.locator("[data-mobile-bottom-nav]").isVisible()).toBe(true);
      expect((await reminder.boundingBox())!.height).toBe(44);
      await reminder.tap();
      expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("opens a recurring reminder from its later cancellation and jumps back to that record", async ({
    web: { database, browser, server, signIn, workspace },
  }) => {
    const { ownerId, agentId } = workspace;
    const channelName = "recurring-reminders";
    await database.db.transaction(async (tx) => {
      const { id: channelId } = await createConversation(tx, { kind: "private", name: channelName }, [ownerId, agentId]);
      for (const content of [
        "will come back here every day at 00:20 UTC, first at 2026-12-15 00:20 UTC (wake 17): Morning digest.",
        "is back, as it comes every day at 00:20 UTC (wake 17): Morning digest.",
        "called off its return every day at 00:20 UTC (wake 17)",
      ]) {
        await appendMessage(tx, { senderId: agentId, conversationId: channelId, kind: "event", content, wakeDepth: 0, countsUnread: false, breaksFreshness: false });
      }
    });
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
      const summary = page.getByRole("button", { name: /canceled the recurring reminder/ });
      expect(await summary.getAttribute("aria-expanded")).toBe("false");
      await page.getByRole("button", { name: /Came back/ }).tap();
      await page.getByRole("button", { name: /called off its return/ }).tap();
      await page.getByText("Morning digest.", { exact: true }).waitFor();
      expect(await summary.getAttribute("aria-expanded")).toBe("true");
      const request = page.locator('li[data-conv-seq="1"]');
      expect(await request.innerText()).toContain("every day at 00:20 UTC");
      expect(await request.innerText()).toContain("Back once");
      await page.getByRole("button", { name: /Came back/ }).tap();
      await request.getByRole("button", { name: /Canceled at/ }).tap();
      await page.getByRole("button", { name: /called off its return/ }).waitFor();
    } finally {
      await context.close();
    }
  }, 30_000);

  it("gives a tap on a message's words to the message, however near its name, its time or its Task", async ({
    web: { api, database, browser, server, signIn, workspace },
  }) => {
    const { agent, channelId, channelName } = workspace;
    const channel = `#${channelName}`;
    const marlow = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { handle: "marlow" });
      await tx.insert(schema.conversationMembers).values({ conversationId: channelId, actorId: made.id });
      return made;
    });
    const post = async (target: string, content: string, token: string) =>
      (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message.conv_seq;
    const replied = await post(channel, "Which header height should phones get?", marlow.token);
    for (const reply of ["44px.", "Agreed."]) await post(`${channel}:${replied}`, reply, agent.token);
    const tasked = await post(channel, "Make the header 44px on phones.", marlow.token);
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Header height", assignee: agent.handle, from_message: { target: channel, seq: tasked } }, agent.token);
    await post(`${channel}:${tasked}`, "On it.", agent.token);

    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      const row = (seq: number) => page.locator(`li[data-conv-seq="${seq}"]`);
      const open = async (seq: number) => {
        await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
        await row(seq).scrollIntoViewIfNeeded();
        const at = async (part: string) => (await row(seq).locator(part).first().boundingBox())!;
        return { words: await at(".message-prose p"), time: await at("[data-seq-anchor]") };
      };
      const thread = (seq: number) => page.locator(`section[aria-label^="Thread under message ${seq}"]`);
      // A browser moves a tap to what takes one nearby: 3 px into the words, all of these are near.
      for (const near of ["portrait", "name", "time"] as const) {
        const boxes = await open(replied);
        const name = (await row(replied).locator("[data-finger-trigger]").boundingBox())!;
        const x = near === "portrait" ? boxes.words.x + 1 : near === "name" ? name.x + name.width / 2 : boxes.time.x + boxes.time.width / 2;
        await page.touchscreen.tap(x, boxes.words.y + 3);
        await thread(replied).getByText("Agreed.").waitFor();
        expect(await page.locator("[data-finger-card]").count(), near).toBe(0);
      }
      const { words } = await open(tasked);
      expect(await row(tasked).getAttribute("data-chat-row")).toBe("more");
      expect(await row(tasked).locator("[data-finger-avatar-trigger]").count()).toBe(0);
      expect((await row(replied).locator(".message-prose p").first().boundingBox())!.x).toBe(words.x);
      expect(await row(tasked).getByText(task.ref).count()).toBeGreaterThan(0);
      await page.touchscreen.tap(words.x + 20, words.y + words.height - 2);
      await thread(tasked).getByText("On it.").waitFor();

      // The name itself still says who it is.
      await open(replied);
      const name = (await row(replied).locator("[data-finger-trigger]").boundingBox())!;
      await page.touchscreen.tap(name.x + name.width / 2, name.y + name.height / 2);
      await page.locator('[data-finger-card="marlow"]').waitFor();
      expect(await thread(replied).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
