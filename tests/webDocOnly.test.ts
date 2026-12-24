/**
 * One section of a Doc shown alone (T-1724), in WebKit: the address keeps it through a reload and for whoever gets the
 * link, Back leads to the whole text where the reader was, and what has to be seen elsewhere shows the whole Doc.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const FILLER = "Some text to read here.\n\n".repeat(30);
const CONTENT = `# Harbor guide

> Read this first.

## Arrivals

${FILLER}## Pilots

Call the pilot before the breakwater.

### At night

Show two lights.

---

## Departures

${FILLER}Leave with the tide.`;

const heading = (page: Page, slug: string) => page.locator(`[data-doc-heading="${slug}"]`);
const topOf = async (page: Page, slug: string) => Math.round((await heading(page, slug).boundingBox())?.y ?? -1);
const bar = (page: Page) => page.getByRole("navigation", { name: "Section shown" });
/** The headings on the page now. */
const shown = (page: Page) =>
  page.locator("[data-doc-heading]").evaluateAll((all) => all.filter((each) => each.getClientRects().length > 0).map((each) => each.getAttribute("data-doc-heading")));

describeWeb("One section of a Doc alone (T-1724)", () => {
  let docRef = "";

  it.beforeAll(async ({ web: { api } }) => {
    docRef = (await api<DocResponse>("POST", "/api/docs", { title: "Harbor guide", content: CONTENT })).doc.ref;
  }, 60_000);

  it("shows the section and what is under it, survives a reload, and Back returns to the same place", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${docRef}`);
      await heading(page, "pilots").waitFor();
      await heading(page, "pilots").scrollIntoViewIfNeeded();
      const before = await topOf(page, "pilots");
      expect(before).toBeGreaterThan(200);
      await heading(page, "pilots").hover();
      await page.getByRole("button", { name: "Show only this section: Pilots" }).click();

      await bar(page).waitFor();
      expect(await bar(page).innerText()).toMatch(/Harbor guide\s*\/\s*Pilots\s*Whole Doc/);
      expect(await shown(page)).toEqual(["pilots", "at-night"]);
      expect(page.url()).toContain("section=pilots&only=1");
      expect(await page.getByText("Read this first.").isVisible()).toBe(false);

      // Alone on paper too, though a fold prints open.
      await page.emulateMedia({ media: "print" });
      expect(await shown(page)).toEqual(["pilots", "at-night"]);
      expect(await bar(page).isVisible()).toBe(false);
      await page.emulateMedia({ media: null });

      await page.reload();
      await bar(page).waitFor();
      await expect.poll(() => shown(page)).toEqual(["pilots", "at-night"]);

      // One level down replaces the entry: one Back is the whole Doc again. After the reload only the heading is known.
      await heading(page, "at-night").hover();
      await page.getByRole("button", { name: "Show only this section: At night" }).click();
      await expect.poll(() => shown(page)).toEqual(["at-night"]);
      await bar(page).getByRole("button", { name: "Pilots" }).click();
      await expect.poll(() => shown(page)).toEqual(["pilots", "at-night"]);
      await page.goBack();
      await bar(page).waitFor({ state: "detached" });
      expect(page.url()).not.toContain("only");
      expect(await shown(page)).toEqual(["harbor-guide", "arrivals", "pilots", "at-night", "departures"]);
      expect(await heading(page, "pilots").isVisible()).toBe(true);
      expect(await topOf(page, "pilots")).toBeLessThan(300);

      // Without a reload it is back to the pixel.
      await heading(page, "departures").scrollIntoViewIfNeeded();
      const departures = await topOf(page, "departures");
      await heading(page, "departures").hover();
      await page.getByRole("button", { name: "Show only this section: Departures" }).click();
      await expect.poll(() => shown(page)).toEqual(["departures"]);
      await page.keyboard.press("Escape");
      await bar(page).waitFor({ state: "detached" });
      await expect.poll(() => topOf(page, "departures")).toBe(departures);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("opens from a link, says when the section is gone, and shows all when something outside it is asked for", async ({ web: { api, browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const { comment } = await api<{ comment: { number: number } }>("POST", `/api/docs/${docRef}/comments`, { body: "Which tide?", quote: "Leave with the tide." });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${docRef}?section=pilots&only=1`);
      await bar(page).waitFor();
      await expect.poll(() => shown(page)).toEqual(["pilots", "at-night"]);

      // The contents choose which section shows; the comment's passage is outside it.
      const contents = page.getByRole("navigation", { name: "Table of contents" });
      await contents.getByRole("button", { name: "Arrivals" }).filter({ visible: true }).click();
      await expect.poll(() => shown(page)).toEqual(["arrivals"]);
      await page.locator(`#doc-comment-${comment.number}`).getByRole("button", { name: /Leave with the tide/ }).click();
      await bar(page).waitFor({ state: "detached" });
      await expect.poll(() => page.locator(".doc-prose").getByText("Leave with the tide.").isVisible()).toBe(true);
      expect(page.url()).not.toContain("only");

      await page.goto(`${server.url}/#/d/${docRef}?section=tugs&only=1`);
      await page.locator("[data-doc-section-note]").waitFor();
      expect(await page.locator("[data-doc-section-note]").innerText()).toContain("tugs is not in this Doc now.");
      expect(await bar(page).count()).toBe(0);
      expect((await shown(page)).length).toBe(5);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("shows the whole Doc once it is edited, with the line clicked where it was", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${docRef}?section=at-night&only=1`);
      const line = page.getByText("Show two lights.");
      const before = (await line.boundingBox())!.y;
      await line.click({ position: { x: 20, y: 10 } });
      const editor = page.locator(".doc-editor .cm-content");
      await editor.waitFor();
      await expect.poll(async () => Math.abs((await editor.boundingBox())!.y - before)).toBeLessThan(12);
      expect(await bar(page).count()).toBe(0);
      expect(page.url()).toContain("section=at-night");
      expect(page.url()).not.toContain("only");
      expect((await shown(page)).length).toBe(5);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("on a phone says what the button does, starts at the heading, and still goes back to the list it was opened from", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const only = (name: string) => page.getByRole("button", { name: `Show only this section: ${name}` });
    try {
      await signIn(page);
      await api("POST", `/api/docs/${docRef}/comments`, { body: `@${workspace.owner.handle} see the pilots.` }, workspace.agent.token);
      await page.goto(`${server.url}/#/activity`);
      await page.locator(`a[href^="#/d/${docRef}"]`).first().tap();
      await page.getByRole("link", { name: "Back to Activity" }).waitFor();
      await page.getByRole("button", { name: "Hide comments" }).tap();
      expect(await only("Pilots").innerText()).toBe("Only this section");
      await only("Pilots").tap();
      await bar(page).waitFor();
      const contents = page.locator(".doc-toc-top");
      /** The heading is the first thing under the bars, not behind them. */
      const first = async () => {
        const bars = (await contents.boundingBox())!;
        const room = (await heading(page, "pilots").boundingBox())!.y - bars.y - bars.height;
        return room > 0 && room < 48;
      };
      await expect.poll(first).toBe(true);

      // Neither showing the whole Doc for an edit, nor a second and a third section after that, loses the way back.
      await page.getByRole("button", { name: "Edit", exact: true }).tap();
      await bar(page).waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Cancel" }).tap();
      await only("Departures").tap();
      await bar(page).waitFor();
      await page.getByRole("button", { name: "Whole Doc" }).tap();
      await bar(page).waitFor({ state: "detached" });
      await only("Pilots").tap();
      await only("At night").tap();
      await expect.poll(() => shown(page)).toEqual(["at-night"]);
      await page.getByRole("link", { name: "Back to Activity" }).tap();
      await expect.poll(() => page.url()).toBe(`${server.url}/#/activity`);

      // The address may name the section already, somewhere down the page.
      await page.goto(`${server.url}/#/d/${docRef}?section=pilots`);
      await expect.poll(first).toBe(true);
      await only("Pilots").tap();
      await bar(page).waitFor();
      await expect.poll(first).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("beside a channel, closing the Doc leaves for the channel whatever shows of the Doc", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const target = `#${workspace.channelName}`;
    await api("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content: `Read ${docRef} first.` });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const pane = page.locator("[data-side-pane]");
    const channel = `${server.url}/#/c/${workspace.channelName}`;
    try {
      await signIn(page);
      await page.goto(channel);
      const link = page.locator(`main [data-pier-ref="${docRef}"]`).first();
      await link.click();
      await pane.waitFor();
      const entries = await page.evaluate("history.length");
      for (const [name, headings] of [["Pilots", 2], ["At night", 1]] as const) {
        await pane.getByRole("heading", { name }).hover();
        await pane.getByRole("button", { name: `Show only this section: ${name}` }).click();
        await expect.poll(async () => (await shown(page)).length).toBe(headings);
        expect(await page.evaluate("history.length")).toBe((entries as number) + 1);
      }
      await pane.getByRole("button", { name: /^Close/ }).first().click();
      await pane.waitFor({ state: "detached" });
      expect(page.url()).toBe(channel);
      // The browser's own Back still goes through the whole Doc.
      await link.click();
      await pane.getByRole("heading", { name: "Pilots" }).hover();
      await pane.getByRole("button", { name: "Show only this section: Pilots" }).click();
      await bar(page).waitFor();
      await page.goBack();
      await bar(page).waitFor({ state: "detached" });
      await pane.waitFor();
      await page.goBack();
      await pane.waitFor({ state: "detached" });
      expect(page.url()).toBe(channel);
    } finally {
      await context.close();
    }
  }, 60_000);
});
