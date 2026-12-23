/**
 * End-to-end WebKit check of the command palette and the workspace-wide keys (T-425):
 * 1. ⌘K / Ctrl+K opens the palette from inside the message box and Esc gives focus and the draft back; a full Task
 *    ref opens it; a channel is found by name; anything else ends with a search; the place opened shows under Recent;
 *    New Doc opens the Docs page's own form; Enter while an input method composes does nothing.
 * 2. `c` opens New Task over a channel with that channel as its Home; `g` then `b` opens the Board.
 * 3. Option/Alt + ↓ steps from Saved through Search to the first conversation and on, keeping focus on the sidebar
 *    row; with Shift it skips to the next unread row; in a message box with a draft, neither those keys nor `g b` or
 *    `c` leave the page.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import { createActor, type TestActor } from "../packages/server/src/db/testing.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const hashOf = (page: Page): Promise<string> => page.evaluate("location.hash") as Promise<string>;
const activeAttr = (page: Page, name: string): Promise<string | null> =>
  page.evaluate(`document.activeElement?.getAttribute(${JSON.stringify(name)}) ?? null`) as Promise<string | null>;
const blur = (page: Page): Promise<unknown> =>
  page.evaluate("document.activeElement instanceof HTMLElement && document.activeElement.blur()");
const selectedItem = (page: Page): Promise<string | null> =>
  page.locator('[data-command-palette] [role="option"][aria-selected="true"]').getAttribute("data-palette-item");
const composer = (page: Page) => page.locator("main [data-composer-box] textarea").first();

describeWeb("Command palette and global keys in WebKit", () => {
  let colleague: TestActor;

  it.beforeAll(async ({ web }) => {
    colleague = await web.database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
  }, 60_000);

  it("offers shortcut help on a touch tablet after keyboard use and on a narrow desktop from the start", async ({ web }) => {
    for (const touch of [true, false]) {
      const context = await web.browser.newContext({
        viewport: { width: touch ? 1024 : 390, height: 844 }, hasTouch: touch, isMobile: touch, serviceWorkers: "block",
      });
      try {
        const page = await context.newPage();
        await web.signIn(page);
        if (touch) {
          await page.getByRole("button", { name: "Jump to…" }).click();
          await page.locator('[data-palette-item="page:settings"]').waitFor();
          expect(await page.locator('[data-palette-item="action:shortcuts"]').count()).toBe(0);
          expect(await page.locator('[data-palette-item="page:debug"]').count()).toBe(0);
          await page.keyboard.press("ControlOrMeta+k");
          await page.locator("[data-command-palette-input]").waitFor({ state: "detached" });
          await page.keyboard.press("ControlOrMeta+k");
          await page.locator('[data-palette-item="action:shortcuts"]').waitFor();
          await page.keyboard.press("Escape");
          await page.locator("[data-command-palette-input]").waitFor({ state: "detached" });
          await page.locator('nav[aria-label="Conversations"]').getByRole("button", { name: `@${web.workspace.owner.handle}` }).click();
        } else {
          await page.locator("[data-mobile-bottom-nav]").getByRole("button", { name: /^More\b/ }).click();
        }
        await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).waitFor();
      } finally {
        await context.close();
      }
    }
  });

  it("opens from a text field, finds and opens places, and runs actions", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const { task } = await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Fly the harbour release", home: channel });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "networkidle" });
      const box = composer(page);
      await box.click();
      await page.keyboard.type("half a thought");

      // ⌘K in the message box opens the palette; Esc closes it and gives focus and the draft back.
      const input = page.locator("[data-command-palette-input]");
      await page.keyboard.press("ControlOrMeta+k");
      await input.waitFor();
      await expect.poll(() => activeAttr(page, "data-command-palette-input")).toBe("");
      await page.keyboard.press("Escape");
      await input.waitFor({ state: "detached" });
      await expect.poll(() => page.evaluate("document.activeElement?.tagName")).toBe("TEXTAREA");
      expect(await box.inputValue()).toBe("half a thought");

      // A full Task ref is the first entry; Enter opens it.
      await page.keyboard.press("ControlOrMeta+k");
      await input.fill(task.ref);
      await expect.poll(() => selectedItem(page)).toBe(`task:${task.ref}`);
      await page.keyboard.press("Enter");
      await expect.poll(() => hashOf(page)).toBe(`#/t/${task.ref}`);
      await input.waitFor({ state: "detached" });

      // With nothing typed, the Task just opened is under Recent (the channel too, from before).
      await blur(page);
      await page.keyboard.press("ControlOrMeta+k");
      const recent = page.locator('[data-command-palette] [role="group"][aria-label="Recent"]');
      await recent.locator(`[data-palette-item="channel:${workspace.channelId}"]`).waitFor();
      // The place on screen is left out.
      expect(await recent.locator(`[data-palette-item="task:${task.ref}"]`).count()).toBe(0);

      // A channel by the start of its name, opened with the mouse.
      await input.fill(channel.slice(0, 4));
      const channelItem = page.locator(`[data-command-palette] [data-palette-item="channel:${workspace.channelId}"]`);
      await channelItem.click();
      await expect.poll(() => hashOf(page)).toBe(`#/c/${workspace.channelName}`);

      // While an input method composes, ↑/↓ and Enter are its own: the palette takes none of them, and nothing runs.
      await page.keyboard.press("ControlOrMeta+k");
      await input.fill("部署");
      const taken = await page.evaluate(`(() => {
        const field = document.querySelector("[data-command-palette-input]");
        field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
        return ["ArrowDown", "ArrowUp", "Enter"].filter(
          (key) => !field.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true })),
        );
      })()`);
      expect(taken).toEqual([]);
      await page.waitForTimeout(200);
      expect(await hashOf(page)).toBe(`#/c/${workspace.channelName}`);
      expect(await input.count()).toBe(1);
      await page.evaluate(`document.querySelector("[data-command-palette-input]").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "部署" }))`);

      // Words nothing matches end with a search for them (↑ wraps to the last entry).
      await input.fill("tide tables");
      await page.locator('[data-command-palette] [data-palette-item="search"]').waitFor();
      await page.keyboard.press("ArrowUp");
      await expect.poll(() => selectedItem(page)).toBe("search");
      await page.keyboard.press("Enter");
      await expect.poll(() => hashOf(page)).toBe("#/search?q=tide%20tables");

      // New Doc opens the Docs page with its own form, title field focused.
      await blur(page);
      await page.keyboard.press("ControlOrMeta+k");
      await input.fill("new doc");
      await expect.poll(() => selectedItem(page)).toBe("action:new-doc");
      await page.keyboard.press("Enter");
      await expect.poll(() => hashOf(page)).toBe("#/docs");
      await expect.poll(() => activeAttr(page, "aria-label")).toBe("Title of a new Doc");

      // ⌘K a second time closes the palette again.
      await page.keyboard.press("ControlOrMeta+k");
      await input.waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await input.waitFor({ state: "detached" });
    } finally {
      await context.close();
    }
  }, 60_000);

  it("starts a Task with c and opens pages with g, outside text fields only", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}`, { waitUntil: "networkidle" });
      await composer(page).waitFor();
      await blur(page);

      // `c` opens New Task over the channel, homed in it.
      await page.keyboard.press("c");
      const dialog = page.getByRole("dialog", { name: "New Task" });
      await dialog.waitFor();
      await expect.poll(() => dialog.innerText()).toContain(`In ${channel}`);
      await page.keyboard.type("Chart the tide");
      await page.keyboard.press("Enter");
      const toast = page.getByText(/^Added T-\d+$/);
      await toast.waitFor();
      const ref = /T-\d+/.exec(await toast.innerText())?.[0] ?? "";
      const { task } = await api<{ task: { title: string; home: { target: string } | null } }>("GET", `/api/tasks/${ref}`);
      expect(task).toMatchObject({ title: "Chart the tide", home: { target: channel } });
      expect(await hashOf(page)).toBe(`#/c/${workspace.channelName}`);

      // `g` then `b` opens the Board.
      await blur(page);
      await page.keyboard.press("g");
      await page.keyboard.press("b");
      await expect.poll(() => hashOf(page)).toBe("#/board");

      // The palette and the keys open the same places, including the whole queue from a filtered Board.
      const jump = async (letter: string, hash: string) => {
        await blur(page);
        await page.keyboard.press("g");
        await page.keyboard.press(letter);
        await expect.poll(() => hashOf(page)).toBe(hash);
      };
      await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).click();
      await page.getByRole("option", { name: "Nobody's" }).click();
      await page.getByRole("button", { name: "Reset" }).waitFor();
      // The list fades out, then gives focus back to the dropdown, where letters are its own. Taking the focus away
      // before that would leave it to come back between two keys (T-1609).
      await expect.poll(() => activeAttr(page, "aria-label")).toBe("Filter Tasks by assignee");
      await jump("q", "#/board?view=decisions");
      await page.locator('[data-board-view="decisions"]').waitFor();
      expect(await page.getByRole("button", { name: "Reset" }).count()).toBe(0);
      await jump("t", "#/threads");
      await page.getByRole("heading", { name: "Threads", exact: true }).waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      const input = page.locator("[data-command-palette-input]");
      await input.waitFor();
      expect(await page.locator('[data-palette-item="page:activity"]').count()).toBe(0);
      await input.fill("for me");
      await expect.poll(() => selectedItem(page)).toBe("page:decisions");
      await page.keyboard.press("Enter");
      await page.locator('[data-board-view="decisions"]').waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await page.locator('[data-palette-item="page:threads"]').click();
      await page.getByRole("heading", { name: "Threads", exact: true }).waitFor();
      await jump("a", "#/activity");
      await jump("d", "#/docs");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("steps through the sidebar with Option/Alt + arrows and keeps text fields their own keys", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    await api("POST", `/api/conversations/${encodeURIComponent(`@${workspace.owner.handle}`)}/messages`, { content: "Tide is in" }, colleague.token);
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/saved`, { waitUntil: "networkidle" });
      const nav = page.locator('nav[aria-label="Conversations"]');
      await nav.locator(`a[data-sidebar-row][href="#/dm/${colleague.handle}"][data-sidebar-unread]`).waitFor();
      // List every direct message, not only those with something new (T-693), so the rows stay put while stepping.
      await nav.locator("button[data-dm-fold]").click();
      const rows = await nav.locator("a[data-sidebar-row]").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
      const saved = rows.indexOf("#/saved");
      expect(rows[saved + 1]).toBe("#/search");
      await blur(page);

      // Saved → Search: the search field does not take focus, the row keeps it.
      await page.keyboard.press("Alt+ArrowDown");
      await expect.poll(() => hashOf(page)).toBe("#/search");
      await page.locator("[data-search-input]").waitFor();
      await page.waitForTimeout(100);
      expect(await activeAttr(page, "href")).toBe("#/search");
      // Search → the first conversation (its message box does not take focus either), then the next row.
      await page.keyboard.press("Alt+ArrowDown");
      await expect.poll(() => hashOf(page)).toBe(rows[saved + 2]);
      await composer(page).waitFor();
      await page.waitForTimeout(100);
      expect(await activeAttr(page, "href")).toBe(rows[saved + 2]);
      await page.keyboard.press("Alt+ArrowDown");
      await expect.poll(() => hashOf(page)).toBe(rows[saved + 3]);
      await expect.poll(() => activeAttr(page, "href")).toBe(rows[saved + 3]);
      await page.keyboard.press("Alt+ArrowUp");
      await expect.poll(() => hashOf(page)).toBe(rows[saved + 2]);

      // With Shift: straight to the next row with something unread.
      await page.keyboard.press("Alt+Shift+ArrowDown");
      await expect.poll(() => hashOf(page)).toBe(`#/dm/${colleague.handle}`);
      await expect.poll(() => activeAttr(page, "href")).toBe(`#/dm/${colleague.handle}`);

      // In the message box, with a two-line draft, the keys move the caret or type; the page stays.
      const box = composer(page);
      await box.click();
      await page.keyboard.type("first line");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("second line");
      await page.keyboard.press("Alt+ArrowUp");
      await page.keyboard.press("Alt+Shift+ArrowDown");
      await page.keyboard.press("Alt+ArrowDown");
      await page.keyboard.type("gbc");
      expect(await hashOf(page)).toBe(`#/dm/${colleague.handle}`);
      expect(await page.getByRole("dialog", { name: "New Task" }).count()).toBe(0);
      expect(await box.inputValue()).toContain("first line\nsecond line");
      expect(await box.inputValue()).toContain("gbc");
    } finally {
      await context.close();
    }
  }, 60_000);
});
