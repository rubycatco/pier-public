import type { Locator } from "playwright";
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor, legacyDirectReply } from "../packages/server/src/db/testing.ts";
import { appendMessage } from "../packages/server/src/messages/appendMessage.ts";
import type { SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const at = async (cell: Locator) => (await cell.boundingBox())!;

async function checkWideChat(pane: Locator, composer = true) {
  const stream = pane.locator("[data-message-scroller]");
  const row = stream.locator("li[data-conv-seq]").last();
  const paragraph = row.locator(".message-prose .markdown > p").first();
  await paragraph.hover();
  // A maximized thread can occupy a fractional number of CSS pixels.
  const { x: left, width } = await at(stream);
  expect(width).toBeGreaterThan(1120);
  expect(await at(row)).toMatchObject({ x: left, width });
  expect((await at(row.locator("[data-finger-avatar-trigger]"))).x).toBe(left + 24);
  if (composer) expect(await at(pane.locator("[data-composer-box]"))).toMatchObject({ x: left + 24, width: width - 48 });

  const text = await at(paragraph);
  expect(text.x + text.width).toBe(left + width - 24);
  const name = await at(row.locator("[data-finger-trigger]"));
  expect(name.x).toBe(left + 68);
  expect(text.x).toBe(name.x);
  expect(text.y).toBeGreaterThanOrEqual(name.y + name.height);
  const time = await at(row.locator("time"));
  expect(time.y + time.height).toBeLessThanOrEqual(text.y);
  const menu = row.getByRole("button", { name: /More actions for message/ });
  expect(await underMenu(row, menu)).toEqual([]);
  for (const block of ["h2", "ul", "ol", "blockquote", ".code-block", "table"]) {
    expect(await at(row.locator(block)), block).toMatchObject({ x: text.x, width: text.width });
  }
  return text.x;
}

/** The words of `row`, its time's too, that stand under `menu`. */
const underMenu = async (row: Locator, menu: Locator) => {
  const { x, y, width, height } = await at(menu);
  return row.evaluate((node, [left, top, right, bottom]) => {
    // The browser's own names, of which these tests have no types.
    const { document } = globalThis as any;
    const words = document.createTreeWalker(node, 4);
    const under: string[] = [];
    while (words.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(words.currentNode);
      if (words.currentNode.parentElement.closest(".sr-only") !== null) continue;
      for (const box of range.getClientRects()) {
        if (Math.min(box.right, right) - Math.max(box.left, left) > 1 && Math.min(box.bottom, bottom) - Math.max(box.top, top) > 3) under.push(words.currentNode.data);
      }
    }
    return under;
  }, [x, y, x + width, y + height] as const);
};

describeWeb("Chat layout", () => {
  it("uses the full pane for messages, prose and the composer in channels, DMs and maximized threads", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace: { channelName, agent } } = web;
    const longLine = "这是一段需要换行的消息。".repeat(12);
    const content = [
      longLine,
      "## Details",
      "- One item",
      "1. First step",
      `> ${longLine}`,
      "~~~\necho hello\n~~~",
      "| A | B |\n| --- | --- |\n| 1 | 2 |",
    ].join("\n\n");
    const send = async (target: string) =>
      (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content })).message;
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      for (const [target, route] of [
        [`#${channelName}`, `c/${channelName}`],
        [`@${agent.handle}`, `dm/${agent.handle}`],
      ] as const) {
        const { conv_seq: seq, conversation_id: parentId } = await send(target);
        // A direct conversation has no new threads (T-669). Keep an old one to check its original layout.
        const direct = target.startsWith("@");
        if (direct) await database.db.transaction((tx) => legacyDirectReply(tx, parentId, seq, { senderId: agent.id, content }));
        else await send(`${target}:${seq}`);
        await page.goto(`${server.url}/#/${route}`, { waitUntil: "networkidle" });
        const textLeft = await checkWideChat(page.locator("main"));
        const replies = page.locator(`[data-thread-trigger="${seq}"]`);
        // The channel bubble starts at the text, with 10px of padding.
        // A legacy DM aligns the avatars with the text and extends the hover area to the left.
        expect((await at(replies)).x).toBe(direct ? textLeft - 8 : textLeft);
        expect((await at(replies.locator("[data-repliers]"))).x).toBe(direct ? textLeft : textLeft + 10);
        if (!direct) {
          const preview = await at(replies.locator("[data-reply-preview]"));
          expect((await at(replies.locator("[data-thread-caption]"))).x).toBeGreaterThan(preview.x + preview.width);
        }
        await replies.click();
        await page.getByRole("button", { name: "Maximize thread" }).click();
        const thread = page.locator('[data-side-pane="maximized"]');
        // A thread kept under a direct message is read-only: no composer (T-669).
        const replyLeft = await checkWideChat(thread, !direct);
        const root = thread.locator("[data-thread-root-card] .message-prose");
        expect(await at(root.locator(".markdown > p").first())).toMatchObject({ x: replyLeft, width: (await at(root)).width });
      }
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps the byline over a group and the times and actions of each message at every list width", async ({ web }) => {
    const { browser, database, server, signIn, workspace: { channelName, agent, owner } } = web;
    const post = async (content: string, { by = owner.token, ago = 0 } = {}) => {
      const { message } = await web.api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`, { content, force: true }, by);
      const createdAt = new Date(Date.now() - ago);
      await database.db.insert(schema.messages)
        .values({ id: message.id, conversationId: message.conversation_id, convSeq: message.conv_seq, senderId: message.sender_id, kind: "chat", content, createdAt })
        .onConflictDoUpdate({ target: schema.messages.id, set: { createdAt } });
      return message.conv_seq;
    };
    const DAY = 24 * 60 * 60_000;
    const old = await post("Three days ago", { ago: 3 * DAY });
    const run = await post("And one more, right after", { ago: 3 * DAY - 1000 });
    const today = await post("Today", { by: agent.token });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channelName}`);
      const main = page.locator("main");
      const row = (seq: number) => main.locator(`li[data-conv-seq="${seq}"]`);
      const words = (seq: number) => row(seq).locator(".message-prose");
      await words(today).waitFor();
      // The list alone decides: the window keeps its width.
      const list = main.locator("[data-message-scroller]").locator("..");
      const setWidth = (width: number) => list.evaluate((node, px) => { (node as unknown as { style: Record<string, string> }).style.width = `${px}px`; }, width);

      for (const width of [320, 543, 544, 960]) {
        await setWidth(width);
        const name = await at(row(today).locator("[data-finger-trigger]"));
        const text = await at(words(today));
        const portrait = await at(row(today).locator("[data-portrait]").first());
        expect(portrait.width).toBe(width < 544 ? 28 : 32);
        expect(name.x).toBe(text.x);
        expect(text.y).toBeGreaterThanOrEqual(name.y + name.height);
        expect((await at(row(today).locator("time"))).y).toBeLessThan(text.y);
        expect(await row(run).locator("[data-finger-trigger], [data-finger-avatar-trigger]").count()).toBe(0);
        expect((await at(words(run))).x).toBe((await at(words(old))).x);
        expect((await at(words(run))).x).toBe(text.x);
        expect((await at(words(run))).y - (await at(words(old))).y - (await at(words(old))).height).toBeLessThan(12);
        expect(await row(old).locator("time").innerText()).toMatch(/^[A-Z][a-z]{2} \d{1,2} · \d\d:\d\d$/);
        for (const seq of [old, run, today]) {
          expect(await row(seq).locator("time").innerText()).toMatch(/\d\d:\d\d$/);
          expect(await row(seq).evaluate((node) => node.ownerDocument.defaultView?.getComputedStyle(node).borderTopWidth)).toBe("0px");
        }
      }

      const link = row(run).locator("a[data-seq-anchor]");
      const menu = row(run).getByRole("button", { name: `More actions for message ${run}` });
      const before = await at(words(run));
      await words(run).hover();
      await expect.poll(() => menu.isVisible()).toBe(true);
      expect(await at(words(run))).toEqual(before);
      expect((await at(menu)).x).toBeGreaterThanOrEqual(before.x + before.width);
      expect((await at(link)).x + (await at(link)).width).toBeLessThanOrEqual(before.x);
      await link.click();
      await page.locator(`[data-thread-root-card="${run}"]`).waitFor();
    } finally {
      await context.close();
    }
  }, 45_000);

  it("keeps the name above the words on a phone however wide, and shows the menu beside the time on a wide touch screen", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, agent } } = web;
    const { conv_seq: seq } = (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`, { content: `@${agent.handle} ${"一句很长的话，要折行。".repeat(12)}` })).message;
    for (const width of [600, 1024]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/c/${channelName}`);
        const row = page.locator(`main li[data-conv-seq="${seq}"]`);
        const [name, words, time, menu] = await Promise.all([row.locator("[data-finger-trigger]").first(), row.locator(".message-prose"), row.locator("time").first(), row.getByRole("button", { name: `More actions for message ${seq}` })].map(at));
        expect((await at(row.locator("[data-portrait]").first())).width).toBe(width === 600 ? 28 : 32);
        expect(words!.y).toBeGreaterThanOrEqual(name!.y + name!.height);
        expect(words!.x).toBe(name!.x);
        expect(menu!.y).toBeLessThan(words!.y);
        expect(time!.x).toBeGreaterThanOrEqual(name!.x + name!.width);
        expect(menu!.x).toBeGreaterThanOrEqual(time!.x + time!.width);
      } finally {
        await context.close();
      }
    }
  }, 45_000);

  it("keeps the words and the date of every row clear of its menu, and a long name within reach, in any language", async ({ web }) => {
    const { database, browser, server, signIn, workspace: { channelName, channelId, agentId, owner } } = web;
    const post = (target: string, content: string, token: string) =>
      web.api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token).then(({ message }) => message);
    const event = (content: string) =>
      database.db.transaction((tx) => appendMessage(tx, { senderId: agentId, conversationId: channelId, kind: "event", content, wakeDepth: 0, countsUnread: false, breaksFreshness: false }));
    const name = "release-captain-of-the-harbor";
    const captain = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { handle: name });
      await tx.insert(schema.conversationMembers).values({ conversationId: channelId, actorId: made.id });
      return made;
    });
    const old = await post(`#${channelName}`, "From long ago. ".repeat(12), captain.token);
    await post(`#${channelName}:${old.conv_seq}`, "In its thread.", owner.token);
    // The month whose short name is longest in Portuguese: `28 de set.`.
    const createdAt = new Date("2025-09-28T12:00:00Z");
    await database.db.insert(schema.messages)
      .values({ id: old.id, conversationId: old.conversation_id, convSeq: old.conv_seq, senderId: old.sender_id, kind: "chat", content: old.content, createdAt })
      .onConflictDoUpdate({ target: schema.messages.id, set: { createdAt } });
    const failed = await event(`Run failed 5 times in a row, so Pier stopped. Mention @${name} here to try again. Fix the cause first, if it still stands (connection lost). The messages up to [1] here are not retried.`);
    const threaded = await event("What was found is told in the thread under this line, which is long enough to need a second one here.");
    await post(`#${channelName}:${threaded.convSeq}`, "Told here.", owner.token);

    for (const [locale, hasTouch] of [["en-US", false], ["pt-BR", false], ["pt-BR", true]] as const) {
      const context = await browser.newContext({ locale, timezoneId: "UTC", viewport: { width: 1280, height: 900 }, hasTouch, isMobile: hasTouch, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/#/c/${channelName}`, { waitUntil: "networkidle" });
        const main = page.locator("main");
        const list = main.locator("[data-message-scroller]").locator("..");
        await list.evaluate((node) => { (node as unknown as { style: Record<string, string> }).style.width = "544px"; });
        for (const seq of [old.conv_seq, failed.convSeq, threaded.convSeq]) {
          const row = main.locator(`li[data-conv-seq="${seq}"]`);
          await row.scrollIntoViewIfNeeded();
          if (!hasTouch) await row.hover();
          // An event shows its menu once tapped, a message always.
          else if (seq !== old.conv_seq) await row.tap({ position: { x: 24, y: 10 } });
          const menu = row.getByRole("button", { name: `More actions for message ${seq}` });
          await expect.poll(() => menu.isVisible()).toBe(true);
          expect(await underMenu(row, menu), `${locale}, message ${seq}`).toEqual([]);
        }
        const link = main.locator(`li[data-conv-seq="${old.conv_seq}"] a[data-seq-anchor]`);
        expect((await link.locator("time").innerText()).replace(/\s+/g, " ")).toMatch(locale === "en-US" ? /^Sep 28 · \d\d:\d\d$/ : /^28 de set\. · \d\d:\d\d$/);
        expect(await link.getAttribute("title")).toContain("2025");

        // A maximized thread shows the whole name and still opens its card.
        if (hasTouch) continue;
        await page.goto(`${server.url}/${hashForTarget(`#${channelName}:${old.conv_seq}`)}`);
        await page.getByRole("button", { name: "Maximize thread" }).click();
        const root = page.locator(`[data-side-pane="maximized"] [data-thread-root-card="${old.conv_seq}"]`);
        const trigger = root.locator(`[data-finger-trigger="${name}"]`);
        expect(await trigger.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await trigger.getAttribute("title")).toContain(name);
        await trigger.click();
        await expect.poll(() => page.locator(`[data-finger-card="${name}"]`).textContent()).toContain(name);
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  it("keeps a request's link inside its card in a docked thread, and its title readable, however long", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName, agent, owner } } = web;
    const post = async (target: string, content: string) =>
      (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true })).message.conv_seq;
    const thread = `#${channelName}:${await post(`#${channelName}`, "Get the release ready")}`;
    const refs: string[] = [];
    for (const title of [
      "Ship it", "Publish the release notes and tell everyone who runs a server of their own how to upgrade",
      "发布", "把下一个版本的说明整理好，发布以后再告诉所有自己运行服务器的人怎么升级",
    ]) {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", {
        title, assignee: agent.handle, from_message: { target: thread, seq: await post(thread, title) },
      });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I?" }, agent.token);
      refs.push(task.ref);
    }
    const context = await browser.newContext({ viewport: { width: 1180, height: 720 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(thread)}`);
      const card = (ref: string) => page.locator(`[data-projection-waiting="${ref}"]:visible`);
      await card(refs.at(-1)!).waitFor();
      const list = card(refs[0]!).locator("xpath=ancestor::*[@data-message-scroller]/..");
      expect((await at(list)).width).toBeLessThan(480);

      // As docked, then at widths of the list alone: the window stays wide.
      for (const width of [undefined, 320, 671, 672]) {
        if (width !== undefined) await list.evaluate((node, px) => { (node as unknown as { style: Record<string, string> }).style.width = `${px}px`; }, width);
        for (const ref of refs) {
          const link = card(ref).getByRole("link", { name: `Open Task ${ref}` });
          const row = await at(link.locator(".."));
          const button = await at(link);
          const title = await at(link.locator("xpath=preceding-sibling::*[1]"));
          const where = `${ref} at ${width ?? "docked"}`;
          expect(button.x + button.width, where).toBeLessThanOrEqual(row.x + row.width + 0.5);
          expect(title.width, where).toBeGreaterThan(90);
          expect(title.y >= button.y + button.height, where).toBe(width !== 672);
        }
      }
    } finally {
      await context.close();
    }
  }, 45_000);
});
