/**
 * The owner puts the sidebar's Pinned, Channels and Direct messages sections in their own order (T-421), in WebKit:
 * - Desktop: drag a row with the mouse (a click after the drag opens nothing), Esc calls a drag off, ⌘⇧↑ / ⌘⇧↓
 *   (Ctrl+Shift elsewhere) move the focused row and keep focus on it, and a screen reader hears where it went.
 *   Alt+↑ / Alt+↓ never move a row, even one just clicked: they switch sidebar rows (T-425).
 * - The order is the server's: it survives a reload, and unpinning sends a row to the end of Channels.
 * - Phone: Reorder shows each section in full; a row moves by its handle's Move up / Move down, or by dragging the handle.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import { createActor } from "../packages/server/src/db/testing.ts";
import type { ChannelsResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const PINNED = ["pin-one", "pin-two", "pin-three"];
const UNPINNED = ["c-apple", "c-banana", "c-cherry"];

/** The channel names a section shows, top to bottom. */
const namesIn = (list: Locator): Promise<string[]> =>
  list.locator(":scope > li[data-sort-key] a").evaluateAll((links) => links.map((link) => decodeURIComponent((link.getAttribute("href") ?? "").replace("#/c/", ""))));

/** The handles' names in a phone Reorder list, top to bottom (`Move #name`). */
const rowsOf = (list: Locator): Promise<(string | null)[]> =>
  list.locator(":scope > li[data-sort-key] [data-sort-handle]").evaluateAll((handles) => handles.map((handle) => handle.getAttribute("aria-label")));

/** Drags `row` with the mouse so it lands just above `over`. */
async function dragAbove(page: Page, row: Locator, over: Locator): Promise<void> {
  const from = await row.boundingBox();
  const to = await over.boundingBox();
  if (from === null || to === null) throw new Error("rows are not on screen");
  await page.mouse.move(from.x + from.width / 3, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 3, from.y + from.height / 2 - 6, { steps: 3 });
  await page.mouse.move(to.x + to.width / 3, to.y + 3, { steps: 8 });
  await page.mouse.up();
}

describeWeb("putting the sidebar in one's own order in WebKit (T-421)", () => {
  it.beforeAll(async ({ web: { api } }) => {
    for (const name of [...PINNED, ...UNPINNED]) await api("POST", "/api/channels", { name, private: false });
    for (const name of PINNED) await api("POST", `/api/conversations/%23${name}/pin`, { pinned: true });
  }, 60_000);

  it("drags, calls off, and steps rows on a desktop, keeping the order on the server", async ({ web: { api, browser, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const places = async (names: readonly string[]) => {
      const { channels } = await api<ChannelsResponse>("GET", "/api/channels");
      return names.map((name) => channels.find((channel) => channel.name === name)?.sidebar_position ?? null);
    };
    try {
      await signIn(page);
      const sidebar = page.locator('nav[aria-label="Conversations"]');
      const pinned = sidebar.locator('ul[data-sortable-section="pinned"]');
      const channels = sidebar.locator('ul[data-sortable-section="channels"]');
      await expect.poll(() => namesIn(pinned)).toEqual(PINNED);
      expect((await namesIn(channels)).filter((name) => UNPINNED.includes(name))).toEqual(UNPINNED);
      const hashBefore = new URL(page.url()).hash;

      // Drag #pin-three above #pin-one: it lands there at once, and the click that ends the drag opens nothing.
      await dragAbove(page, pinned.locator('li:has(a[href="#/c/pin-three"])'), pinned.locator('li:has(a[href="#/c/pin-one"])'));
      await expect.poll(() => namesIn(pinned)).toEqual(["pin-three", "pin-one", "pin-two"]);
      expect(new URL(page.url()).hash).toBe(hashBefore);
      await expect.poll(() => places(["pin-three", "pin-one", "pin-two"])).toEqual([0, 1, 2]);
      expect(await pinned.locator("li[data-dragging]").count()).toBe(0);

      // Esc in the middle of a drag puts the row back and sends nothing, and releasing the button afterwards over the
      // row's own link opens nothing either. Chrome clicks the link on that release; WebKit does not after a link drag,
      // so the page plays Chrome's part and clicks it from the mouseup, in the same task.
      const two = pinned.locator('li:has(a[href="#/c/pin-two"])');
      const box = await two.boundingBox();
      if (box === null) throw new Error("#pin-two is not on screen");
      await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 3, box.y - 40, { steps: 6 });
      expect(await pinned.locator("li[data-dragging]").count()).toBe(1);
      expect(await pinned.locator("li[aria-hidden]:not([hidden])").count()).toBe(1);
      await page.keyboard.press("Escape");
      expect(await pinned.locator("li[data-dragging]").count()).toBe(0);
      await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2, { steps: 4 });
      await page.evaluate(
        "document.addEventListener('mouseup', (up) => up.target.closest('a')?.click(), { capture: true, once: true })",
      );
      await page.mouse.up();
      await page.waitForTimeout(300);
      expect(await page.evaluate("location.hash")).toBe(hashBefore);
      expect(await namesIn(pinned)).toEqual(["pin-three", "pin-one", "pin-two"]);
      expect(await places(["pin-three", "pin-one", "pin-two"])).toEqual([0, 1, 2]);

      // Alt+↑ / Alt+↓ on a row just clicked leave the order alone.
      const cherry = channels.locator('a[href="#/c/c-cherry"]');
      const before = await namesIn(channels);
      await cherry.click();
      await page.locator('textarea[aria-label="Message #c-cherry"]').waitFor();
      await cherry.focus();
      await page.keyboard.press("Alt+ArrowUp");
      await page.keyboard.press("Alt+ArrowDown");
      await page.keyboard.press("Alt+Shift+ArrowUp");
      expect(await namesIn(channels)).toEqual(before);
      expect(await places(["c-cherry"])).toEqual([null]);

      // ⌘⇧↑ (Ctrl+Shift+↑ elsewhere) takes #c-cherry to the top of Channels; focus stays on it, and a screen reader
      // hears where it went.
      await cherry.focus();
      expect(await cherry.getAttribute("aria-keyshortcuts")).toBe(
        "Meta+Shift+ArrowUp Meta+Shift+ArrowDown Control+Shift+ArrowUp Control+Shift+ArrowDown",
      );
      const cherryAt = before.indexOf("c-cherry");
      for (let step = 0; step < cherryAt; step += 1) await page.keyboard.press("ControlOrMeta+Shift+ArrowUp");
      await expect.poll(() => namesIn(channels)).toEqual(["c-cherry", ...before.filter((name) => name !== "c-cherry")]);
      expect(await page.evaluate("document.activeElement?.getAttribute('href')")).toBe("#/c/c-cherry");
      await expect
        .poll(() => page.locator("[data-announcer]").textContent())
        .toBe(`Moved #c-cherry to position 1 of ${before.length} in Channels.`);
      await expect.poll(async () => (await places(["c-cherry"]))[0]).toBe(0);
      // At the top, it does nothing.
      await page.keyboard.press("ControlOrMeta+Shift+ArrowUp");
      expect((await namesIn(channels))[0]).toBe("c-cherry");

      // The order is the server's: a reload shows it again.
      await page.reload();
      await expect.poll(() => namesIn(pinned)).toEqual(["pin-three", "pin-one", "pin-two"]);
      await expect.poll(async () => (await namesIn(channels))[0]).toBe("c-cherry");

      // Unpinning #pin-one sends it to the end of Channels, which now has an order of its own.
      await pinned.locator('li:has(a[href="#/c/pin-one"])').hover();
      await pinned.getByRole("button", { name: "Unpin #pin-one" }).click();
      await expect.poll(() => namesIn(pinned)).toEqual(["pin-three", "pin-two"]);
      await expect.poll(async () => (await namesIn(channels)).at(-1)).toBe("pin-one");
    } finally {
      await context.close();
    }
  }, 120_000);

  it("reorders on a phone with Reorder: the handle's Move up, and dragging the handle", async ({ web: { api, browser, server, workspace } }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
      userAgent: IPHONE_USER_AGENT,
    });
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}/#/`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /API token/i }).click();
      await page.fill("input#token", workspace.owner.token);
      await page.getByRole("button", { name: /^Sign in$/i }).click();
      const sidebar = page.locator('nav[aria-label="Conversations"]');
      await sidebar.locator("[data-mobile-conversations-header]").waitFor();
      const toggle = sidebar.getByRole("button", { name: "Reorder sidebar" });
      await toggle.tap();
      const view = sidebar.locator("[data-mobile-reorder]");
      await view.waitFor();
      const pinned = view.locator('ul[data-sortable-section="pinned"]');
      const before = await rowsOf(pinned);
      expect(before.length).toBeGreaterThanOrEqual(2);

      // Tap the last row's handle, then Move up.
      const last = before.at(-1)!;
      await pinned.getByRole("button", { name: last }).tap();
      await page.getByRole("menuitem", { name: "Move up" }).click();
      const stepped = [...before.slice(0, -2), last, before.at(-2)!];
      await expect.poll(() => rowsOf(pinned)).toEqual(stepped);

      // Drag the first row's handle below the last row, as a finger would.
      const firstHandle = pinned.locator(":scope > li[data-sort-key]").first().locator("[data-sort-handle]");
      const lastRow = pinned.locator(":scope > li[data-sort-key]").last();
      const from = await firstHandle.boundingBox();
      const to = await lastRow.boundingBox();
      if (from === null || to === null) throw new Error("rows are not on screen");
      // A finger's pointer events, as WebKit sends them for a touch drag that the handle's `touch-action: none` keeps from scrolling.
      const finger = { x: from.x + from.width / 2, y: from.y + from.height / 2, toY: to.y + to.height - 2 };
      await page.evaluate(`(() => {
        const { x, y, toY } = ${JSON.stringify(finger)};
        const handle = document.elementFromPoint(x, y);
        if (handle === null) throw new Error("no handle under the finger");
        const init = { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", isPrimary: true, button: 0, clientX: x };
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...init, clientY: y }));
        for (let i = 1; i <= 8; i += 1) window.dispatchEvent(new PointerEvent("pointermove", { ...init, clientY: y + ((toY - y) * i) / 8 }));
        window.dispatchEvent(new PointerEvent("pointerup", { ...init, clientY: toY }));
      })()`);
      const dragged = [...stepped.slice(1), stepped[0]!];
      await expect.poll(() => rowsOf(pinned)).toEqual(dragged);

      // Done: the list is back, Pinned in the new order, and the server has it once the page has sent it.
      await sidebar.getByRole("button", { name: "Done" }).tap();
      await view.waitFor({ state: "detached" });
      await expect.poll(async () => {
        const { channels } = await api<ChannelsResponse>("GET", "/api/channels");
        return channels
          .filter((channel) => channel.pinned_at !== null && channel.pinned_at !== undefined)
          .toSorted((a, b) => (a.sidebar_position ?? 99) - (b.sidebar_position ?? 99))
          .map((channel) => `Move ${channel.target}`);
      }).toEqual(dragged);
    } finally {
      await context.close();
    }
  }, 120_000);
});

describeWeb("Direct message order", () => {
  it("moves an unread DM by keyboard when there is no fold row", async ({ web }) => {
    const { browser, api, database, signIn, server, workspace: { agent, owner } } = web;
    const second = await database.db.transaction(tx => createActor(tx, "human", { role: "member" }));
    for (const sender of [agent, second]) {
      await api("POST", `/api/conversations/@${owner.handle}/messages`, { content: "Hello", force: true }, sender.token);
    }
    const page = await browser.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/docs`, { waitUntil: "networkidle" });
      const rows = page.locator('nav[aria-label="Conversations"] a[data-sidebar-row][href^="#/dm/"]');
      const links = () => rows.evaluateAll(items => items.map(row => row.getAttribute("href")));
      const before = await links();
      expect(before).toHaveLength(2);
      expect(await page.locator("button[data-dm-fold]").count()).toBe(0);
      await rows.first().focus();
      await page.keyboard.press("ControlOrMeta+Shift+ArrowDown");
      await expect.poll(links).toEqual(before.toReversed());
    } finally {
      await page.context().close();
    }
  });
});
