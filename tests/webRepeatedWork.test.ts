/**
 * Work the page must not do again when nothing it is about changed (T-1744), in WebKit, counted by the calls each kind
 * of work makes to the browser:
 *
 * 1. A draft with an `@` in it is parsed once for each change to it, however much is said about it above the box.
 * 2. A Doc's text is not parsed again when its comments open or close, or when a section's link is copied.
 * 3. A step of a scroll measures the rows in view, not every row of the conversation.
 * 4. A message somewhere else draws no row of the open conversation again. One in it, or in a thread under it, does show.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { DocResponse, SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import { MENTION_PATTERN_SOURCE } from "../packages/web/src/messages/mention.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// What a test makes, such as a channel by its name, would fail its second attempt on the same Pier.
const it = webTests({ ownPier: true });

const ROWS = 60;

interface Work {
  /** Drafts searched for whom they name. */
  drafts: number;
  /** Pieces of the Doc's text searched for references, which every parse of it does. */
  docTexts: number;
  /** `offsetTop` and `offsetHeight` read. */
  measured: number;
  /** Times of day written: each message row writes at least one. */
  times: number;
}

/** Counts, before the page's own code runs, the calls to the browser each kind of work makes. */
async function countWork(page: Page): Promise<() => Promise<Work>> {
  await page.addInitScript(`(() => {
    const work = (globalThis.pierWork = { drafts: 0, docTexts: 0, measured: 0, times: 0 });
    const mention = ${JSON.stringify(MENTION_PATTERN_SOURCE)};
    const matchAll = String.prototype.matchAll;
    String.prototype.matchAll = function (pattern) {
      if (pattern.source === mention) work.drafts += 1;
      else if (pattern.source.endsWith(mention) && this.includes("harbour")) work.docTexts += 1;
      return matchAll.call(this, pattern);
    };
    for (const key of ["offsetTop", "offsetHeight"]) {
      const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
      Object.defineProperty(HTMLElement.prototype, key, { ...own, get() { work.measured += 1; return own.get.call(this); } });
    }
    const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
    Intl.DateTimeFormat.prototype.formatToParts = function (date) {
      if (this.resolvedOptions().minute !== undefined) work.times += 1;
      return formatToParts.call(this, date);
    };
  })()`);
  let before: Work = { drafts: 0, docTexts: 0, measured: 0, times: 0 };
  /** The work done since this was last asked. */
  return async () => {
    const now = await page.evaluate<Work>("({ ...pierWork })");
    const since = Object.fromEntries(Object.entries(now).map(([key, count]) => [key, count - before[key as keyof Work]])) as unknown as Work;
    before = now;
    return since;
  };
}

const twoFrames = (page: Page): Promise<void> => page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))");

describeWeb("work the page does not repeat (T-1744)", () => {
  it("parses a draft with a mention once for each change, and a Doc only when its text changes", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await page.addInitScript('Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.resolve() } })');
      const work = await countWork(page);
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      const box = page.locator("[data-composer-box] textarea").last();
      const handle = `@${workspace.agent.handle}`;
      await box.fill("Look, ");
      await work();
      await box.pressSequentially(`${handle} now`);
      await expect.poll(() => page.locator("[data-send-preview]").textContent(), { timeout: 20_000 }).toBe(`Goes to ${handle}`);
      // The space after the handle is not sent, so it changes nothing.
      expect((await work()).drafts).toBe(`${handle}now`.length);
      await box.fill("");

      const content = Array.from({ length: 6 }, (_, at) => `## Section ${at}\n\nWhat the harbour said, part ${at}.`).join("\n\n");
      const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Harbour", content });
      await api("POST", `/api/docs/${doc.ref}/comments`, { body: "On one part.", quote: "What the harbour said, part 2." });
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const comments = page.locator("#doc-comments");
      const toggle = page.getByRole("button", { name: /^Comments\b/ });
      await comments.waitFor();
      expect((await work()).docTexts).toBeGreaterThan(0);
      await toggle.click();
      await comments.waitFor({ state: "hidden" });
      await toggle.click();
      await comments.waitFor();
      await page.locator("[data-doc-heading]").nth(3).hover();
      await page.getByRole("button", { name: "Copy link to Section 3" }).click();
      await page.getByRole("button", { name: "Copied link to Section 3" }).waitFor();
      // Its badge opens the comments whichever way they stand when it is pressed.
      await toggle.click();
      await comments.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Jump to comment 1" }).click();
      await comments.waitFor();
      await page.waitForLoadState("networkidle");
      expect((await work()).docTexts).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("measures and draws only the rows a scroll or a message is about", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const here = `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}`;
    const sent = await Promise.all(Array.from({ length: ROWS }, (_, at) =>
      api<SendMessageResponse>("POST", `${here}/messages`, { content: `Message ${at}\n\nand a second line`, force: true }, workspace.agent.token)));
    const root = Math.max(...sent.map(({ message }) => message.conv_seq));
    await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}:${root}`)}/messages`, { content: "First reply", force: true }, workspace.agent.token);
    await api("POST", "/api/channels", { name: "elsewhere", private: false });
    await api("POST", "/api/channels/%23elsewhere/members", { handles: [workspace.agent.handle] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const work = await countWork(page);
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      const rows = page.locator("[data-chat-row]");
      await expect.poll(() => rows.count()).toBeGreaterThan(40);
      const count = await rows.count();
      const bar = page.locator(`[data-reply-bar="${root}"]`);
      await expect.poll(() => bar.textContent()).toContain("1 reply");

      await twoFrames(page);
      await work();
      const steps = 10;
      await page.evaluate(`(async () => {
        const box = document.querySelector("[data-message-scroller]");
        for (let step = 0; step < ${steps}; step += 1) {
          box.scrollTop -= 40;
          await new Promise(requestAnimationFrame);
        }
      })()`);
      await twoFrames(page);
      expect((await work()).measured / steps).toBeLessThan(count);
      await page.getByRole("button", { name: /^(Jump to the newest|New messages)/ }).click();
      await twoFrames(page);

      await work();
      const read = page.waitForResponse((response) => response.url().includes("/api/inbox"));
      await api("POST", "/api/conversations/%23elsewhere/messages", { content: "Elsewhere", force: true }, workspace.agent.token);
      await read;
      await page.waitForLoadState("networkidle");
      await twoFrames(page);
      expect((await work()).times).toBeLessThan(count / 2);

      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}:${root}`)}/messages`, { content: "Second reply", force: true }, workspace.agent.token);
      await expect.poll(() => bar.textContent()).toContain("2 replies");
      await api("POST", `${here}/messages`, { content: "One more here", force: true }, workspace.agent.token);
      await expect.poll(() => rows.last().textContent()).toContain("One more here");
    } finally {
      await context.close();
    }
  }, 90_000);
});
