import type { Page } from "playwright";
import { expect } from "vitest";

import type { DocCommentResponse, DocResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const text = [
  "## Launch",
  "Ship the beta on Monday after the review.",
  "Tell the support team before the release notes go out.",
  "Collect feedback for a week and then decide.",
].join("\n\n");

/** Selects all of the paragraph holding `words` and returns the selection's box. */
async function selectParagraph(page: Page, words: string): Promise<{ top: number; bottom: number; left: number; right: number }> {
  // The text is drawn after the Doc has come, which `networkidle` does not wait for.
  await page.locator(".doc-prose p").filter({ hasText: words }).first().waitFor();
  return page.evaluate(`(() => {
    const p = [...document.querySelectorAll(".doc-prose p")].find((el) => el.textContent.includes(${JSON.stringify(words)}));
    const range = document.createRange();
    range.selectNodeContents(p.firstChild);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const box = range.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
  })()`);
}

const overlaps = (a: { top: number; bottom: number }, b: { y: number; height: number }): boolean =>
  b.y < a.bottom && b.y + b.height > a.top;

describeWeb("Commenting beside the passage", () => {
  it("writes in a popup beside the selection, keeps unsent text, and moves it only when asked", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Plan", content: text });
    const path = `/api/docs/${doc.ref}/comments`;
    // The service worker would bypass `page.route`.
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      const actions = page.getByRole("region", { name: "Selection actions" });
      const popup = page.getByRole("dialog", { name: "Comment on the passage" });
      const field = popup.getByLabel("New comment");
      const unsent = page.locator("[data-doc-unsent-comment]");
      const reach = popup.locator("[data-comment-reach]");

      // Empty: one click on the button beside the selection and the field has the focus. The popup leaves the passage readable.
      const first = await selectParagraph(page, "Ship the beta");
      const comment = actions.getByRole("button", { name: "Comment", exact: true });
      await comment.waitFor();
      expect(overlaps(first, (await actions.boundingBox())!)).toBe(false);
      await comment.click();
      await popup.waitFor();
      expect(overlaps(first, (await popup.boundingBox())!)).toBe(false);
      expect(await popup.locator("[data-doc-attached-quote] p").textContent()).toBe("Ship the beta on Monday after the review.");
      expect(await page.evaluate('document.activeElement?.getAttribute("aria-label")')).toBe("New comment");
      expect(await page.locator("#doc-comments").isVisible()).toBe(false);

      // Closed with nothing written, nothing stays.
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "detached" });
      expect(await unsent.count()).toBe(0);

      // Written and closed: the text stays, across a reload too.
      await selectParagraph(page, "Ship the beta");
      await comment.click();
      // The reader wrote this passage, so it is for nobody until someone is named, nor is a draft (T-1726).
      expect(await reach.count()).toBe(0);
      await field.fill("Is Monday firm?");
      await expect.poll(() => reach.allInnerTexts()).toEqual(["Notifies nobody. Mention someone with @."]);
      await field.fill(`Is Monday firm, @${workspace.agent.handle}?`);
      await expect.poll(() => reach.allInnerTexts()).toEqual([`Notifies @${workspace.agent.handle}`]);
      // Indented it is code in the box, but it is sent trimmed, and then it is a mention.
      await field.fill("Is Monday firm?");
      await expect.poll(() => reach.allInnerTexts()).toEqual(["Notifies nobody. Mention someone with @."]);
      await field.fill(`    @${workspace.agent.handle} any thoughts?`);
      await expect.poll(() => reach.allInnerTexts()).toEqual([`Notifies @${workspace.agent.handle}`]);
      await popup.getByRole("button", { name: "Draft", exact: true }).click();
      expect(await reach.count()).toBe(0);
      await popup.getByRole("button", { name: "Draft", exact: true }).click();
      await field.fill("Is Monday firm?");
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "detached" });
      await unsent.getByText("Unsent comment on “Ship the beta on Monday after the review.”").waitFor();
      await page.reload({ waitUntil: "networkidle" });
      await unsent.waitFor();

      // Another passage: the button says it would move the text and from where. Not clicking it changes nothing.
      await selectParagraph(page, "Tell the support team");
      const move = actions.getByRole("button", { name: "Move comment here" });
      await move.waitFor();
      expect(await actions.locator("[data-doc-unsent-from]").textContent()).toBe("Unsent comment on “Ship the beta on Monday after the review.”");
      await page.reload({ waitUntil: "networkidle" });
      await unsent.getByRole("button", { name: "Continue" }).click();
      await popup.waitFor();
      expect(await popup.locator("[data-doc-attached-quote] p").textContent()).toBe("Ship the beta on Monday after the review.");
      expect(await field.inputValue()).toBe("Is Monday firm?");

      // A click outside closes it, keeping the text, and does not begin to write under the last words.
      await page.mouse.click(1250, 780);
      await popup.waitFor({ state: "detached" });
      await unsent.waitFor();
      await page.waitForTimeout(500);
      expect(await page.locator(".cm-content").count()).toBe(0);

      // Moved when asked: the text and the Draft switch go with it.
      await selectParagraph(page, "Tell the support team");
      await move.click();
      await popup.waitFor();
      expect(await popup.locator("[data-doc-attached-quote] p").textContent()).toBe("Tell the support team before the release notes go out.");
      expect(await field.inputValue()).toBe("Is Monday firm?");

      // A failed post keeps the text and says why.
      await page.route(`**${path}`, (route) => route.request().method() === "POST"
        ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "INVALID_REQUEST", message: "The comment was refused." } }) })
        : route.continue());
      await popup.getByRole("button", { name: "Comment", exact: true }).click();
      await popup.getByRole("alert").filter({ hasText: "The comment was refused." }).waitFor();
      expect(await field.inputValue()).toBe("Is Monday firm?");
      await page.unroute(`**${path}`);

      const sent = page.waitForResponse((res) => res.url().endsWith(path) && res.request().method() === "POST" && res.ok());
      await field.press("ControlOrMeta+Enter");
      const { comment: posted } = await (await sent).json() as DocCommentResponse;
      expect(posted.anchor?.quote).toBe("Tell the support team before the release notes go out.");
      expect(posted.body).toBe("Is Monday firm?");
      await popup.waitFor({ state: "detached" });
      expect(await unsent.count()).toBe(0);
      await page.getByRole("button", { name: `Jump to comment ${posted.number}` }).waitFor();

      // A quote the text no longer holds is named in the popup and cannot be posted until it is removed.
      await selectParagraph(page, "Collect feedback");
      await comment.click();
      await field.fill("A week is short.");
      await api("POST", `/api/docs/${doc.ref}/edits`, {
        edits: [{ old_text: "Collect feedback for a week", new_text: "Collect feedback for two weeks" }],
      }, workspace.agent.token);
      await popup.getByText("The quoted text has changed. Select the passage again.").waitFor();
      const submit = popup.getByRole("button", { name: "Comment", exact: true });
      expect(await submit.isDisabled()).toBe(true);
      expect(await reach.count()).toBe(0);
      await popup.getByRole("button", { name: "Remove quoted text" }).click();
      expect(await submit.isEnabled()).toBe(true);
      // The whole Doc now, some of which the agent has written.
      await expect.poll(() => reach.allInnerTexts()).toEqual([`Notifies @${workspace.agent.handle}`]);

      // Discarding asks once more.
      await page.keyboard.press("Escape");
      await unsent.getByText("Unsent comment on the whole Doc").waitFor();
      await unsent.getByRole("button", { name: "Discard" }).click();
      await unsent.getByRole("button", { name: "Discard text?" }).click();
      await unsent.waitFor({ state: "detached" });
    } finally {
      await context.close();
    }
  }, 60_000);

  it("writes in a sheet above the keyboard on a phone", async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Plan", content: text });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc.ref}`, { waitUntil: "networkidle" });
      await selectParagraph(page, "Tell the support team");
      await page.getByRole("region", { name: "Selection actions" }).getByRole("button", { name: "Comment", exact: true }).tap();
      const sheet = page.locator('[data-doc-comment-popup="sheet"]');
      await sheet.waitFor();
      await sheet.getByLabel("New comment").fill("Which team?");

      // What `pwa/viewport.ts` sets while the keyboard is up and the page has scrolled under it.
      await page.evaluate(`(() => {
        const root = document.documentElement;
        root.style.setProperty("--app-offset-top", "180px");
        root.style.setProperty("--app-height", "420px");
        root.dataset.keyboardOpen = "true";
      })()`);
      await expect.poll(async () => {
        const box = (await sheet.boundingBox())!;
        return Math.round(box.y + box.height);
      }).toBe(600);
      for (const part of [sheet.getByLabel("New comment"), sheet.getByRole("button", { name: "Comment", exact: true })]) {
        const box = (await part.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(180);
        expect(box.y + box.height).toBeLessThanOrEqual(600);
      }

      // A short screen, as in landscape with the keyboard up: the quote and the field give way, ✕ and the button stay on it.
      await page.evaluate('document.documentElement.style.setProperty("--app-height", "170px")');
      await expect.poll(async () => {
        const box = (await sheet.boundingBox())!;
        return [Math.round(box.y), Math.round(box.y + box.height)];
      }).toEqual([180, 350]);
      for (const part of [sheet.getByRole("button", { name: "Close" }), sheet.getByLabel("New comment"), sheet.getByRole("button", { name: "Comment", exact: true })]) {
        const box = (await part.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(180);
        expect(box.y + box.height).toBeLessThanOrEqual(350);
      }
      await sheet.getByRole("button", { name: "Comment", exact: true }).tap();
      await sheet.waitFor({ state: "detached" });
    } finally {
      await context.close();
    }
  }, 40_000);
});
