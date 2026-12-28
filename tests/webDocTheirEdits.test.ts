/**
 * What others save comes into the text someone is writing (T-1726), in WebKit: nothing moves under the writer's hands,
 * only their own words can be undone, and what cannot come in waits, with nothing of theirs lost.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import type { DocContentResponse } from "../packages/shared/src/protocol/index.ts";
import { unsaved } from "./web/docUnder.ts";
import { asGuide } from "./web/docWriting.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";

const paragraph = (n: number) => `Paragraph ${n} stands here, to be read.`;
const LONG = `# Notes\n\n${Array.from({ length: 60 }, (_, n) => paragraph(n + 1)).join("\n\n")}\n\n| Item | Who |\n| --- | --- |\n| A | ada |\n| B | ada |\n| C | ada |\n| D | ada |`;
const TWELVE = Array.from({ length: 12 }, (_, n) => `Added line ${n + 1}.`).join("\n\n");

const source = (page: Page) => page.locator(".cm-content");
const shown = (page: Page) => page.locator(".doc-prose > .markdown");
const notice = (page: Page) => page.getByText("changed while you were editing");
const lineOf = (page: Page, n: number) => page.locator(".doc-prose > .markdown > p", { hasText: `Paragraph ${n} ` });
const topOf = async (page: Page, n?: number) => (await (n === undefined ? source(page) : lineOf(page, n)).boundingBox())!.y;

/** With `byHand` nothing is saved until the writer does, so that what comes in always meets unsaved words. */
async function open(api: WebApi, token: string, content: string, byHand = false) {
  const { doc } = await api<DocContentResponse>("POST", "/api/docs", { title: "Notes", content });
  if (byHand) await asGuide(api, doc.ref);
  return {
    ref: doc.ref,
    /** The agent changes the text. */
    write: (...edits: readonly (readonly [string, string])[]) =>
      api("POST", `/api/docs/${doc.ref}/edits`, { edits: edits.map(([old_text, new_text]) => ({ old_text, new_text })) }, token),
    text: async () => (await api<DocContentResponse>("GET", `/api/docs/${doc.ref}`)).content,
  };
}

/** The name beside a changed block, its background, and the ring around a row. */
const look = (block: Locator) =>
  block.evaluate((element) => {
    const { getComputedStyle } = element.ownerDocument.defaultView!;
    return {
      name: getComputedStyle(element, "::after").content,
      tint: getComputedStyle(element).backgroundColor,
      ring: getComputedStyle(element).outlineStyle,
    };
  });

/** Clicks into a paragraph in the middle of the window. */
async function startIn(page: Page, n: number): Promise<void> {
  await lineOf(page, n).evaluate((element) => element.scrollIntoView({ block: "center" }));
  await lineOf(page, n).click({ position: { x: 24, y: 12 } });
  await expect.poll(() => source(page).innerText()).toBe(paragraph(n));
}

describeWeb("Others' changes while a Doc is written or read (T-1726)", () => {
  it("lays them in around the cursor, and undoes and saves only the writer's words", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { ref, write, text } = await open(api, workspace.agent.token, LONG, true);
    const context = await browser.newContext({ viewport: { width: 1500, height: 860 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const sent: number[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT" && request.url().endsWith("/content")) sent.push((request.postDataJSON() as { base_version: number }).base_version);
    });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      await startIn(page, 30);
      await page.keyboard.press("End");
      await page.keyboard.insertText(" Mine");
      // Selected backwards: the end that moves is at the left.
      for (let n = 0; n < 4; n += 1) await page.keyboard.press("Shift+ArrowLeft");
      const top = await topOf(page);
      await write([paragraph(3), `${paragraph(3)}\n\n${TWELVE}`], [paragraph(33), "Paragraph 33 reads otherwise now."]);
      await shown(page).getByText("Paragraph 33 reads otherwise now.").waitFor();
      expect(await shown(page).getByText("Added line", { exact: false }).count()).toBe(12);
      expect(await notice(page).count()).toBe(0);
      expect(Math.abs((await topOf(page)) - top)).toBeLessThan(2);
      expect(await page.evaluate("document.activeElement.className")).toContain("cm-content");
      expect((await unsaved(page))[ref]?.base_version).toBe(2);
      // Who did it stands beside the paragraph.
      const changed = lineOf(page, 33);
      expect(await changed.getAttribute("data-changed-by")).toBe(workspace.agent.handle);
      expect((await look(changed)).name).toBe(`"${workspace.agent.handle}"`);
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.insertText("_yours");
      await expect.poll(() => source(page).innerText()).toBe(`${paragraph(30)}_yours`);
      for (let n = 0; n < 4; n += 1) await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => source(page).innerText()).toBe(paragraph(30));
      expect(await shown(page).getByText("Paragraph 33 reads otherwise now.").count()).toBe(1);
      expect(await unsaved(page)).toEqual({});
      await page.keyboard.press("End");
      await page.keyboard.insertText(" Done.");
      await page.keyboard.press("ControlOrMeta+s");
      await source(page).waitFor({ state: "detached" });
      expect(sent).toEqual([2]);
      expect(await text()).toBe(
        LONG.replace(paragraph(3), `${paragraph(3)}\n\n${TWELVE}`).replace(paragraph(33), "Paragraph 33 reads otherwise now.").replace(paragraph(30), `${paragraph(30)} Done.`),
      );
    } finally {
      await context.close();
    }
  }, 60_000);

  it("waits while an input method composes, then brings the latest in once and keeps it through a reload", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { ref, write, text } = await open(api, workspace.agent.token, LONG, true);
    await api("POST", `/api/docs/${ref}/comments`, { body: "Not sent yet.", draft: true });
    const context = await browser.newContext({ viewport: { width: 1320, height: 860 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    // As an input method does: it writes into the page itself, and no key or input event says so.
    const compose = (type: "compositionstart" | "compositionend", letters = "") =>
      source(page).evaluate((element, [name, added]) => {
        const { CompositionEvent } = element.ownerDocument.defaultView!;
        element.dispatchEvent(new CompositionEvent(name!, { bubbles: true, data: "" }));
        if (added === "") return;
        const texts = element.ownerDocument.createTreeWalker(element, 4 /* text */);
        let line = texts.nextNode()!;
        for (let next = texts.nextNode(); next !== null; next = texts.nextNode()) if (next.textContent !== "") line = next;
        line.textContent += added!;
        element.ownerDocument.getSelection()!.collapse(line, line.textContent!.length);
      }, [type, letters]);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      await startIn(page, 30);
      await page.keyboard.press("End");
      await compose("compositionstart", "写");
      await expect.poll(async () => (await unsaved(page))[ref]?.content).toContain("写");
      await write([paragraph(28), `${paragraph(28)}\n\nAn answer.`]);
      await page.getByText("it is at version 2").waitFor();
      await write(["An answer.", "A better answer."]);
      await page.getByText("it is at version 3").waitFor();
      expect(await shown(page).getByText("answer.").count()).toBe(0);
      expect((await unsaved(page))[ref]?.base_version).toBe(1);
      await compose("compositionend");
      await shown(page).getByText("A better answer.").waitFor();
      expect(await shown(page).getByText("answer.").count()).toBe(1);
      expect(await notice(page).count()).toBe(0);
      await page.keyboard.insertText("完");
      await expect.poll(() => source(page).innerText()).toBe(`${paragraph(30)}写完`);
      await expect.poll(async () => (await unsaved(page))[ref]?.base_version).toBe(3);
      await page.reload();
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await source(page).waitFor();
      expect(await notice(page).count()).toBe(0);
      // Nothing of this sent the comment that is still a draft.
      const { comments } = await api<{ comments: unknown[] }>("GET", `/api/docs/${ref}/comments`, undefined, workspace.agent.token);
      expect(comments).toEqual([]);
      await page.getByRole("button", { name: "Save and publish 1 comment" }).click();
      await source(page).waitFor({ state: "detached" });
      expect(await text()).toBe(LONG.replace(paragraph(28), `${paragraph(28)}\n\nA better answer.`).replace(paragraph(30), `${paragraph(30)}写完`));
    } finally {
      await context.close();
    }
  }, 60_000);

  it("leaves the focus, an empty line and another window's draft alone, and asks where both changed one place", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { ref, write, text } = await open(api, workspace.agent.token, "# Notes\n\nOne.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.", true);
    const { comment } = await api<{ comment: { number: number } }>("POST", `/api/docs/${ref}/comments`, { body: "What of this?", quote: "Five." });
    const context = await browser.newContext({ viewport: { width: 1500, height: 860 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      await page.getByRole("button", { name: `Jump to comment ${comment.number}` }).click();
      await page.getByRole("button", { name: "Reply", exact: true }).click();
      const reply = page.getByLabel(`Reply to comment ${comment.number}`);
      await shown(page).getByText("One.", { exact: true }).click({ position: { x: 10, y: 12 } });
      await source(page).waitFor();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await expect.poll(async () => (await source(page).innerText()).trim()).toBe("");

      // An answer to the paragraph above goes above the empty line, and what is written next comes after it.
      await write(["One.", "One.\n\nAn answer."]);
      await shown(page).getByText("An answer.").waitFor();
      await page.keyboard.insertText("Next of mine.");
      await expect.poll(async () => (await unsaved(page))[ref]?.content).toBe("# Notes\n\nOne.\n\nAn answer.\n\nNext of mine.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.");

      // While a reply is written, the focus stays in it.
      await reply.fill("I would");
      await write(["Three.", "Three, changed."]);
      await shown(page).getByText("Three, changed.").waitFor();
      await page.keyboard.insertText(" keep it.");
      expect(await reply.inputValue()).toBe("I would keep it.");

      // Both change one paragraph: nothing comes in, not even what others changed elsewhere, until the writer chooses.
      await shown(page).getByText("Two.", { exact: true }).click({ position: { x: 10, y: 12 } });
      await expect.poll(() => source(page).innerText()).toBe("Two.");
      await page.keyboard.press("End");
      await page.keyboard.insertText(" Mine.");
      await write(["Two.", "Two, theirs."], ["Four.", "Four, changed."]);
      await notice(page).waitFor();
      await shown(page).getByText("Three, changed.").click({ position: { x: 10, y: 12 } });
      await expect.poll(() => source(page).innerText()).toBe("Three, changed.");
      expect(await notice(page).count()).toBe(1);
      expect(await shown(page).getByText("Four.", { exact: true }).count()).toBe(1);
      await page.keyboard.press("ControlOrMeta+s");
      await page.getByRole("region", { name: "Conflicts" }).waitFor();
      await page.getByRole("radio", { name: "Keep yours" }).check();
      await page.getByRole("button", { name: "Save with these choices" }).click();
      await source(page).waitFor({ state: "detached" });
      const saved = "# Notes\n\nOne.\n\nAn answer.\n\nNext of mine.\n\nTwo. Mine.\n\nThree, changed.\n\nFour, changed.\n\nFive.";
      expect(await text()).toBe(saved);

      // A draft written in another window is not replaced by what comes in here.
      await shown(page).getByText("One.", { exact: true }).click({ position: { x: 10, y: 12 } });
      await source(page).waitFor();
      await page.keyboard.insertText("X");
      const other = await context.newPage();
      await other.goto(`${server.url}/#/d/${ref}`);
      await other.getByRole("button", { name: "Resume draft", exact: true }).click();
      await source(other).waitFor();
      await other.keyboard.insertText("Y");
      await expect.poll(async () => (await unsaved(other))[ref]?.content).toContain("Y");
      const theirs = (await unsaved(other))[ref]!.content;
      await other.close();
      await write(["Four, changed.", "Four, again."]);
      await notice(page).waitFor();
      expect((await unsaved(page))[ref]!.content).toBe(theirs);
      expect(await shown(page).getByText("Four, again.").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("undoes and redoes a deleted question beside its answer, and never writes into another paragraph", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { ref, write } = await open(api, workspace.agent.token, "# Notes\n\nUp.\n\nAsk?\n\nDown.", true);
    const context = await browser.newContext({ viewport: { width: 1320, height: 860 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      await shown(page).getByText("Ask?", { exact: true }).click({ position: { x: 10, y: 12 } });
      await expect.poll(() => source(page).innerText()).toBe("Ask?");
      await page.keyboard.press("End");
      await page.keyboard.press("Shift+Home");
      await page.keyboard.press("Backspace");
      const draft = async () => (await unsaved(page))[ref];
      await expect.poll(async () => (await draft())?.content).toBe("# Notes\n\nUp.\n\n\n\nDown.");
      await write(["Ask?", "Ask?\n\n> **b**: Yes."]);
      const without = { base_version: 2, content: "# Notes\n\nUp.\n\n\n\n> **b**: Yes.\n\nDown." };
      await expect.poll(draft).toMatchObject(without);
      // Undone, it is their text to the letter, so nothing is left to save.
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(draft).toBeUndefined();
      await expect.poll(() => source(page).innerText()).toBe("Ask?");
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(draft).toMatchObject(without);

      // A paragraph removed between undo and redo: the redone letter has no other to go into, and the save asks (T-1726:23).
      const gone = await open(api, workspace.agent.token, "Up\n\nAsk\n\nDown", true);
      await page.goto(`${server.url}/#/d/${gone.ref}`);
      await shown(page).getByText("Ask", { exact: true }).click({ position: { x: 10, y: 12 } });
      await expect.poll(() => source(page).innerText()).toBe("Ask");
      await page.keyboard.press("End");
      await page.keyboard.insertText("?");
      await page.keyboard.press("ControlOrMeta+z");
      await shown(page).getByText("Up", { exact: true }).click({ position: { x: 10, y: 12 } });
      await expect.poll(() => source(page).innerText()).toBe("Up");
      await gone.write(["Ask\n\nDown", "Down"]);
      await notice(page).waitFor();
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(async () => (await unsaved(page))[gone.ref]).toMatchObject({ base_version: 1, content: "Up\n\nAsk?\n\nDown" });
      await page.keyboard.press("ControlOrMeta+s");
      await page.getByRole("region", { name: "Conflicts" }).waitFor();
      expect(await gone.text()).toBe("Up\n\nDown");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps the line being written where it is on a phone, though Safari scrolls as it is placed again", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { ref, write } = await open(api, workspace.agent.token, LONG);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${ref}`);
      await lineOf(page, 30).evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.getByRole("button", { name: "Edit", exact: true }).first().tap();
      await source(page).waitFor();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" Mine.");
      await expect.poll(async () => (await unsaved(page))[ref]?.content).toContain(" Mine.");
      // Safari does this by itself on about one page in three, and then for nearly every change (T-1828): it scrolls by the
      // height of the line, which is taken out and put back. Done here each time, or the test would pass by luck.
      await page.evaluate(`{
        const { before } = Element.prototype;
        window.placed = 0;
        Element.prototype.before = function (...nodes) {
          before.apply(this, nodes);
          if (!nodes.some((node) => node.dataset?.docSource !== undefined)) return;
          window.placed += 1;
          document.querySelector(".doc-reader").scrollTop += 38;
        };
      }`);
      for (const n of [3, 4]) {
        const top = await topOf(page);
        const placed = Number(await page.evaluate("window.placed"));
        await write([paragraph(n), `${paragraph(n)}\n\nAdded above, number ${n}.`]);
        await shown(page).getByText(`Added above, number ${n}.`).waitFor({ state: "attached" });
        await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
        expect(Number(await page.evaluate("window.placed"))).toBeGreaterThan(placed);
        expect(Math.abs((await topOf(page)) - top)).toBeLessThan(2);
      }
    } finally {
      await context.close();
    }
  }, 60_000);

  it("holds the text still while it is read, and marks who changed what until it is pressed", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { ref, write } = await open(api, workspace.agent.token, LONG);
    for (const [size, named] of [[{ viewport: { width: 1500, height: 860 } }, true], [{ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, false]] as const) {
      const context = await browser.newContext({ ...size, serviceWorkers: "block" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const added = named ? "Told to the desk." : "Told to the phone.";
      try {
        await signIn(page);
        await page.goto(`${server.url}/#/d/${ref}`);
        await lineOf(page, 40).evaluate((element) => element.scrollIntoView({ block: "center" }));
        expect(await page.locator("[data-changed-by]").count()).toBe(0);
        const top = await topOf(page, 40);
        await write([paragraph(3), `${paragraph(3)}\n\n${TWELVE}`.replaceAll("Added line", named ? "Desk line" : "Phone line")], [paragraph(41), `${paragraph(41)}\n\n${added}`],
          named ? ["| B | ada |", "| B | bob |"] : ["| B | bob |", "| B | cy |"]);
        const mark = shown(page).locator("[data-changed-by]", { hasText: added });
        await mark.waitFor();
        expect(Math.abs((await topOf(page, 40)) - top)).toBeLessThan(2);
        const style = await look(mark);
        expect(style.name).toBe(named ? `"${workspace.agent.handle}"` : "none");
        expect(style.tint).not.toBe("rgba(0, 0, 0, 0)");
        // Alternate rows, and the head one, have a fill of their own: only the changed row has a ring.
        const rows = shown(page).locator("tr");
        expect(await rows.nth(2).getAttribute("data-changed-by")).toBe(workspace.agent.handle);
        const rings = await Promise.all([0, 1, 2, 3, 4].map(async (n) => (await look(rows.nth(n))).ring));
        expect(rings).toEqual(["none", "none", "solid", "none", "none"]);
        if (named) {
          // With no room for the name beside the text, only the fill is left.
          await page.setViewportSize({ width: 900, height: 860 });
          await expect.poll(async () => (await look(mark)).name).toBe("none");
          expect((await look(mark)).tint).toBe(style.tint);
        }
        await (named ? mark.click() : mark.tap());
        await expect.poll(() => page.locator("[data-changed-by]").count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  }, 60_000);
});
