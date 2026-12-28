/** Writing in a Doc as it is read (T-2148), in WebKit: marks are drawn, not shown, and the text saved is plain Markdown. */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { DocContentResponse, DocResponse } from "../packages/shared/src/protocol/index.ts";
import { leaveSaved, startWriting } from "./web/docWriting.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

const BODY = [
  "# Harbor",
  "Opening words, then **heavy** ones and a [chart](https://example.com/chart).",
  "## Pilots",
  "- Ada comes first\n- Ben comes later\n   - Cora waits",
  "- [ ] Buy rope\n- [x] Paint hull\n  - [ ] Sand it",
  "1. Cast off\n2. Turn north",
  "> Quoted advice",
  "| Ship | Berth |\n| --- | --- |\n| Swan | Three |\n| Heron | Four |\n|| Five |",
  "### Closing",
  "#### Leaving",
  "Last words.",
].join("\n\n");

const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36";
/** What Chrome on Android gives an input method in place of the page: the letters go into it, and so do the events of composing. */
const EDIT_CONTEXT = `window.EditContext = class extends EventTarget {
  constructor(init) { super(); Object.assign(this, init); }
  updateText(from, to, text) { this.text = this.text.slice(0, from) + text + this.text.slice(to); }
  updateSelection(from, to) { [this.selectionStart, this.selectionEnd] = [from, to]; }
  updateSelectionBounds() {}
  updateCharacterBounds() {}
  write(letters) {
    const [updateRangeStart, updateRangeEnd] = [this.base ??= this.selectionStart, this.selectionEnd];
    this.updateText(updateRangeStart, updateRangeEnd, letters);
    this.updateSelection(updateRangeStart + letters.length, updateRangeStart + letters.length);
    const { selectionStart, selectionEnd } = this;
    this.dispatchEvent(Object.assign(new Event("textupdate"), { updateRangeStart, updateRangeEnd, text: letters, selectionStart, selectionEnd }));
  }
}`;

/** Where these words are drawn, on the page or in the editor over it. */
const drawn = (page: Page, words: string) => page.evaluate(`(() => {
  for (const root of [document.querySelector(".cm-content"), document.querySelector(".doc-prose")]) {
    if (root === null) continue;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = node.data.indexOf(${JSON.stringify(words)});
      if (at < 0 || getComputedStyle(node.parentElement).visibility === "hidden") continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + ${words.length});
      const { left, top, width } = range.getBoundingClientRect();
      if (width === 0) continue;
      const { fontSize, fontWeight } = getComputedStyle(node.parentElement);
      return { left, top, width, look: fontSize + " " + fontWeight, written: root.matches(".cm-content") };
    }
  }
  return null;
})()`) as Promise<{ left: number; top: number; width: number; look: string; written: boolean } | null>;

async function into(page: Page, words: string, end = false): Promise<void> {
  const at = (await drawn(page, words))!;
  await page.mouse.click(end ? at.left + at.width - 1 : at.left + 6, at.top + 8);
  await expect.poll(async () => (await drawn(page, words))?.written).toBe(true);
  if (end) await page.keyboard.press("End");
}

/** Selects with the mouse, from before `first` to after `last`. */
async function drag(page: Page, first: string, last = first): Promise<void> {
  const [from, to] = [(await drawn(page, first))!, (await drawn(page, last))!];
  await page.mouse.move(from.left + 1, from.top + 8);
  await page.mouse.down();
  await page.mouse.move(to.left + to.width / 2, to.top + 8);
  await page.mouse.move(to.left + to.width, to.top + 8);
  await page.mouse.up();
}

const crewed = (ship: string, empty: string) => `Above.\n\n| ${ship} | Berth | Crew |\n| --- | --- | --- |\n| Swan | ${empty} | Ada |\n\nBelow.`;

async function withDoc(web: WebStack, content: string, act: (page: Page, saved: () => Promise<string>) => Promise<void>, asAndroid = false): Promise<void> {
  const { doc: { ref } } = await web.api<DocResponse>("POST", "/api/docs", { title: "Harbor", content });
  const context = await web.browser.newContext({ viewport: { width: 1280, height: 1100 }, serviceWorkers: "block", ...(asAndroid ? { userAgent: ANDROID } : {}) });
  try {
    const page = await context.newPage();
    if (asAndroid) await page.addInitScript(EDIT_CONTEXT);
    page.setDefaultTimeout(10_000);
    await web.signIn(page);
    await page.goto(`${web.server.url}/#/d/${ref}`);
    await page.locator(".doc-prose .markdown > *").first().waitFor();
    await act(page, async () => {
      await leaveSaved(page);
      return (await web.api<DocContentResponse>("GET", `/api/docs/${ref}`)).content;
    });
  } finally {
    await context.close();
  }
}

describeWeb("Writing in a Doc as it is read (T-2148)", () => {
  it("moves nothing on the page when the writer goes into a block, whatever kind it is", async ({ web }) => {
    await withDoc(web, BODY, async (page, saved) => {
      // One list in Markdown: the plain items keep their bullets beside the to-dos (T-2201).
      expect(await page.evaluate(`[...document.querySelectorAll(".doc-prose .markdown > ul > li")].map((item) => getComputedStyle(item).listStyleType)`)).toEqual(["disc", "disc", "none", "none"]);
      for (const words of ["Harbor", "Opening words", "Pilots", "Ben comes", "Cora waits", "Buy rope", "Sand it", "Turn north", "Quoted advice", "Heron", "Five", "Closing", "Leaving", "Last words"]) {
        const [before, below] = [(await drawn(page, words))!, (await drawn(page, "Last words"))!];
        await into(page, words);
        const [after, stillBelow] = [(await drawn(page, words))!, (await drawn(page, "Last words"))!];
        const moved = Math.max(Math.abs(after.left - before.left), Math.abs(after.top - before.top), Math.abs(stillBelow.top - below.top));
        expect({ words, moved: moved > 0.6 ? moved : 0, look: after.look }).toEqual({ words, moved: 0, look: before.look });
      }
      const shown = await page.locator(".cm-content").innerText();
      expect(shown).toBe("Last words.");
      // From the menu, the first words typed go after the mark of a heading too.
      await page.keyboard.press("Escape");
      await startWriting(page);
      await page.locator(".cm-content:focus").waitFor();
      await page.keyboard.type("New ");
      expect(await saved()).toBe(BODY.replace("# Harbor", "# New Harbor"));
    });
  }, 60_000);

  it("writes headings, lists and tables by the keys a writer knows, and saves plain Markdown", async ({ web }) => {
    await withDoc(web, "First.\n\nLast.", async (page, saved) => {
      const keys = async (...steps: string[]) => {
        for (const step of steps) await (/^(Enter|Tab|Backspace|Delete|Shift\+Tab)$/.test(step) ? page.keyboard.press(step) : page.keyboard.type(step));
      };
      await into(page, "First.", true);
      await keys("Enter", "## Crew", "Enter", "- Ada", "Enter", "Ben", "Enter", "Tab", "Cora", "Enter", "Enter", "Enter");
      await expect.poll(async () => (await drawn(page, "Crew"))?.look).toMatch(/^20px/);
      await keys("[] Buy **strong** rope", "Enter", "Sail", "Enter", "Enter", "/ta");
      const table = page.locator(".doc-completion li").first();
      await expect.poll(() => table.textContent()).toBe("Table");
      await keys("Enter");
      await page.locator(".doc-editor[data-row=head]").waitFor();
      await keys("Ship", "Tab", "Berth", "Delete", "Shift+Tab", "|hip", "Tab", "Tab", "Swan Lake", "Tab", "Three", "Tab", "Heron", "Enter", "Enter", "After.");
      expect(await saved()).toBe([
        "First.", "## Crew", "- Ada\n- Ben\n  - Cora", "- [ ] Buy **strong** rope\n- [ ] Sail",
        "| \\|hip | Berth |\n| --- | --- |\n| Swan Lake | Three |\n| Heron |  |", "After.", "Last.",
      ].join("\n\n"));
    });
  }, 60_000);

  it("keeps the marks and all of the Doc below when a letter is typed over a selection that goes into the next paragraph", async ({ web }) => {
    const [link, bold] = ["[ab](https://a.b) end.", "Some **bold** words."];
    await withDoc(web, `One.\n\n${link}\n\nTwo.\n\n${bold}\n\nBelow.`, async (page, saved) => {
      // A slow page: CodeMirror mends what the browser makes of the lines only when it reads it within 50 ms (T-2202).
      await page.evaluate(`document.addEventListener("beforeinput", () => { for (const end = performance.now() + 80; performance.now() < end;); })`);
      for (const [words, write] of [["Some", (key: string) => page.keyboard.type(key)], ["end.", (key: string) => page.keyboard.insertText(key)]] as const) {
        await into(page, words);
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+ArrowLeft");
        expect(await page.evaluate("getSelection().toString()")).toBe("\n\n");
        await write("X");
      }
      expect((await saved()).trimEnd()).toBe(`One.X${link}\n\nTwo.X${bold}\n\nBelow.`);
    });
  }, 60_000);

  it("keeps the address and the bold of words written over or deleted in part along with what is beside them", async ({ web }) => {
    const [link, bold] = ["See [chart](https://a.b) here, end.", "Then **heavy** ones, end."];
    await withDoc(web, `Above.\n\n${link}\n\n${bold}\n\nBelow.`, async (page, saved) => {
      const select = async (first: string, last: string, seen: string) => {
        await drag(page, first, last);
        await expect.poll(() => page.evaluate("getSelection().toString()")).toBe(seen);
      };
      await into(page, "See");
      await select("art", " here", "art here");
      await page.keyboard.type("ange");
      await into(page, "Then");
      await select("Then", "hea", "Then hea");
      await page.keyboard.press("Backspace");
      // With the cursor elsewhere, so that no mark is in sight to go from under the mouse.
      await into(page, "end");
      await select("y", " ones", "y ones");
      // As an input method begins: what it writes over goes before its first letter.
      await page.evaluate(`document.querySelector(".cm-content").dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))`);
      await expect.poll(() => page.locator(".cm-content .live-strong").innerText()).toBe("v");
      await page.evaluate(`document.querySelector(".cm-content").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))`);
      // By its keys: in Safari CodeMirror passes over the first one after a composition, which would be that of saving.
      await page.keyboard.type("id");
      expect((await saved()).trimEnd()).toBe("Above.\n\nSee [change](https://a.b), end.\n\n**vid**, end.\n\nBelow.");
    });
  }, 60_000);

  it("keeps what is written over words of two cells in the first one, also when that loses none of its own", async ({ web }) => {
    await withDoc(web, "Above.\n\n| Ship | Berth |\n| --- | --- |\n| Swan | Three |\n\nBelow.", async (page, saved) => {
      const select = async (word: string, seen: string) => {
        await into(page, word, true);
        for (let press = 0; press < 2; press++) await page.keyboard.press("Shift+ArrowRight");
        await expect.poll(async () => String(await page.evaluate("getSelection().toString()")).trim()).toBe(seen);
      };
      await select("Ship", "B");
      await page.keyboard.type("sX");
      await select("Swan", "T");
      // An input method finds the words gone, and the cursor in the first cell.
      await page.evaluate(`document.querySelector(".cm-content").dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))`);
      await expect.poll(() => page.locator(".cm-content .live-cell").allInnerTexts()).toEqual(["Swan", "hree"]);
      await page.evaluate(`document.querySelector(".cm-content").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))`);
      await page.keyboard.type("s");
      expect((await saved()).trimEnd()).toBe("Above.\n\n| ShipsX | erth |\n| --- | --- |\n| Swans | hree |\n\nBelow.");
    });
  }, 60_000);

  it("keeps what an input method writes in its cell, also in an empty one and when the next word begins at once", async ({ web }) => {
    await withDoc(web, crewed("**Ship**", ""), async (page, saved) => {
      const cells = () => page.locator(".cm-content .live-cell").allTextContents();
      const compose = (type: string) => page.evaluate(`document.querySelector(".cm-content").dispatchEvent(new CompositionEvent("${type}", { bubbles: true }))`);
      // A cell is one box, whatever is bold in it.
      await into(page, "Ship", true);
      await page.keyboard.type("s");
      await expect.poll(cells).toEqual(["Ships", "Berth", "Crew"]);
      // An input method writes where the page's cursor is: at the end of a cell that is still in it.
      await into(page, "Swan");
      for (const key of ["Home", "End"]) await page.keyboard.press(key);
      expect(await page.evaluate(`getSelection().focusNode.parentElement?.closest(".live-cell")?.textContent`)).toBe("Swan");
      await page.keyboard.press("Tab");
      await compose("compositionstart");
      for (const letters of ["h", "ha"]) {
        // As Safari does: it writes into the page, says that all the letters are selected, and then where the cursor is.
        await page.evaluate(`{ const { focusNode: text } = getSelection(); text.data = "${letters} "; getSelection().collapse(text, ${letters.length}); }`);
        for (const from of [0, letters.length]) {
          await page.waitForTimeout(60);
          await page.evaluate(`{ const { focusNode: text } = getSelection(); getSelection().setBaseAndExtent(text, ${from}, text, ${letters.length}); }`);
        }
        await page.waitForTimeout(60);
      }
      // The next word begins before this one is drawn: nothing is drawn while it is composed.
      for (const type of ["compositionend", "compositionstart"]) await compose(type);
      await page.waitForTimeout(200);
      expect(await cells()).toEqual(["Swan", "ha ", "Ada"]);
      // What is selected before this one is drawn can be formatted once it is.
      await page.evaluate(`{
        const { focusNode: text } = getSelection();
        document.querySelector(".cm-content").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        getSelection().setBaseAndExtent(text, 1, text, 2);
      }`);
      await expect.poll(cells).toEqual(["Swan", "ha", "Ada"]);
      await page.getByRole("group", { name: "Format" }).waitFor();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type("!");
      // A cell that is written over whole keeps a space, or it would go when Safari takes out the letters for the chosen word. One undo gives all of it back.
      await page.keyboard.press("Tab");
      await expect.poll(() => page.evaluate("getSelection().toString()")).toBe("Ada");
      await compose("compositionstart");
      expect(await page.evaluate(`getSelection().focusNode.parentElement?.closest(".live-cell")?.textContent`)).toBe(" ");
      await page.evaluate(`{ const { focusNode: text } = getSelection(); text.data = "Bo "; getSelection().collapse(text, 2); }`);
      await compose("compositionend");
      await expect.poll(cells).toEqual(["Swan", "ha!", "Bo"]);
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(cells).toEqual(["Swan", "ha!", "Ada"]);
      expect((await saved()).trimEnd()).toBe(crewed("**Ship**s", "ha!"));
    });
  }, 60_000);

  it("keeps what an input method writes in its cell on Android, where the page is told of no composing", async ({ web }) => {
    await withDoc(web, "Above.\n\n| Ship | Berth | Crew |\n| --- | --- | --- |\n| Swan || Ada |\n\nBelow.", async (page, saved) => {
      const cells = () => page.locator(".cm-content .live-cell").allTextContents();
      await into(page, "Swan");
      await page.keyboard.press("Tab");
      await page.evaluate(`{
        const context = document.querySelector(".cm-content").editContext;
        context.dispatchEvent(new Event("compositionstart"));
        context.write("h");
        context.write("ha");
      }`);
      expect(await cells()).toEqual(["Swan", "ha", "Ada"]);
      await page.evaluate(`{
        const context = document.querySelector(".cm-content").editContext;
        context.write("Bo");
        context.dispatchEvent(new Event("compositionend"));
      }`);
      expect(await cells()).toEqual(["Swan", "Bo", "Ada"]);
      await page.keyboard.press("Shift+ArrowLeft");
      await page.getByRole("group", { name: "Format" }).waitFor();
      expect((await saved()).trimEnd()).toBe("Above.\n\n| Ship | Berth | Crew |\n| --- | --- | --- |\n| Swan |Bo| Ada |\n\nBelow.");
    }, true);
  }, 60_000);

  it("gives back the same link when a part of it is copied or cut along with what is beside it and pasted there", async ({ web }) => {
    const link = "See [chart](https://a.b) here, end.";
    await withDoc(web, `Above.\n\n${link}\n\nThen [chart](https://a.b) here, end.\n\nBelow.`, async (page, saved) => {
      const clipboard = (...events: string[]) => page.evaluate(`{
        const data = window.clipboard ??= new DataTransfer();
        for (const name of ${JSON.stringify(events)}) {
          const event = new Event(name, { bubbles: true, cancelable: true });
          Object.defineProperty(event, "clipboardData", { value: data });
          document.querySelector(".cm-content").dispatchEvent(event);
        }
      }`);
      await into(page, "See");
      for (const taken of ["copy", "cut"]) {
        await drag(page, "art", " here");
        await expect.poll(() => page.evaluate("getSelection().toString()")).toBe("art here");
        await clipboard(taken, "paste");
        await into(page, "end");
      }
      // Into another link, it keeps its own address and ends the other's.
      await into(page, "Then");
      await drag(page, "art", " here");
      await page.evaluate(`window.clipboard.setData("text/plain", "[map](https://c.d) there")`);
      await clipboard("paste");
      expect((await saved()).trimEnd()).toBe(`Above.\n\n${link}\n\nThen [ch](https://a.b)[map](https://c.d) there, end.\n\nBelow.`);
    });
  }, 60_000);

  it("leaves all of the text when selected words are dragged back to where they were, or elsewhere", async ({ web }) => {
    const [first, second] = ["This stays here. Start [chart](https://a.b) then, end.", "This stays too. Begin [map](https://a.b)[boat](https://c.d) last, end."];
    await withDoc(web, `Above.\n\n${first}\n\n${second}\n\nBelow.`, async (page, saved) => {
      const dropped = async (words: string, before: string) => {
        const [from, to] = [(await drawn(page, words))!, (await drawn(page, before))!];
        await page.evaluate("window.drops = 0; document.addEventListener('drop', () => { window.drops += 1; }, { once: true, capture: true })");
        await page.mouse.move(from.left + from.width / 2, from.top + 8);
        await page.mouse.down();
        // A Mac takes a press on selected words for a drag only when it is held a moment.
        await page.waitForTimeout(300);
        await page.mouse.move(from.left + from.width / 2 + 6, from.top + 9, { steps: 3 });
        await page.mouse.move(to.left + 1, to.top + 8, { steps: 6 });
        await page.mouse.up();
        await expect.poll(() => page.evaluate("window.drops")).toBe(1);
      };
      await into(page, "This stays here");
      await drag(page, "chart");
      await dropped("chart", " then");
      await into(page, "This stays too");
      await drag(page, "Begin", "map");
      await dropped("map", "boat");
      await into(page, "This stays too");
      await drag(page, "ap", "boat");
      await dropped("boat", "end.");
      // Half of the one link went along, and all of the other.
      expect((await saved()).trimEnd()).toBe(`Above.\n\n${first}\n\nThis stays too. Begin [m](https://a.b) last, [ap](https://a.b)[boat](https://c.d)end.\n\nBelow.`);
    });
  }, 60_000);

  it("offers what selected words can become, while they are read and while they are written", async ({ web }) => {
    await withDoc(web, "Some plain words here.\n\nOther **bold** words.\n\n```\nsome code\n```", async (page, saved) => {
      const format = page.getByRole("group", { name: "Format" });
      await drag(page, "some code");
      await page.getByRole("button", { name: "Comment", exact: true }).waitFor();
      expect(await format.count()).toBe(0);
      await drag(page, "plain");
      await format.getByRole("button", { name: "Bold" }).click();
      const bold = page.locator(".cm-content .live-strong");
      await expect.poll(() => bold.allInnerTexts()).toEqual(["plain"]);
      // The words stay selected, and the bar over them, for the next change.
      await format.getByRole("button", { name: "Bold" }).click();
      await expect.poll(() => bold.count()).toBe(0);
      await page.keyboard.press("ControlOrMeta+i");
      await expect.poll(() => page.locator(".cm-content .live-em").count()).toBe(1);
      // They hold no press elsewhere back: the first one moves the cursor (T-2201).
      const other = (await drawn(page, "Other"))!;
      await page.mouse.click(other.left + 1, other.top + 8);
      await expect.poll(async () => (await drawn(page, "Other"))?.written).toBe(true);
      // With Shift each press takes in a letter that is seen, and Link is for those.
      await page.keyboard.press("Home");
      for (const seen of ["O", "Ot", "Oth", "Othe", "Other", "Other ", "Other b", "Other bo"]) {
        await page.keyboard.press("Shift+ArrowRight");
        await expect.poll(() => page.evaluate("getSelection().toString()")).toBe(seen);
      }
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.press("Shift+ArrowLeft");
      await format.getByRole("button", { name: "Link" }).click();
      await page.keyboard.insertText("#/docs");
      // Dragged over all that is bold and on, the words go with both of their marks.
      await drag(page, "bold", "words.");
      await page.keyboard.insertText("calm words.");
      // The first Escape only lets go of the words.
      await page.keyboard.press("Shift+ArrowLeft");
      await expect.poll(() => format.count()).toBe(1);
      await page.keyboard.press("Escape");
      await expect.poll(() => format.count()).toBe(0);
      expect(await page.locator(".cm-content").count()).toBe(1);
      expect(await saved()).toBe("Some *plain* words here.\n\n[Other ](#/docs)calm words.\n\n```\nsome code\n```");
      expect(await format.count()).toBe(0);
    });
  }, 60_000);
});
