/**
 * A section edited under the line that names it (T-1724), in WebKit: a change goes to its own Doc, and an unsaved text is
 * never lost to another window, another place on the page or a save that answers late.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import { show, SOURCE, tag, under, unsaved, world } from "./web/docUnder.ts";
import { asGuide } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const taken = (page: Page) => page.locator("[data-doc-draft-taken]");

describeWeb("A section edited under a line (T-1724)", () => {
  it("saves to the other Doc with its version, and settles a conflict there without sending draft comments", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan, content, text, write } = await world(api);
    await api("POST", `/api/docs/${rules}/comments`, { body: "Not sent yet.", draft: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const sent: { base_version: number; publish_drafts?: boolean }[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/content")) sent.push(request.postDataJSON());
    });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      await show(page, tag(page, `${rules} §1`));
      await under(page).getByRole("button", { name: "Edit" }).click();
      const field = under(page).getByRole("textbox");
      expect(await field.inputValue()).toBe("Ask before each merge.\n\nThen wait.");
      await field.fill("Ask before every merge.\n\nThen wait.");
      await field.press("Meta+s");
      await under(page).getByText("Ask before every merge.").waitFor();
      expect(await text(rules)).toBe(SOURCE.replace("each merge", "every merge"));
      expect(await unsaved(page)).toEqual({});

      // Someone changes the same line while it is being changed here.
      await under(page).getByRole("button", { name: "Edit" }).click();
      await field.fill("Ask me first.\n\nThen wait.");
      await write(rules, (now) => now.replace("Ask before every merge.", "Ask the owner.").replace("Say what changed.", "Say it all."));
      await under(page).getByRole("button", { name: `Save to ${rules}` }).click();
      await under(page).getByText("Nothing was saved.").waitFor();
      await under(page).getByRole("radio", { name: /Keep yours/ }).check();
      await under(page).getByRole("button", { name: "Save with these choices" }).click();
      await under(page).locator("p", { hasText: "Ask me first." }).waitFor();
      expect(await text(rules)).toBe(SOURCE.replace("Ask before each merge.", "Ask me first.").replace("Say what changed.", "Say it all."));
      expect(sent.map((each) => each.publish_drafts)).toEqual([false, false, false]);
      expect(await text(plan)).toBe(content);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("never writes over a text the reader has unsaved in another window or place", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan, text } = await world(api);
    await asGuide(api, rules);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const beside = await context.newPage();
    const whole = await context.newPage();
    for (const page of [beside, whole]) page.setDefaultTimeout(10_000);
    const editor = whole.locator(".doc-editor .cm-content");
    try {
      await signIn(beside);
      // The whole Doc is open to edit, still as it was. A section of it is changed elsewhere, then the whole.
      await whole.goto(`${server.url}/#/d/${rules}`);
      await whole.getByRole("button", { name: "Edit", exact: true }).click();
      await editor.waitFor();
      await beside.goto(`${server.url}/#/d/${plan}`);
      await show(beside, tag(beside, `${rules} §1`));
      await under(beside).getByRole("button", { name: "Edit" }).click();
      const field = under(beside).first().getByRole("textbox");
      await field.fill("From the plan.");
      await editor.click();
      await whole.keyboard.type("X");
      await taken(whole).waitFor();
      expect((await unsaved(whole))[rules]!.content).toBe(SOURCE.replace("Ask before each merge.\n\nThen wait.", "From the plan."));
      expect(await whole.getByRole("button", { name: "Save", exact: true }).count()).toBe(0);
      // Closing drops what shows here, so it asks. The other text stays.
      await whole.getByRole("button", { name: "Close", exact: true }).click();
      await whole.getByRole("button", { name: "Discard changes" }).click();
      expect((await unsaved(whole))[rules]!.content).toContain("From the plan.");

      // A second place on the same page is no different.
      await show(beside, beside.locator("td [data-pier-ref]").first());
      expect(await under(beside).count()).toBe(2);
      await under(beside).last().getByRole("button", { name: "Continue editing" }).click();
      await under(beside).last().getByRole("textbox").fill("From the table.");
      await field.press("End");
      await field.press("!");
      await taken(beside).waitFor();
      expect(await under(beside).first().getByRole("textbox").inputValue()).toBe("From the plan.!");
      expect((await unsaved(beside))[rules]!.content).toContain("From the table.");
      // What was written here is on no other screen, so it can be copied: the section as shown, not the whole Doc.
      await beside.evaluate("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.copied = text; } } })");
      await taken(beside).getByRole("button", { name: "Copy this text" }).click();
      await expect.poll(() => beside.evaluate("window.copied")).toBe("From the plan.!");
      await under(beside).last().getByRole("button", { name: "Cancel" }).click();
      await under(beside).last().getByRole("button", { name: "Discard changes" }).click();
      await under(beside).first().getByRole("button", { name: "Close", exact: true }).click();
      await under(beside).first().getByRole("button", { name: "Discard changes" }).click();
      expect(await unsaved(beside)).toEqual({});

      // The other way round: open here first, then the whole Doc is changed.
      await under(beside).first().getByRole("button", { name: "Edit" }).click();
      await whole.getByRole("button", { name: "Edit", exact: true }).click();
      await editor.click();
      await whole.keyboard.type("Y");
      await expect.poll(async () => (await unsaved(whole))[rules]?.content).toContain("Y");
      const kept = (await unsaved(whole))[rules];
      await field.fill("Too late.");
      await taken(beside).waitFor();
      expect((await unsaved(beside))[rules]).toEqual(kept);
      await under(beside).first().getByRole("button", { name: "Close", exact: true }).click();
      await under(beside).first().getByRole("button", { name: "Discard changes" }).click();
      // It changes more than this section, so it is gone on with there.
      await expect.poll(() => under(beside).first().innerText()).toMatch(/You have unsaved changes to D-\d+\. Go on there|Continue editing/);
      expect(await text(rules)).toBe(SOURCE);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("asks before it closes on words that are kept nowhere else, and offers to copy them when it could not ask", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan } = await world(api);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const copied = () => page.evaluate("window.copied");
    try {
      await page.addInitScript("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.copied = text; } } })");
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      const line = tag(page, `${rules} §1`);
      await show(page, line);
      const first = under(page).first();
      const last = under(page).last();
      await first.getByRole("button", { name: "Edit" }).click();
      await first.getByRole("textbox").fill("Mine.");
      await show(page, page.locator("td [data-pier-ref]").first());
      await last.getByRole("button", { name: "Continue editing" }).click();
      await last.getByRole("textbox").fill("Other.");

      // Nothing was typed in the first since, so only closing finds out.
      await first.getByRole("button", { name: `Close ${rules}` }).click();
      await taken(page).waitFor();
      await first.getByRole("button", { name: "Keep open" }).click();
      expect(await first.getByRole("textbox").inputValue()).toBe("Mine.");
      await taken(page).getByRole("button", { name: "Copy this text" }).click();
      await expect.poll(copied).toBe("Mine.");
      await line.hover();
      await page.getByRole("button", { name: "Close under this line" }).click();
      await first.getByRole("button", { name: "Discard changes" }).click();
      await expect.poll(() => under(page).count()).toBe(1);
      expect((await unsaved(page))[rules]!.content).toContain("Other.");

      // What is kept as the draft closes without a question. (A card misses a pointer that comes as the panel goes.)
      await page.waitForTimeout(100);
      await show(page, line);
      await first.getByRole("button", { name: "Continue editing" }).click();
      await first.getByRole("textbox").fill("Third.");
      await first.getByRole("button", { name: `Close ${rules}` }).click();
      await expect.poll(() => under(page).count()).toBe(1);

      // Another page takes the panel along without asking.
      await page.goto(`${server.url}/#/d/${rules}`);
      const toast = page.locator('[data-type="error"]').filter({ has: page.locator("button") });
      await toast.getByText(`Your edits to ${rules} weren't saved`).waitFor();
      await toast.locator("button", { hasText: "Copy this text" }).click();
      await expect.poll(copied).toBe("Other.");
      expect((await unsaved(page))[rules]!.content).toContain("Third.");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps what is written after a save was sent, when that save answers late", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan } = await world(api);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    await page.route(`**/api/docs/${rules}/content`, async (route) => {
      await held;
      await route.continue();
    });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      await show(page, tag(page, `${rules} §1`));
      await under(page).getByRole("button", { name: "Edit" }).click();
      await under(page).getByRole("textbox").fill("Sent.");
      await under(page).getByRole("button", { name: `Save to ${rules}` }).click();
      await under(page).getByRole("button", { name: `Close ${rules}` }).click();
      await show(page, tag(page, `${rules} §1`));
      await under(page).getByRole("button", { name: "Continue editing" }).click();
      await under(page).getByRole("textbox").fill("Sent, and more.");
      const answered = page.waitForResponse((response) => response.url().endsWith("/content"));
      release();
      expect((await answered).status()).toBe(200);
      await under(page).getByText("changed while you were editing").waitFor();
      expect(await under(page).getByRole("textbox").inputValue()).toBe("Sent, and more.");
      expect((await unsaved(page))[rules]!.content).toContain("Sent, and more.");
    } finally {
      release();
      await context.close();
    }
  }, 60_000);
});
