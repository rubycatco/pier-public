/**
 * What the page offers around words of a Doc that are not saved, or were not (T-2285), in WebKit: the actions on their
 * block, and the notice on another page.
 */

import { expect } from "vitest";

import type { DocCommentsResponse } from "../packages/shared/src/protocol/index.ts";
import { PHONE, says, source, writing } from "./web/docSaving.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("Words of a Doc that are not saved (T-2285)", () => {
  it("quotes the block being written only as it is saved", async ({ web }) => {
    await writing(web, async ({ page, ref, into }) => {
      const actions = page.locator("[data-block-actions]");
      await into("Two.");
      await source(page).hover();
      await actions.waitFor();
      // Not saved yet, and the page's clock stands still.
      await page.keyboard.type(" Mine.");
      await actions.waitFor({ state: "detached" });
      await source(page).hover({ position: { x: 6, y: 8 } });
      expect(await actions.count()).toBe(0);
      await says(page, "Saved");
      expect(await actions.count()).toBe(0);
      // The page reads the Doc again after a save.
      let x = 10;
      await expect.poll(async () => { await source(page).hover({ position: { x: x += 2, y: 10 } }); return actions.count(); }).toBe(1);
      await actions.getByRole("button", { name: "Comment", exact: true }).click();
      const popup = page.getByRole("dialog", { name: "Comment on the passage" });
      await popup.getByLabel("New comment").fill("Sure?");
      await popup.getByRole("button", { name: "Comment", exact: true }).click();
      const quotes = async () => (await web.api<DocCommentsResponse>("GET", `/api/docs/${ref}/comments`)).comments.map(({ anchor }) => anchor?.quote);
      await expect.poll(quotes).toEqual(["Two. Mine."]);
    });
  }, 60_000);

  it("says under the header of another page that words were not saved, and no more where they are offered", async ({ web }) => {
    for (const look of [undefined, PHONE]) {
      await writing(web, async ({ page, ref, write, into }) => {
        if (look !== undefined) {
          await page.getByRole("button", { name: "Edit", exact: true }).click();
          await source(page).waitFor();
        }
        await into("Two.");
        await page.keyboard.type(" Mine.");
        await write(["Two.", "Two, theirs."]);
        await page.getByRole("region", { name: "Conflicts" }).waitFor();
        await page.goto(`${web.server.url}/#/docs`);
        const notice = page.getByRole("region", { name: "Notifications" });
        const open = notice.locator("button", { hasText: `Open ${ref}` });
        await open.waitFor();
        await page.clock.runFor(1_000);
        const header = page.locator("main header").first();
        const above = async () => (await notice.boundingBox())!.y - (await header.boundingBox())!.y - (await header.boundingBox())!.height;
        const covered = () => header.locator("a:visible, button:visible").evaluateAll((all) => all.filter((each) => {
          const { x, y, width, height } = each.getBoundingClientRect();
          return !each.contains(each.ownerDocument.elementFromPoint(x + width / 2, y + height / 2));
        }).length);
        const top = (await header.boundingBox())!.y;
        // The line about the connection comes over the whole window, and moves the header down.
        for (const offline of [false, true, false]) {
          await page.context().setOffline(offline);
          await expect.poll(async () => (await header.boundingBox())!.y > top).toBe(offline);
          expect(await header.locator("a:visible, button:visible").count()).toBeGreaterThan(0);
          await expect.poll(async () => [await covered(), await above() >= 0]).toEqual([0, true]);
        }
        if (look !== undefined) {
          await page.goto(`${web.server.url}/#/`);
          const list = page.locator("[data-mobile-conversations-header]");
          await list.waitFor();
          await expect.poll(async () => (await notice.boundingBox())!.y).toBe((await list.boundingBox())!.height + 8);
        }
        await open.click();
        await page.getByRole("button", { name: "Resume draft", exact: true }).waitFor();
        await expect.poll(async () => { await page.clock.runFor(200); return open.count(); }).toBe(0);
        await page.getByRole("button", { name: "Resume draft", exact: true }).click();
        await expect.poll(() => source(page).innerText()).toContain("Notes");
      }, look && { look });
    }
  }, 60_000);
});
