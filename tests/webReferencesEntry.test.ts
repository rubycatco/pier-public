/**
 * End-to-end WebKit check of where the page shows what refers to a Task, a Doc or a message (T-236): without
 * scrolling, even when a long Task workroom or thread opens at its latest message on a phone, a button says in
 * how many places it is mentioned (in a side pane on a phone, an item of the header's More, T-853), and one click
 * lists them: for a Task or a Doc in its Links view (T-627), for a
 * thread's message in a dialog. Nothing is shown where nothing refers to it, and the Docs index fills a wide screen.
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

/** Clicks the entry and returns the refs the Links view lists under "Mentioned in", whose first is in view. */
async function listedInLinks(page: Page, selector: string, ref: string): Promise<string[]> {
  await page.locator(selector).first().click();
  const rows = page.locator(`[data-links-mentions="${ref}"] [data-ref-source]`);
  await rows.first().waitFor();
  await expect.poll(() => inViewport(page, `[data-links-mentions="${ref}"] [data-ref-source]`)).toBe(true);
  const listed = await rows.evaluateAll((each) => each.map((row) => row.getAttribute("data-ref-source")));
  return listed.filter((one): one is string => one !== null);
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
    // Work under the Doc, so its Map draws the work above the list.
    for (const title of ["First part", "Second part"]) await api("POST", "/api/tasks", { title, home: channel, labels: { outcome: doc.ref } });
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
      expect(await listedInLinks(page, taskEntry, task.ref)).toEqual([`${doc.ref}:${docNote}`, `${channel}:${citing}`]);
      await page.waitForURL(`**/#/t/${task.ref}?v=links`);
      expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);

      // The Task in a channel's side pane: on a phone the header keeps the Task's number, its status, More and Close,
      // and the count is the first item of More (T-853).
      await page.goto(`${server.url}/#/c/${workspace.channelName}?task=${task.ref}`, { waitUntil: "networkidle" });
      const paneMore = `section[aria-label="Task ${task.ref}"] header button[aria-label="More for ${task.ref}"]`;
      await page.locator(paneMore).waitFor();
      expect(await inViewport(page, paneMore)).toBe(true);
      expect(await page.locator(`section[aria-label="Task ${task.ref}"] ${taskEntry}`).count()).toBe(0);
      await page.locator(paneMore).tap();
      expect(await listedInLinks(page, 'role=menuitem[name="Mentioned in 2 places"]', task.ref)).toHaveLength(2);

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
      expect(await listedInLinks(desk, docEntry, doc.ref)).toEqual([`${channel}:${citing}`]);
      await desk.waitForURL(`**/#/d/${doc.ref}?v=links`);

      // The links come late: the list stays in view as they arrive above it. They fail: the list is still there.
      const late = Promise.withResolvers<void>();
      await desk.route("**/api/links**", async (route) => {
        await late.promise;
        await route.continue();
      });
      await desk.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await desk.locator(docEntry).waitFor();
      expect(await listedInLinks(desk, docEntry, doc.ref)).toEqual([`${channel}:${citing}`]);
      late.resolve();
      await desk.locator(`[data-links="${doc.ref}"] [data-link-node]`).first().waitFor({ state: "attached" }).catch(() => undefined);
      await expect.poll(() => inViewport(desk, `[data-links-mentions="${doc.ref}"] [data-ref-source]`)).toBe(true);
      await desk.unroute("**/api/links**");
      await desk.route("**/api/links**", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"INTERNAL","message":"Links failed"}}' }));
      await desk.goto(`${server.url}/#/d/${doc.ref}?v=links`, { waitUntil: "networkidle" });
      await desk.locator(`[data-links="${doc.ref}"] [role="alert"]`).waitFor();
      await desk.locator(`[data-links-mentions="${doc.ref}"] [data-ref-source="${channel}:${citing}"]`).waitFor();
      await desk.unroute("**/api/links**");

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
});
