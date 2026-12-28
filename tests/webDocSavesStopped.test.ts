/**
 * What a Doc that saves itself (T-2148) does not save without the writer's word: a settled Doc, a draft another window
 * went on with, a channel's guide, a comment they have not seen among those they send.
 */

import { expect } from "vitest";

import type { DocCommentsResponse, DocContentResponse } from "../packages/shared/src/protocol/index.ts";
import { bar, NOTES, pass, says, shown, source, writing } from "./web/docSaving.ts";
import { unsaved } from "./web/docUnder.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

describeWeb("A Doc that waits for its writer (T-2148)", () => {
  it("stops when another settles the Doc, and reopens it only when told to", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, text, into }) => {
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await web.api("PATCH", `/api/docs/${ref}`, { status: "settled" }, web.workspace.agent.token);
      await bar(page).getByText(`${web.workspace.agent.handle} settled ${ref}.`).waitFor();
      await says(page, "Not saved");
      expect(await text()).toBe(NOTES);
      await bar(page).getByRole("button", { name: "Reopen and go on" }).click();
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two. Mine."));
      expect(sent.at(-1)?.reopen).toBe(true);
      await page.keyboard.press("Escape");
      await source(page).waitFor({ state: "detached" });

      // Settled and read again, the Doc says what editing it means; looked at only, it stays settled.
      await web.api("PATCH", `/api/docs/${ref}`, { status: "settled" }, web.workspace.agent.token);
      const reopen = page.getByRole("button", { name: "Reopen and edit" });
      await reopen.click();
      await source(page).waitFor();
      await page.keyboard.press("Escape");
      await reopen.waitFor();
      const status = async () => (await web.api<DocContentResponse>("GET", `/api/docs/${ref}`)).doc.status;
      expect(await status()).toBe("settled");

      // Taking up a draft says nothing of reopening.
      await web.api("PATCH", `/api/docs/${ref}`, { status: "working" }, web.workspace.agent.token);
      await reopen.waitFor({ state: "detached" });
      await into("Two. Mine.");
      await page.keyboard.type(" Kept.");
      await page.reload();
      await web.api("PATCH", `/api/docs/${ref}`, { status: "settled" }, web.workspace.agent.token);
      await reopen.waitFor();
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await bar(page).getByText(`settled ${ref}.`).waitFor();
      expect([await status(), await text()]).toEqual(["settled", NOTES.replace("Two.", "Two. Mine.")]);
      await bar(page).getByRole("button", { name: "Reopen and go on" }).click();
      await says(page, "Saved");
      expect([await status(), await text()]).toEqual(["working", NOTES.replace("Two.", "Two. Mine. Kept.")]);
    });
  }, 60_000);

  it("stops where another window went on with the same words, and drops only its own", async ({ web }) => {
    await writing(web, async ({ page, ref, stored, into }) => {
      const other = await page.context().newPage();
      await other.goto(`${web.server.url}/#/d/${ref}`);
      await shown(other).getByText("Two.", { exact: true }).waitFor();
      await into("Two.");
      await page.keyboard.type(" A");
      await other.getByRole("button", { name: "Resume draft", exact: true }).click();
      await source(other).waitFor();
      await other.keyboard.type("B ");
      await expect.poll(async () => (await unsaved(other))[ref]?.content).toContain("B ");
      await page.keyboard.type("C");
      await bar(page).getByText("changed in another window").waitFor();
      await says(page, "Not saved");
      const all = NOTES.replace("# Notes", "# B Notes").replace("Two.", "Two. A");
      await stored(all);
      await bar(page).getByRole("button", { name: "Drop my words" }).click();
      await source(page).waitFor({ state: "detached" });
      await shown(page).getByText("Two. A", { exact: true }).waitFor();
      // Then it is written in as any other Doc.
      await into("Two. A");
      await page.keyboard.type(" D");
      await stored(all.replace("Two. A", "Two. A D"));
    });
  }, 60_000);

  it("waits for `Save` from when the Doc becomes a guide while it is written", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, text, into }) => {
      await into("Two.");
      await page.keyboard.type(" A.");
      await says(page, "Saved");
      await web.api("POST", "/api/channels", { name: "pilots", private: false, members: [] });
      const known = page.waitForResponse(async (response) => response.url().endsWith("/api/channels") && (await response.text()).includes(`"${ref}"`));
      await web.api("POST", "/api/channels/pilots/guide", { doc: ref });
      await known;
      await page.keyboard.type(" B.");
      const waits = bar(page).getByText(`${ref} is the guide of #pilots now: agents see your changes once you save.`);
      await waits.waitFor();
      await pass(page, 11_000);
      expect(sent.length).toBe(1);
      // Left and gone into again, the words still wait, and what is written next goes with them.
      await page.keyboard.press("Escape");
      await source(page).waitFor({ state: "detached" });
      await into("Two. A. B.");
      await waits.waitFor();
      await page.keyboard.type(" More.");
      expect(Object.keys(await unsaved(page))).toEqual([ref]);
      expect(sent.length).toBe(1);
      await bar(page).getByRole("button", { name: "Save", exact: true }).click();
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two. A. B. More."));
      await source(page).focus();
      await page.keyboard.press("End");
      await page.keyboard.type(" C.");
      await waits.waitFor();
      await bar(page).getByRole("button", { name: "Drop my words" }).click();
      await waits.waitFor({ state: "detached" });
      expect([await source(page).innerText(), sent.length]).toEqual(["Two. A. B. More.", 2]);
      // Nor is there another way to save it once all is stored.
      await page.keyboard.press("Escape");
      await source(page).waitFor({ state: "detached" });
      await into("Last.");
      await page.keyboard.type(" End.");
      await waits.waitFor();
      await bar(page).getByRole("button", { name: "Save", exact: true }).click();
      await says(page, "Saved");
      expect(await text()).toBe(NOTES.replace("Two.", "Two. A. B. More.").replace("Last.", "Last. End."));
    });
  }, 60_000);

  it("leaves a channel's guide to be saved by hand", async ({ web }) => {
    await writing(web, async ({ page, ref, sent, text, into }) => {
      await web.api("POST", "/api/channels", { name: "harbor", private: false, members: [] });
      await web.api("POST", "/api/channels/harbor/guide", { doc: ref });
      await page.reload();
      await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await into("Two.");
      await page.keyboard.type(" Mine.");
      await bar(page).getByText("The guide of #harbor: agents see your changes once you save.").waitFor();
      await pass(page, 3_000);
      expect(sent.length).toBe(0);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await source(page).waitFor({ state: "detached" });
      expect(await text()).toBe(NOTES.replace("Two.", "Two. Mine."));
    });
  }, 60_000);

  for (const { from, button, seen } of [
    { from: "its comments, all words saved", button: "Publish", seen: ["One to send"] },
    { from: "a guide saved by hand", button: "Save", seen: [] },
  ]) it(`sends no comment that was added after the page showed them, from ${from}`, async ({ web }) => {
    await writing(web, async ({ page, ref, into }) => {
      const draft = (body: string) => web.api("POST", `/api/docs/${ref}/comments`, { body, draft: true });
      const published = async () => (await web.api<DocCommentsResponse>("GET", `/api/docs/${ref}/comments`, undefined, web.workspace.agent.token)).comments.map(({ body }) => body);
      if (seen.length > 0) {
        await draft("One to send");
        await into("Two.");
        await page.keyboard.type(" Ready.");
        await says(page, "Saved");
        await page.getByRole("button", { name: /^Comments/ }).click();
        await page.getByText("One to send", { exact: true }).first().waitFor();
      } else {
        await web.api("POST", "/api/channels", { name: "reviewers", private: false, members: [] });
        await web.api("POST", "/api/channels/reviewers/guide", { doc: ref });
        await page.reload();
        await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
        await into("Two.");
        await page.keyboard.type(" Ready.");
      }
      const answered = page.waitForResponse((response) => /\/(review|content)$/.test(response.url()));
      // Between the press and the server, another window of the writer's adds one.
      await page.route(new RegExp(`/api/docs/${ref}/(review|content)$`), async (route) => {
        await draft("Not to send yet");
        await route.continue();
      }, { times: 1 });
      await page.getByRole("button", { name: button, exact: true }).click();
      expect((await answered).status()).toBe(200);
      expect(await published()).toEqual(seen);
    });
  }, 45_000);

  for (const { stops, button } of [
    { stops: "a settled Doc", button: "Save anyway" },
    { stops: "a conflict", button: "Save with these choices" },
  ]) it(`sends no comment that came between \`Save\` in a guide and the answer to ${stops}`, async ({ web }) => {
    await writing(web, async ({ page, ref, into, write }) => {
      const { api, workspace: { agent } } = web;
      const name = stops === "a conflict" ? "quay" : "jetty";
      await api("POST", "/api/channels", { name, private: false, members: [] });
      await api("POST", `/api/channels/${name}/guide`, { doc: ref });
      await page.reload();
      await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await into("Two.");
      await page.keyboard.type(" Mine.");
      if (stops === "a conflict") await write(["Two.", "Two, theirs."]);
      else await api("PATCH", `/api/docs/${ref}`, { status: "settled" }, agent.token);
      await bar(page).getByRole("button", { name: "Save", exact: true }).click();
      const answer = bar(page).getByRole("button", { name: button, exact: true });
      await answer.waitFor();
      const known = page.waitForResponse(async (response) => response.url().includes(`${ref}/comments`) && response.request().method() === "GET" && (await response.text()).includes("Not to send yet"));
      await api("POST", `/api/docs/${ref}/comments`, { body: "Not to send yet", draft: true });
      await known;
      if (stops === "a conflict") await bar(page).getByRole("radio", { name: "Keep yours" }).check();
      await answer.click();
      await source(page).waitFor({ state: "detached" });
      expect((await api<DocCommentsResponse>("GET", `/api/docs/${ref}/comments`, undefined, agent.token)).comments).toEqual([]);
    });
  }, 45_000);

  it("goes on saying that the browser cannot keep the words when both changed one place", async ({ web }) => {
    await writing(web, async ({ page, into, write }) => {
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.includes(":EDIT:")) throw new DOMException("Full", "QuotaExceededError");
          set.call(this, key, value);
        };
      });
      await into("Two.");
      await page.keyboard.type(" Mine.");
      const notice = bar(page).getByText("This browser cannot keep your words either");
      await notice.waitFor();
      await write(["Two.", "Two, theirs."]);
      await bar(page).getByRole("region", { name: "Conflicts" }).waitFor();
      expect(await notice.isVisible()).toBe(true);
    });
  }, 45_000);

  for (const { left, guide, other } of [
    { left: "a conflict", guide: false, other: false },
    { left: "a conflict after another window kept a shorter draft", guide: false, other: true },
    { left: "a guide not saved yet", guide: true, other: false },
  ]) it(`offers the words to copy that the browser had no room for, on leaving ${left}`, async ({ web }) => {
    await writing(web, async ({ page, ref, into, write, text }) => {
      await page.context().addInitScript(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.includes(":EDIT:") && value.length > 240) throw new DOMException("Full", "QuotaExceededError");
          set.call(this, key, value);
        };
      });
      if (guide) {
        await web.api("POST", "/api/channels", { name: "slipway", private: false, members: [] });
        await web.api("POST", "/api/channels/slipway/guide", { doc: ref });
      }
      await page.reload();
      await page.getByRole("button", { name: "Edit", exact: true }).waitFor({ state: guide ? "visible" : "hidden" });
      await into("Two.");
      await page.keyboard.insertText(` Only here. ${"x".repeat(260)}`);
      if (!guide) {
        await bar(page).getByText("This browser cannot keep your words either").waitFor();
        await write(["Two.", "Two, theirs."]);
        await bar(page).getByRole("region", { name: "Conflicts" }).waitFor();
      }
      if (other) {
        const second = await page.context().newPage();
        await second.goto(`${web.server.url}/#/d/${ref}`);
        await shown(second).getByText("Last.", { exact: true }).click({ position: { x: 10, y: 12 } });
        await source(second).waitFor();
        await second.keyboard.press("End");
        await second.keyboard.insertText(" B.");
        await expect.poll(async () => (await unsaved(second))[ref]?.content).toContain("Last. B.");
        await second.close();
        // Said without another word written here.
        await bar(page).getByText("changed in another window").waitFor();
      }
      await page.goto(`${web.server.url}/#/docs`);
      const notice = page.getByRole("region", { name: "Notifications" });
      await notice.getByText(`edits to ${ref} weren't saved`).waitFor();
      await notice.locator("button", { hasText: "Copy this text" }).waitFor();
      expect(await notice.getByText("They are kept in this browser").count()).toBe(0);
      expect((await unsaved(page))[ref]?.content ?? "").toEqual(other ? expect.stringContaining("Last. B.") : "");
      expect(await text()).not.toContain("Only here");
    });
  }, 45_000);
});
