/** What the tests that write in a Doc share (T-2148). */

import type { Page } from "playwright";

import type { WebApi } from "./harness.ts";

/** Opens the editor from the menu: on a desk no button does, since a click in the text is enough. */
export async function startWriting(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^More actions for D-/ }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await page.locator(".cm-content").waitFor();
}

/** Leaves the text, and waits until every word is stored. */
export async function leaveSaved(page: Page): Promise<void> {
  await page.locator(".cm-content").focus();
  // The first Escape would only let go of selected words.
  if (await page.evaluate("!getSelection().isCollapsed")) {
    await page.keyboard.press("ArrowRight");
    await page.getByRole("group", { name: "Format" }).waitFor({ state: "detached" });
  }
  await page.keyboard.press("Escape");
  await page.locator(".cm-content").waitFor({ state: "detached" });
  await page.locator("[data-save-state=saved]").waitFor();
}

/**
 * Makes a Doc the guide of a channel, a new one unless named: such a Doc does not save itself, but has `Edit`, and `Save`
 * and `Cancel` under it.
 */
export async function asGuide(api: WebApi, ref: string, channel?: string): Promise<void> {
  const name = channel ?? `guided-by-${ref.toLowerCase()}`;
  if (channel === undefined) await api("POST", "/api/channels", { name, private: false, members: [] });
  await api("POST", `/api/channels/${name}/guide`, { doc: ref });
}
