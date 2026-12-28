/**
 * A Doc that saves itself (T-2148) while answers come late or never: no word is lost, none is there twice, and a save
 * without an answer is not sent again by itself.
 */

import { expect } from "vitest";

import { bar, NOTES, pass, says, shown, source, writing } from "./web/docSaving.ts";
import { unsaved } from "./web/docUnder.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A save that is not answered, or late (T-2148)", () => {
  it("only reads the Doc after a save without an answer, and says nothing when the words are there", async ({ web }) => {
    await writing(web, async ({ page, sent, text, asked, write, next, into }) => {
      await next(async (route) => {
        await route.fetch();
        await route.abort();
      });
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await asked(1);
      await write(["Last.", "Last, theirs."]);
      await says(page, "Saved");
      await shown(page).getByText("Last, theirs.").waitFor();
      expect(sent.length).toBe(1);
      expect(await text()).toBe(NOTES.replace("Two.", "Two. Mine.").replace("Last.", "Last, theirs."));
    });
  }, 60_000);

  it("leaves it to the writer when the words did not arrive, before and after a reload", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, text, asked, next, into }) => {
      await next((route) => route.abort());
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await pass(page, 2_500);
      await asked(1);
      for (let minute = 0; minute < 4; minute += 1) {
        await pass(page, 60_000);
      }
      await says(page, "Not saved");
      await bar(page).getByText("Pier did not answer the last save").waitFor();
      expect(sent.length).toBe(1);
      expect(await text()).toBe(NOTES);

      await page.reload();
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await source(page).waitFor();
      await bar(page).getByRole("button", { name: "Save now" }).click();
      await says(page, "Saved");
      expect(sent.length).toBe(2);
      expect(await text()).toBe(NOTES.replace("Two.", "Two. Mine."));
      expect((await unsaved(page))[ref]).toBeUndefined();
    });
  }, 60_000);

  it("has the writer choose, place by place, where the Doc went on after a save without an answer", async ({ web }) => {
    await writing(web, async ({ page, sent, text, asked, write, next, into }) => {
      await next((route) => route.abort());
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await asked(1);
      await write(["Two.", "Two, theirs."], ["Last.", "Last, theirs."]);
      const conflicts = page.getByRole("region", { name: "Conflicts" });
      await conflicts.getByText("What you wrote differs from it in one place.").waitFor();
      await page.reload();
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await conflicts.getByText("What you wrote differs from it in one place.").waitFor();
      const save = page.getByRole("button", { name: "Save with these choices" });
      expect(await save.isEnabled()).toBe(false);
      await conflicts.getByRole("radio", { name: "Keep yours" }).check();
      await save.click();
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two. Mine.").replace("Last.", "Last, theirs."));
      expect(sent.map(({ base_version }) => base_version)).toEqual([1, 2]);
    });
  }, 60_000);

  it("keeps what is written while a save answers late, and what others changed meanwhile", async ({ web }) => {
    await writing(web, async ({ page, sent, stored, asked, write, next, into }) => {
      await write(["Last.", "Last, theirs."]);
      await shown(page).getByText("Last, theirs.").waitFor();
      const typed = Promise.withResolvers<void>();
      await next(async (route) => {
        await write(["One.", "One, theirs."]);
        const response = await route.fetch();
        await typed.promise;
        await route.fulfill({ response });
      });
      await into("Two.");
      await page.keyboard.type(" A.");
      await asked(1);
      for (const word of [" B", " C", " D."]) {
        await page.keyboard.type(word);
        await pass(page, 1_500);
      }
      await write(["Three.", "Three, theirs."]);
      expect(sent.length).toBe(1);
      typed.resolve();
      await shown(page).getByText("Three, theirs.").waitFor();
      await shown(page).getByText("One, theirs.").waitFor();
      expect(await source(page).innerText()).toBe("Two. A. B C D.");
      await page.keyboard.type(" E.");
      const all = NOTES.replace("One.", "One, theirs.").replace("Two.", "Two. A. B C D. E.").replace("Three.", "Three, theirs.").replace("Last.", "Last, theirs.");
      await stored(all);
      await says(page, "Saved");
      // Where the page is slow, " B C D." may go before " E." is typed. No words go twice, each save on what the last became.
      const versions = sent.map(({ base_version }) => base_version);
      expect(versions).toEqual([...new Set(versions)].toSorted((a, b) => a - b));
      expect(new Set(sent.map(({ content }) => content)).size).toBe(sent.length);
    });
  }, 60_000);

  it("asks again when the words it asked about are written further", async ({ web }) => {
    await writing(web, async ({ page, stored, asked, write, next, into }) => {
      const typed = Promise.withResolvers<void>();
      await next(async (route) => {
        await write(["Last.", "Last, theirs."]);
        const response = await route.fetch();
        await write(["Two. A.", "Two, theirs."]);
        await typed.promise;
        await route.fulfill({ response });
      });
      await into("Two.");
      await page.keyboard.type(" A.");
      await asked(1);
      await page.keyboard.type(" B.");
      typed.resolve();
      const conflicts = page.getByRole("region", { name: "Conflicts" });
      const [mine, save] = [conflicts.getByRole("radio", { name: "Keep yours" }), page.getByRole("button", { name: "Save with these choices" })];
      await conflicts.getByText("Two. A. B.", { exact: true }).waitFor();
      await mine.check();
      expect(await save.isEnabled()).toBe(true);
      await source(page).focus();
      await page.keyboard.press("End");
      await page.keyboard.type(" C.");
      await into("Three.");
      await conflicts.getByText("Two. A. B. C.", { exact: true }).waitFor();
      expect([await mine.isChecked(), await save.isEnabled()]).toEqual([false, false]);
      await mine.check();
      await save.click();
      await stored(NOTES.replace("Two.", "Two. A. B. C.").replace("Last.", "Last, theirs."));
      await says(page, "Saved");
    });
  }, 60_000);

  it("sends unsaved words and draft comments together, and never a comment written after a lost answer", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, text, next, into }) => {
      const mine = () => web.api<{ comments: { body: string }[] }>("GET", `/api/docs/${ref}/comments`, undefined, web.workspace.agent.token);
      await web.api("POST", `/api/docs/${ref}/comments`, { body: "Look at this.", draft: true });
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await says(page, "Saved");
      expect((await mine()).comments).toEqual([]);
      await page.getByRole("button", { name: /^Comments/ }).click();
      await source(page).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" More.");
      await next(async (route) => {
        await route.fetch();
        await route.abort();
        await web.api("POST", `/api/docs/${ref}/comments`, { body: "Not yet.", draft: true });
      });
      await page.getByRole("button", { name: "Publish", exact: true }).click();
      await says(page, "Saved");
      expect(sent.map(({ publish_drafts }) => publish_drafts)).toEqual([false, true]);
      expect(await text()).toBe(NOTES.replace("Two.", "Two. Mine. More."));
      expect((await mine()).comments.map(({ body }) => body)).toEqual(["Look at this."]);
    });
  }, 60_000);

  it("keeps the words when the page goes before they are sent, and saves them once they are taken up again", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, stored, write, into }) => {
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await expect.poll(async () => (await unsaved(page))[ref]?.content).toContain("Mine.");
      expect(sent.length).toBe(0);
      await page.reload();
      await write(["Three.", "Three, theirs."]);
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await source(page).waitFor();
      await stored(NOTES.replace("Two.", "Two. Mine.").replace("Three.", "Three, theirs."));
      await says(page, "Saved");
      expect(sent.length).toBe(1);
      expect(await unsaved(page)).toEqual({});
    });
  }, 60_000);

  it("offers a first paste to copy that another window's draft, saved since, left no way into the browser", async ({ web }) => {
    await writing(web, async ({ page, ref, into, text, stored }) => {
      await page.evaluate("Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copied = text; } } })");
      await into("Two.");
      const other = await page.context().newPage();
      await other.goto(`${web.server.url}/#/d/${ref}`);
      await shown(other).getByText("Last.", { exact: true }).click({ position: { x: 10, y: 12 } });
      await source(other).waitFor();
      await other.keyboard.press("End");
      await other.keyboard.insertText(" B.");
      await expect.poll(async () => (await unsaved(other))[ref]?.content).toContain("Last. B.");
      await source(page).focus();
      await page.keyboard.insertText(" My paste.");
      await bar(page).getByText("changed in another window").waitFor();
      await pass(other, 3_000);
      const theirs = NOTES.replace("Last.", "Last. B.");
      await stored(theirs);
      await expect.poll(async () => (await unsaved(page))[ref]).toBeUndefined();

      await page.goto(`${web.server.url}/#/docs`);
      const notice = page.getByRole("region", { name: "Notifications" });
      await notice.getByText(`edits to ${ref} weren't saved`).waitFor();
      expect(await notice.getByText("They are kept in this browser").count()).toBe(0);
      await notice.locator("button", { hasText: "Copy this text" }).click();
      await expect.poll(() => page.evaluate("window.copied")).toBe(NOTES.replace("Two.", "Two. My paste."));
      expect(await text()).toBe(theirs);
    });
  }, 45_000);
});
