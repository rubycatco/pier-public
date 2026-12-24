/**
 * End-to-end WebKit check of where the page shows what refers to a Task, a Doc or a message (T-236): without
 * scrolling, even when a long Task workroom or thread opens at its latest message on a phone, a button says in
 * how many places it is mentioned (in a side pane on a phone, an item of the header's More, T-853), and one click
 * lists them in a dialog. Nothing is shown where nothing refers to it, and the Docs index fills a wide screen.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import { describeWeb, webTest as it } from "./web/harness.ts";

/** True when the element's box lies inside the viewport: seen without scrolling. */
async function inViewport(page: Page, selector: string): Promise<boolean> {
  return await page.locator(selector).first().evaluate((element) => {
    const box = element.getBoundingClientRect();
    const view = element.ownerDocument.documentElement;
    return box.width > 0 && box.height > 0 && box.top >= 0 && box.left >= 0 && box.bottom <= view.clientHeight && box.right <= view.clientWidth;
  });
}

/** Clicks the entry and returns the refs the "Mentioned in" dialog lists, then closes it with Escape. */
async function listedFrom(page: Page, selector: string): Promise<string[]> {
  await page.locator(selector).first().click();
  const dialog = page.getByRole("dialog", { name: "Mentioned in" });
  await dialog.locator("[data-ref-source]").first().waitFor();
  // The dialog opens with the focus on its list, not on Close, whose ring would read as an error (T-575).
  expect(await page.evaluate("document.activeElement?.getAttribute('aria-label') ?? ''")).not.toBe("Close");
  const listed = await dialog.locator("[data-ref-source]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-ref-source")));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  return listed.filter((ref): ref is string => ref !== null);
}

describeWeb("References entries in WebKit", () => {
  it("shows the count where it is seen without scrolling and lists the places in one click", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const send = async (target: string, content: string) =>
      (await api<{ message: { conv_seq: number } }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content })).message.conv_seq;

    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "A long workroom", home: channel });
    const { task: quiet } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Nobody names this one", home: channel });
    const { doc } = await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "A referred Doc", content: "Body.", home: channel });
    for (let n = 1; n <= 40; n += 1) await send(task.ref, `Workroom note ${n}.\n\nSecond line so it takes room.`);
    const root = await send(channel, "The root of a long thread.");
    const thread = `${channel}:${root}`;
    for (let n = 1; n <= 40; n += 1) await send(thread, `Reply ${n}.\n\nSecond line so it takes room.`);
    const citing = await send(channel, `See ${task.ref}, ${doc.ref} and ${thread}.`);
    const docNote = await send(doc.ref, `This Doc tracks ${task.ref}.`);

    const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const wide = await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: "block" });
    const page = await phone.newPage();
    const desk = await wide.newPage();
    try {
      await signIn(page);
      await signIn(desk);

      // The Task's own page on a phone: the entry sits in the one-line strip pinned above the workroom, which opens at its
      // latest message; the rest of the overview, with its buttons, scrolls with the messages (T-328).
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      const taskEntry = `[data-references-entry="${task.ref}"]`;
      const stripEntry = `section[aria-label="Task ${task.ref}"] ${taskEntry}`;
      await page.locator(stripEntry).waitFor();
      expect(await page.locator(taskEntry).count()).toBe(1);
      expect(await page.locator(stripEntry).getAttribute("aria-label")).toBe("Mentioned in 2 places");
      await page.locator("[data-message-scroller]", { hasText: "Seen by whoever sees" }).waitFor({ state: "attached" });
      expect(await page.locator(`section[aria-label="Task ${task.ref}"]`, { hasText: "Seen by whoever sees" }).count()).toBe(0);
      expect((await page.locator(`section[aria-label="Task ${task.ref}"]`).boundingBox())?.height ?? 999).toBeLessThan(60);
      expect(await inViewport(page, taskEntry)).toBe(true);
      expect(await page.locator("[data-referenced-in]").count()).toBe(0);
      expect(await listedFrom(page, taskEntry)).toEqual([`${doc.ref}:${docNote}`, `${channel}:${citing}`]);
      expect(page.url()).toBe(`${server.url}/#/t/${task.ref}`);
      expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);

      // The retired Map's address (T-1210) opens the conversation, with no way back to a Map.
      await page.goto(`${server.url}/#/t/${task.ref}?v=links`, { waitUntil: "networkidle" });
      await page.locator(stripEntry).waitFor();
      await page.getByText("Workroom note 40.").first().waitFor();
      expect(await page.getByRole("button", { name: "Map", exact: true }).count()).toBe(0);

      // The Task in a channel's side pane: on a phone the header keeps the Task's number, its status, More and Close,
      // and the count is the first item of More (T-853).
      await page.goto(`${server.url}/#/c/${workspace.channelName}?task=${task.ref}`, { waitUntil: "networkidle" });
      const paneMore = `section[aria-label="Task ${task.ref}"] header button[aria-label="More for ${task.ref}"]`;
      await page.locator(paneMore).waitFor();
      expect(await inViewport(page, paneMore)).toBe(true);
      expect(await page.locator(`section[aria-label="Task ${task.ref}"] ${taskEntry}`).count()).toBe(0);
      await page.locator(paneMore).tap();
      expect(await listedFrom(page, 'role=menuitem[name="Mentioned in 2 places"]')).toHaveLength(2);

      // On a wide screen the entry stays in the pane's fixed header, beside the Task's number.
      await desk.goto(`${server.url}/#/c/${workspace.channelName}?task=${task.ref}`, { waitUntil: "networkidle" });
      const paneEntry = `section[aria-label="Task ${task.ref}"] header ${taskEntry}`;
      await desk.locator(paneEntry).waitFor();
      expect(await desk.locator(paneEntry).getAttribute("aria-label")).toBe("Mentioned in 2 places");
      expect(await desk.locator(`section[aria-label="Task ${task.ref}"] header button[aria-label^="More for"]`).count()).toBe(0);

      // A thread opened at its latest reply on a phone: the root message's count is in More, and opens its list.
      await page.goto(`${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${root}`)}`, { waitUntil: "networkidle" });
      const threadMore = `section[aria-label^="Thread under message ${root}"] header button[aria-label="More for Thread"]`;
      await page.locator(threadMore).waitFor();
      expect(await inViewport(page, threadMore)).toBe(true);
      expect(await page.locator(`[data-references-entry="${thread}"]`).count()).toBe(0);
      await page.locator(threadMore).tap();
      expect(await listedFrom(page, 'role=menuitem[name="Mentioned in 1 place"]')).toEqual([`${channel}:${citing}`]);

      // Nothing refers to the other Task: no entry, no empty list.
      await page.goto(`${server.url}/#/t/${quiet.ref}`, { waitUntil: "networkidle" });
      await page.getByText("Nobody names this one").first().waitFor();
      expect(await page.locator("[data-references-entry]").count()).toBe(0);

      // The Doc's page: the entry in the masthead on top, the folded list still at the end of the text.
      await desk.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const docEntry = `[data-doc-masthead] [data-references-entry="${doc.ref}"]`;
      await desk.locator(docEntry).waitFor();
      expect(await desk.locator(docEntry).innerText()).toBe("1");
      expect(await desk.locator(docEntry).getAttribute("aria-label")).toBe("Mentioned in 1 place");
      expect(await inViewport(desk, docEntry)).toBe(true);
      expect(await desk.locator(`[data-referenced-in="${doc.ref}"]`).count()).toBe(1);
      expect(await listedFrom(desk, docEntry)).toEqual([`${channel}:${citing}`]);
      expect(desk.url()).toBe(`${server.url}/#/d/${doc.ref}`);

      // The retired Map's address (T-1210) opens the text, its references at the end, with no way to a Map.
      await desk.goto(`${server.url}/#/d/${doc.ref}?v=links`, { waitUntil: "networkidle" });
      await desk.locator(`[data-referenced-in="${doc.ref}"]`).waitFor();
      expect(await desk.getByRole("link", { name: "Map", exact: true }).count()).toBe(0);

      // The Docs index fills a wide screen: the list is no longer held to 67rem.
      await desk.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      const list = desk.locator('section[aria-label="Docs list"]');
      await list.waitFor();
      const listWidth = await list.evaluate((element) => element.getBoundingClientRect().width);
      const mainWidth = await desk.locator("main").first().evaluate((element) => element.getBoundingClientRect().width);
      expect(listWidth).toBeGreaterThan(mainWidth - 320);
    } finally {
      await phone.close();
      await wide.close();
    }
  }, 60_000);

  it("shows what a Doc says around the reference, and the row still opens the Doc (T-1724)", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const home = `#${workspace.channelName}`;
    const newTask = async (title: string) => (await api<{ task: { ref: string } }>("POST", "/api/tasks", { title, home })).task.ref;
    const newDoc = async (title: string, content: string) => (await api<{ doc: { ref: string } }>("POST", "/api/docs", { title, content, home })).doc.ref;
    const task = await newTask("Cited in Docs");
    const other = await newTask("Named beside it");
    const table = await newDoc("In a table", `Intro.\n\n| Work | State |\n| --- | --- |\n| ${other} | not this row |\n| ${task} | under way, after ${other} |\n\nAfter.`);
    const prose = await newDoc("In a paragraph", `Not this.\n\nFirst **bold** line,\nthen ${task} on the second,\nand a third.\n\nNor this.`);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      const open = async () => {
        await page.goto(`${server.url}/#/t/${task}`);
        await page.locator(`[data-references-entry="${task}"]`).tap();
        return page.getByRole("dialog", { name: "Mentioned in" });
      };
      const dialog = await open();
      const paragraph = dialog.locator(`[data-ref-source="${prose}"] [data-ref-passage]`);
      await paragraph.waitFor();
      expect((await paragraph.innerText()).replace(/\s+/g, " ").trim()).toBe(`First bold line, then ${task} on the second, and a third.`);
      const row = dialog.locator(`[data-ref-source="${table}"] [data-ref-passage]`);
      expect(await row.locator("th").allInnerTexts()).toEqual(["Work", "State"]);
      expect(await row.locator("td").allInnerTexts()).toEqual([task, `under way, after ${other}`]);
      expect(await dialog.locator("[data-ref-hit]").allInnerTexts()).toEqual([task, task]);
      const paint = (ref: string) => row.locator(`[data-pier-ref="${ref}"]`).evaluate((link) => link.ownerDocument.defaultView?.getComputedStyle(link).backgroundColor);
      expect(await paint(task)).not.toBe(await paint(other));
      expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(390);

      // The words open the Doc as the rest of the row does, and so does the table over the row's link.
      await row.getByText("under way").tap();
      await expect.poll(() => page.url()).toContain(`/d/${table}`);
      await dialog.waitFor({ state: "hidden" });
      await (await open()).locator(`[data-ref-source="${prose}"] [data-ref-passage]`).getByText("on the second").tap({ force: true, position: { x: 4, y: 4 } });
      await expect.poll(() => page.url()).toContain(`/d/${prose}`);

      // A link in the words is its own.
      await (await open()).locator(`[data-ref-source="${table}"] [data-pier-ref="${other}"]`).tap();
      await page.locator(`[data-ref-preview="${other}"]`).getByText("Named beside it").waitFor();
      expect(page.url()).toContain(`/t/${task}`);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("folds a long passage to the lines around the reference, and opens it in place (T-1724)", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const home = `#${workspace.channelName}`;
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Named late", home });
    const words = "Some more words of one long paragraph. ";
    const long = (await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "Long", content: `Its start. ${words.repeat(9)}Here ${task.ref} is named. ${words.repeat(7)}Its end.`, home })).doc.ref;
    const table = (await api<{ doc: { ref: string } }>("POST", "/api/docs", { title: "Long row", content: `| Work | State |\n| --- | --- |\n| ${task.ref}, \`T-1180:12\` | ${words.repeat(12)} |`, home })).doc.ref;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      await page.locator(`[data-references-entry="${task.ref}"]`).tap();
      const row = (ref: string) => page.getByRole("dialog", { name: "Mentioned in" }).locator(`[data-ref-source="${ref}"]`);
      const height = async (ref: string) => (await row(ref).locator("[data-ref-passage]").boundingBox())!.height;
      /** The reference is in the part of the passage that shows. */
      const hitShown = async (ref: string) => {
        const box = (await row(ref).locator("[data-ref-passage]").boundingBox())!;
        const hit = (await row(ref).locator("[data-ref-hit]").boundingBox())!;
        return hit.y >= box.y && hit.y + hit.height <= box.y + box.height;
      };
      await row(long).getByRole("button", { name: "Show more" }).waitFor();
      // Five lines of 21 px, once the dialog stands still.
      const folded = 105;
      await expect.poll(() => height(long)).toBe(folded);
      expect(await hitShown(long)).toBe(true);
      // Opened, the reference stays where it was read.
      const hitTop = async () => Math.round((await row(long).locator("[data-ref-hit]").boundingBox())!.y);
      const read = await hitTop();
      await row(long).getByRole("button", { name: "Show more" }).tap();
      await expect.poll(() => height(long)).toBeGreaterThan(folded * 2);
      expect(Math.abs((await hitTop()) - read)).toBeLessThanOrEqual(1);
      await row(long).getByRole("button", { name: "Show less" }).tap();
      await expect.poll(() => height(long)).toBe(folded);
      await expect.poll(() => hitShown(long)).toBe(true);
      expect(page.url()).toContain(`/t/${task.ref}`);

      // A table keeps its header, and no short number breaks in its narrow column.
      await row(table).getByRole("button", { name: "Show more" }).waitFor();
      expect(await hitShown(table)).toBe(true);
      const top = (await row(table).locator("[data-ref-passage]").boundingBox())!.y;
      expect((await row(table).locator("th").first().boundingBox())!.y).toBeGreaterThanOrEqual(top);
      expect(await row(table).locator("td code").evaluate((code) => code.getClientRects().length)).toBe(1);
    } finally {
      await context.close();
    }
  }, 60_000);
});
