/**
 * A Doc that saves itself while it is written (T-2148), in WebKit: nobody presses `Save`, and what others write
 * meanwhile comes in.
 */

import { expect } from "vitest";

import type { DocContentResponse } from "../packages/shared/src/protocol/index.ts";
import { bar, NOTES, pass, PHONE, says, shown, source, state, writing } from "./web/docSaving.ts";
import { unsaved } from "./web/docUnder.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A Doc that saves itself (T-2148)", () => {
  it("saves once the writer rests, and at once when they leave the text, with no button to press", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, text, stored, into }) => {
      expect(await page.getByRole("button", { name: /^(Edit|Save|Cancel)$/ }).count()).toBe(0);
      expect(await state(page).count()).toBe(0);
      await into("Two.");
      await page.keyboard.type(" More");
      await says(page, "Saving…");
      expect(await bar(page).innerText()).toBe("");
      await page.keyboard.type(" of it.");
      await says(page, "Saved");
      expect(sent).toMatchObject([{ base_version: 1, content: NOTES.replace("Two.", "Two. More of it."), publish_drafts: false }]);
      expect(await text()).toBe(NOTES.replace("Two.", "Two. More of it."));
      expect(await unsaved(page)).toEqual({});

      // The next is a while after the first, unless the writer leaves.
      await page.keyboard.type(" And this.");
      await pass(page, 3_000);
      expect(sent.length).toBe(1);
      await says(page, "Saving…");
      await page.keyboard.press("Escape");
      await source(page).waitFor({ state: "detached" });
      await shown(page).getByText("Two. More of it. And this.").waitFor();
      await says(page, "Saved");
      expect(sent.map(({ base_version }) => base_version)).toEqual([1, 2]);

      // Read, a to-do is ticked where it stands, and that is saved too.
      await shown(page).getByRole("listitem").filter({ hasText: "Buy rope" }).click({ position: { x: 8, y: 12 } });
      await expect.poll(() => shown(page).locator("li input:checked").count()).toBe(2);
      expect(await source(page).count()).toBe(0);
      await stored(NOTES.replace("Two.", "Two. More of it. And this.").replace("[ ]", "[x]"));
      await shown(page).getByRole("checkbox").last().press("Space");
      await expect.poll(() => shown(page).locator("li input:checked").count()).toBe(1);
      await shown(page).getByRole("checkbox").last().press("Space");
      // A press under the last words goes on after them, also while words are selected in another block.
      const last = (await shown(page).getByText("Last.", { exact: true }).boundingBox())!;
      await into("One.");
      await page.keyboard.press("Shift+ArrowLeft");
      await page.mouse.click(last.x + 200, last.y + 160);
      await expect.poll(async () => (await source(page).innerText()).trim()).toBe("");
      await page.keyboard.type("Below.");
      await page.goto(`${web.server.url}/#/docs`);
      const all = NOTES.replace("Two.", "Two. More of it. And this.").replace("[ ]", "[x]") + "\n\nBelow.";
      await stored(all);
      await page.goto(`${web.server.url}/#/d/${ref}`);
      await shown(page).getByText("Below.").waitFor();
      expect(await unsaved(page)).toEqual({});
    });
  }, 90_000);

  it("closes what is open over the page with a press, which ticks no to-do and begins no writing", async ({ web }) => {
    await writing(web, async ({ page, ref, sent }) => {
      const last = (await shown(page).getByText("Last.", { exact: true }).boundingBox())!;
      const rope = (await shown(page).getByRole("listitem").filter({ hasText: "Buy rope" }).boundingBox())!;
      const menu = page.getByRole("menu");
      const popup = page.getByRole("dialog", { name: "Comment on the passage" });
      for (const [x, y] of [[last.x + 600, last.y + 160], [rope.x + 8, rope.y + 12]] as const) {
        for (const over of [menu, popup]) {
          if (over === menu) await page.getByRole("button", { name: `More actions for ${ref}` }).click();
          else {
            await shown(page).getByText("Last.", { exact: true }).selectText();
            await page.getByRole("region", { name: "Selection actions" }).getByRole("button", { name: "Comment", exact: true }).click();
          }
          await over.waitFor();
          await page.mouse.click(x, y);
          await over.waitFor({ state: "detached" });
          await pass(page, 500);
          expect(await source(page).count()).toBe(0);
          expect(await shown(page).locator("li input:checked").count()).toBe(1);
        }
      }
      await pass(page, 3_000);
      expect(sent).toEqual([]);
      // With nothing open, the same press begins to write.
      await page.evaluate("getSelection().removeAllRanges()");
      await page.mouse.click(last.x + 600, last.y + 160);
      await source(page).waitFor();
    });
  }, 60_000);

  it("waits while a word is put together and while there is no network, and says that nothing is saved", async ({ web }) => {
    await writing(web, async ({ page, sent, text, into }) => {
      const compose = (type: string) => source(page).evaluate((element, name) => element.dispatchEvent(new (element.ownerDocument.defaultView!.CompositionEvent)(name, { bubbles: true, data: "" })), type);
      await into("Two.");
      await page.keyboard.insertText(" 写");
      await compose("compositionstart");
      await pass(page, 4_000);
      expect(sent.length).toBe(0);
      await compose("compositionend");
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two. 写"));

      await page.context().setOffline(true);
      await page.keyboard.insertText("完");
      await says(page, "Not saved. Offline");
      const before = sent.length;
      await pass(page, 12_000);
      expect(sent.length).toBe(before);
      await page.context().setOffline(false);
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two. 写完"));
    });
  }, 90_000);

  it("is begun where it is empty", async ({ web }) => {
    await writing(web, async ({ page, text }) => {
      await page.getByRole("button", { name: /^Write, or type/ }).click();
      await source(page).waitFor();
      await page.keyboard.type("First words.");
      await says(page, "Saved");
      expect(await text()).toBe("First words.");
    }, { content: "" });
  }, 60_000);

  it("asks where both changed one paragraph, and goes on by itself after the answer", async ({ web }) => {
    await writing(web, async ({ page, text, stored, write, into }) => {
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await write(["Two.", "Two, theirs."], ["Last.", "Last, theirs."]);
      await page.getByRole("region", { name: "Conflicts" }).waitFor();
      await says(page, "Not saved");
      expect(await text()).toContain("Two, theirs.");
      await page.getByRole("radio", { name: "Keep yours" }).check();
      await page.getByRole("button", { name: "Save with these choices" }).click();
      const all = NOTES.replace("Two.", "Two. Mine.").replace("Last.", "Last, theirs.");
      await stored(all);
      await says(page, "Saved");
      expect(await source(page).innerText()).toBe("Two. Mine.");
      await source(page).focus();
      await page.keyboard.type(" Still.");
      await stored(all.replace("Mine.", "Mine. Still."));
    });
  }, 60_000);

  it("keeps and saves what two windows write in two Docs at the same moment", async ({ web }) => {
    await writing(web, async ({ page, ref, text, into }) => {
      const { doc: { ref: second } } = await web.api<DocContentResponse>("POST", "/api/docs", { title: "Log", content: "Rain." });
      const other = await page.context().newPage();
      await other.goto(`${web.server.url}/#/d/${second}`);
      await shown(other).getByText("Rain.", { exact: true }).click({ position: { x: 10, y: 12 } });
      await source(other).waitFor();
      await other.keyboard.press("End");
      await into("Two.");
      let written = "";
      for (const word of [" And", " so", " on."]) {
        written += word;
        await Promise.all([page, other].map((each) => each.keyboard.type(word)));
        const [mine, theirs] = [NOTES.replace("Two.", `Two.${written}`), `Rain.${written}`];
        await expect.poll(async () => {
          const kept = await unsaved(page);
          return [kept[ref]?.content, kept[second]?.content];
        }).toEqual([mine, theirs]);
      }
      for (const each of [page, other]) {
        await says(each, "Saved");
        expect(await bar(each).innerText()).toBe("");
      }
      expect(await text()).toBe(NOTES.replace("Two.", "Two. And so on."));
      expect((await web.api<DocContentResponse>("GET", `/api/docs/${second}`)).content).toBe("Rain. And so on.");
      await expect.poll(() => unsaved(page)).toEqual({});
    });
  }, 60_000);

  it("undoes and redoes the writer's words after they are saved, and nobody else's", async ({ web }) => {
    await writing(web, async ({ page, stored, write, into }) => {
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await says(page, "Saved");
      await write(["Three.", "Three, theirs."], ["One.", "One, theirs.\n\nMore of theirs."]);
      await shown(page).getByText("Three, theirs.").waitFor();
      const theirs = NOTES.replace("Three.", "Three, theirs.").replace("One.", "One, theirs.\n\nMore of theirs.");
      expect(await source(page).innerText()).toBe("Two. Mine.");
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => source(page).innerText()).toBe("Two.");
      await stored(theirs);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await stored(theirs.replace("Two.", "Two. Mine."));
    });
  }, 60_000);

  it("gives a phone a row of buttons for what its keyboard has no keys for", async ({ web }) => {
    await writing(web, async ({ page, text }) => {
      await page.getByRole("button", { name: "Edit", exact: true }).tap();
      await source(page).waitFor();
      const row = page.getByRole("toolbar", { name: "Formatting" });
      const box = (await row.boundingBox())!;
      expect([box.x >= 0, box.x + box.width <= 390, box.y + box.height <= 844]).toEqual([true, true, true]);
      await shown(page).getByText("Two.", { exact: true }).tap();
      await expect.poll(() => source(page).innerText()).toBe("Two.");
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await row.getByRole("button", { name: "To-do" }).tap();
      await page.keyboard.insertText("Sail");
      expect(await page.evaluate("document.activeElement.className")).toContain("cm-content");
      await row.getByRole("button", { name: "Done" }).tap();
      await source(page).waitFor({ state: "detached" });
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two.\n\n- [ ] Sail"));
    }, { look: PHONE });
  }, 60_000);
});
