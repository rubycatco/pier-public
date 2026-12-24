/**
 * A section of another Doc open under the line that names it (T-1724), in WebKit: only the reader sees it, it stays with
 * its line, and a comment goes to that Doc.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import type { DocResponse } from "../packages/shared/src/protocol/index.ts";
import { show, SOURCE, tag, under, unsaved, world } from "./web/docUnder.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

/** What the panel stands under. */
const lineAbove = (at: Locator) => at.evaluate((panel) => {
  const place = panel.closest("[data-doc-under]")!;
  return (place.previousElementSibling ?? place.closest("tr")!.previousElementSibling!.previousElementSibling!).textContent;
});
/** Leaves `height` of the screen above the keyboard. */
const keyboard = (page: Page, height: number) =>
  page.evaluate(`Object.defineProperty(visualViewport, "height", { get: () => ${height}, configurable: true }); visualViewport.dispatchEvent(new Event("resize"))`);

describeWeb("A section open under a line (T-1724)", () => {
  it("opens under a paragraph, a list item and a table's row, one to a line, and leaves both Docs as they are", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan, content, text } = await world(api);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const written: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/content")) written.push(request.url());
    });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      await show(page, tag(page, `${rules} §1`));
      await under(page).getByText("Ask before each merge.").waitFor();
      expect(await under(page).getAttribute("aria-label")).toBe(`${rules} under this line`);
      expect(await lineAbove(under(page))).toContain("Merge as in");

      // In a list it stands between the item and the list below it.
      await show(page, tag(page, `${rules} §4`));
      const closing = under(page).filter({ hasText: "Say what changed." });
      await closing.waitFor();
      expect(await closing.evaluate((panel) => panel.closest("li")!.textContent)).toMatch(/Closing.*Say what changed.*below it/s);

      // In a table it takes the table's width and moves no column.
      const row = page.locator("td", { hasText: `${rules} §2` });
      const box = await row.boundingBox();
      await show(page, row.locator("[data-pier-ref]"));
      const same = under(page).filter({ hasText: "One." });
      await same.waitFor();
      expect((await row.boundingBox())!.width).toBe(box!.width);
      expect(await lineAbove(same)).toContain("Name");
      expect(await under(page).count()).toBe(3);

      // A reference inside is a link, and opens nothing under itself. The card says when its section is open.
      await tag(page, `${rules} §4`).hover();
      await page.getByRole("button", { name: "Close under this line" }).click();
      await closing.waitFor({ state: "detached" });
      await under(page).first().getByRole("button", { name: `Close ${rules}` }).click();
      await expect.poll(() => under(page).count()).toBe(1);

      expect(written).toEqual([]);
      expect(await text(plan)).toBe(content);
      expect(await text(rules)).toBe(SOURCE);
      await page.reload();
      await tag(page, `${rules} §1`).waitFor();
      expect(await under(page).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("stays under its line with the cursor in it while others change the text, and closes when the line is gone", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan, write } = await world(api);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      await show(page, tag(page, `${rules} §1`));
      await under(page).getByRole("button", { name: "Edit" }).click();
      const field = under(page).getByRole("textbox");
      await field.fill("Half a");
      await write(plan, (now) => now.replace("First.", "First.\n\nA new line above.\n\n- And a list"));
      await page.getByText("A new line above.").waitFor();
      await page.keyboard.type(" sentence");
      expect(await field.inputValue()).toBe("Half a sentence");
      expect(await field.evaluate((element) => element.closest("[data-doc-under]")!.previousElementSibling!.textContent)).toContain("Merge as in");

      await write(plan, (now) => now.replace("Merge as in", "Merge the way"));
      await page.getByText("Merge the way").waitFor();
      await expect.poll(() => under(page).count()).toBe(0);
      expect((await unsaved(page))[rules]!.content).toContain("Half a sentence");
      await show(page, tag(page, `${rules} §1`));
      await under(page).getByRole("button", { name: "Continue editing" }).click();
      expect(await field.inputValue()).toBe("Half a sentence");
      await under(page).getByRole("button", { name: `Close ${rules}` }).click();

      // A line that goes on after its old text is another line, a heading that names another section most of all.
      const row = page.locator("td [data-pier-ref]").first();
      const by = page.locator(".doc-prose h2 [data-pier-ref]");
      for (const link of [by, row, tag(page, `${rules} §4`)]) await show(page, link);
      await expect.poll(() => under(page).count()).toBe(3);
      await write(plan, (now) => now.replace("First.", "First, again.").replace(`## By ${rules} §1`, `## By ${rules} §10`).replace(`- Closing: ${rules} §4`, `- Closing: ${rules} §4, or not`));
      await page.getByRole("heading", { name: "§10" }).waitFor();
      await expect.poll(() => under(page).count()).toBe(1);
      expect(await lineAbove(under(page))).toContain(`Merge${rules} §1`);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("comments on the section or on what is selected, never on a heading that stands twice or a section found by its number alone", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan } = await world(api);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const quotes = async () => (await api<{ comments: { anchor: { quote: string } | null; body: string }[] }>("GET", `/api/docs/${rules}/comments`)).comments.map(({ anchor, body }) => [anchor?.quote, body]);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      await show(page, tag(page, `${rules} §1`));
      const panel = under(page);
      await panel.getByRole("button", { name: "Comment" }).click();
      await page.keyboard.type("Why each?");
      await panel.getByRole("button", { name: "Comment", exact: true }).click();
      await expect.poll(quotes).toEqual([["## Merging", "Why each?"]]);

      await panel.getByText("Then wait.").selectText();
      await panel.getByRole("button", { name: "Comment" }).click();
      // The page around it offers nothing for a selection in here.
      expect(await page.locator("[data-doc-comment-popup]").count()).toBe(0);
      await page.keyboard.type("How long?");
      await panel.getByRole("button", { name: "Comment", exact: true }).click();
      await expect.poll(quotes).toEqual([["## Merging", "Why each?"], ["Then wait.", "How long?"]]);

      await show(page, tag(page, `${rules} §2`));
      const twice = panel.filter({ hasText: "One." });
      await twice.getByRole("button", { name: "Comment" }).click();
      await twice.getByRole("alert").waitFor();
      expect(await twice.getByRole("textbox").count()).toBe(0);

      // A link whose address stands in another section works, and what follows it is still quoted from the right place.
      const linked = (await api<DocResponse>("POST", "/api/docs", { title: "Links", content: "## Read\n\nRead [the guide][g].\n\nThen wait.\n\n## End\n\n[g]: https://guide.example" })).doc.ref;
      const reader = (await api<DocResponse>("POST", "/api/docs", { title: "Reader", content: `See ${linked} §1.\n\nSee ${rules} §1「Merging rules」.` })).doc.ref;
      await page.goto(`${server.url}/#/d/${reader}`);
      await show(page, page.locator(".doc-prose [data-pier-ref]").first());
      expect(await panel.getByRole("link", { name: "the guide" }).getAttribute("href")).toBe("https://guide.example");
      await panel.getByText("Then wait.").selectText();
      await panel.getByRole("button", { name: "Comment" }).click();
      expect(await panel.locator("[data-doc-attached-quote]").innerText()).toContain("Then wait.");

      await panel.getByRole("button", { name: `Close ${linked}` }).click();
      await panel.waitFor({ state: "detached" });
      await show(page, tag(page, `${rules} §1`));
      await panel.getByText("Ask before each merge.").waitFor();
      expect(await panel.getByRole("button", { name: /Edit|Comment/ }).count()).toBe(0);
      expect(await panel.innerText()).toContain(`Open ${rules} to change it or comment on it.`);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("on a phone opens from the card a tap shows, no wider than the screen", async ({ web: { api, browser, server, signIn } }) => {
    const { rules, plan } = await world(api);
    const context = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${plan}`);
      for (const link of [tag(page, `${rules} §1`), page.locator("td [data-pier-ref]").first()]) {
        await link.tap();
        await page.getByRole("button", { name: "Show under this line" }).tap();
        await under(page).getByText("Ask before each merge.").waitFor();
        const box = (await under(page).boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(375);
        expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(375);
        await under(page).getByRole("button", { name: "Edit" }).tap();
        await under(page).getByRole("textbox").tap();
        // With the keyboard up, the whole row that saves can still be brought above it.
        await keyboard(page, 420);
        const save = under(page).getByRole("button", { name: `Save to ${rules}` });
        await expect.poll(() => save.evaluate((button) => {
          button.scrollIntoView({ block: "end" });
          const { left, right, top, bottom } = button.getBoundingClientRect();
          const over = button.ownerDocument.elementFromPoint((left + right) / 2, bottom - 2);
          // The scroll stops at whole pixels.
          return top >= 0 && bottom <= 421 && button.contains(over) ? "clear" : `${top} to ${bottom}, under ${over?.outerHTML.slice(0, 120)}`;
        })).toBe("clear");
        await keyboard(page, 720);
        await under(page).getByRole("button", { name: `Close ${rules}` }).tap();
        await under(page).waitFor({ state: "detached" });
      }
    } finally {
      await context.close();
    }
  }, 60_000);
});
