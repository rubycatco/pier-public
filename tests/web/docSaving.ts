/** A Doc that saves itself, open in a browser for the suites that write in it (T-2148). */

import type { BrowserContext, BrowserContextOptions, Page, Route } from "playwright";
import { expect } from "vitest";

import type { DocContentResponse } from "../../packages/shared/src/protocol/index.ts";
import type { WebStack } from "./stack.ts";

export const NOTES = "# Notes\n\nOne.\n\nTwo.\n\nThree.\n\n- [ ] Buy rope\n- [x] Paint hull\n\nLast.";
const DESK: BrowserContextOptions = { viewport: { width: 1280, height: 900 } };
export const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

export const source = (page: Page) => page.locator(".cm-content");
export const shown = (page: Page) => page.locator(".doc-prose > .markdown");
export const state = (page: Page) => page.locator("[data-save-state]");
export const bar = (page: Page) => page.locator("[data-save-bar]");

/** Until what is read is `wanted`; the page's clock runs ahead meanwhile, so that its pauses take no time here. */
export const comes = (page: Page, read: () => Promise<string>, wanted: string) => expect.poll(async () => {
  const now = await read();
  if (now !== wanted) await page.clock.runFor(500);
  return now;
}, { timeout: 15_000, interval: 50 }).toBe(wanted);
/** So long on the page's clock, and a moment for what the page then does to be seen. */
export const pass = async (page: Page, ms: number): Promise<void> => {
  await page.clock.runFor(ms);
  await page.waitForTimeout(100);
};
export const says = (page: Page, words: string) => comes(page, async () => (await state(page).allTextContents()).join(), words);

interface Written {
  readonly page: Page;
  readonly ref: string;
  /** What the page asked to have saved, in order. */
  readonly sent: { base_version: number; content: string; publish_drafts: boolean; reopen?: boolean }[];
  text(): Promise<string>;
  /** Until the server has this text. */
  stored(text: string): Promise<void>;
  /** Until the page has asked for so many saves. */
  asked(times: number): Promise<void>;
  /** The agent changes the Doc. */
  write(...edits: readonly (readonly [string, string])[]): Promise<unknown>;
  /** What happens to the next save on its way, once. */
  next(act: (route: Route) => Promise<void>): Promise<void>;
  /** Goes into the paragraph with these words, to their end. */
  into(words: string): Promise<void>;
}

/** What the browser keeps of the first case's sign-in, for the others. */
let signedIn: Awaited<ReturnType<BrowserContext["storageState"]>> | undefined;

/** A page of the owner's, signed in, whose clock the test moves. */
export async function onPage(web: WebStack, act: (page: Page) => Promise<void>, look: BrowserContextOptions = DESK): Promise<void> {
  const context = await web.browser.newContext({ ...look, serviceWorkers: "block", ...(signedIn && { storageState: signedIn }) });
  try {
    await context.clock.install();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    if (signedIn === undefined) {
      await web.signIn(page);
      signedIn = await context.storageState();
    }
    await act(page);
  } finally {
    await context.close();
  }
}

export async function writing(web: WebStack, act: (doc: Written) => Promise<void>, { content = NOTES, look = DESK }: { content?: string; look?: BrowserContextOptions } = {}): Promise<void> {
  const { api, server, workspace } = web;
  const { doc: { ref } } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content });
  const read = () => api<DocContentResponse>("GET", `/api/docs/${ref}`);
  const sent: Written["sent"] = [];
  await onPage(web, async (page) => {
    page.on("request", (request) => {
      if (request.method() === "PUT" && request.url().endsWith(`${ref}/content`)) sent.push(request.postDataJSON());
    });
    await page.goto(`${server.url}/#/d/${ref}`);
    await page.getByRole("article", { name: `Text of ${ref}` }).waitFor();
    await act({
      page,
      ref,
      sent,
      text: async () => (await read()).content,
      stored: (wanted) => comes(page, async () => (await read()).content, wanted),
      asked: (times) => comes(page, async () => String(sent.length), String(times)),
      write: (...edits) => api("POST", `/api/docs/${ref}/edits`, { edits: edits.map(([old_text, new_text]) => ({ old_text, new_text })) }, workspace.agent.token),
      next: async (handle) => {
        await page.route(`**/api/docs/${ref}/content`, handle, { times: 1 });
      },
      into: async (words) => {
        await shown(page).getByText(words, { exact: true }).click({ position: { x: 10, y: 12 } });
        await expect.poll(() => source(page).innerText()).toBe(words);
        await page.keyboard.press("End");
      },
    });
  }, look);
}
