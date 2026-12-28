/** A new Doc is an empty page (T-2148): it is made once there are words, exactly once, and only where the writer chose. */

import type { Page, Route } from "playwright";
import { expect } from "vitest";

import type { ChannelsResponse, DocContentResponse, DocResponse, DocsResponse } from "../packages/shared/src/protocol/index.ts";
import { bar, comes, onPage, pass, PHONE, says, shown, source, state } from "./web/docSaving.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

const name = (page: Page) => page.getByRole("textbox", { name: "Name of the Doc" });
const seenBy = (page: Page) => page.getByRole("combobox", { name: "Who can see the Doc" });
const unmade = (page: Page) => page.locator("[data-unmade-doc]");
/** The name that a closed page left. */
const offered = (page: Page) => page.locator("[data-offered-name]");

interface Made {
  readonly page: Page;
  /** What the page asked to have made. */
  readonly asked: { title: string; content: string; home: string | null; folder?: string }[];
  /** The Docs of this name that are there. */
  there(title: string): Promise<DocContentResponse[]>;
  /** What happens to the next one on its way, once. */
  next(act: (route: Route) => Promise<void>): void;
  /** Presses `New Doc` in the list at this address. */
  begin(address?: string): Promise<void>;
}

const isCreate = (url: URL) => url.pathname === "/api/docs";

const making = (web: WebStack, act: (made: Made) => Promise<void>, look?: typeof PHONE) => onPage(web, async (page) => {
  const asked: Made["asked"] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && isCreate(new URL(request.url()))) asked.push(request.postDataJSON());
  });
  let handle: ((route: Route) => Promise<void>) | undefined;
  await page.route(isCreate, async (route) => {
    const now = route.request().method() === "POST" ? handle : undefined;
    if (now === undefined) return route.fallback();
    handle = undefined;
    await now(route);
  });
  await act({
    page,
    asked,
    async there(title) {
      const { docs } = await web.api<DocsResponse>("GET", "/api/docs");
      return Promise.all(docs.filter((doc) => doc.title === title).map(({ ref }) => web.api<DocContentResponse>("GET", `/api/docs/${ref}`)));
    },
    next: (then) => { handle = then; },
    async begin(address = "#/docs") {
      await page.goto(`${web.server.url}/${address}`);
      await page.getByRole("button", { name: "New Doc" }).click();
      await name(page).waitFor();
    },
  });
}, look);

describeWeb("A new Doc is an empty page (T-2148)", () => {
  it("makes one Doc where the list is, once there are words, and the writer goes on in the same editor", async ({ web }) => {
    const home = `#${web.workspace.channelName}`;
    await making(web, async ({ page, asked, there, next, begin }) => {
      await begin(`#/docs?home=${encodeURIComponent(home)}&folder=trips`);
      expect(await seenBy(page).innerText()).toBe(`Seen in ${home}`);
      expect(await page.locator("[data-new-doc-place]").innerText()).toContain("trips");
      await pass(page, 60_000);
      expect(asked).toEqual([]);

      const { promise: held, resolve: answer } = Promise.withResolvers<void>();
      next(async (route) => {
        const response = await route.fetch();
        await held;
        await route.fulfill({ response });
      });
      // The name has the cursor from the start, and Enter goes on to the text.
      await page.keyboard.type("Regatta");
      // It is not made while the writer is about to choose who sees it.
      await seenBy(page).click();
      await page.getByRole("option", { name: "Everyone can see it" }).waitFor();
      await pass(page, 30_000);
      expect(asked).toEqual([]);
      await page.keyboard.press("Escape");
      await name(page).press("Enter");
      await source(page).waitFor();
      await page.keyboard.type("## Boats");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Three.");
      await source(page).evaluate((element) => { (element as unknown as { mark: number }).mark = 1; });
      const before = await shown(page).getByRole("heading", { name: "Boats" }).boundingBox();
      await comes(page, async () => String(asked.length), "1");
      // It is asked for, so who sees it is settled. The page goes on while the answer is late.
      expect(await seenBy(page).count()).toBe(0);
      expect(await page.locator("[data-new-doc-place]").innerText()).toMatch(new RegExp(`^Seen in ${home}\\s+trips$`));
      await page.keyboard.type(" Two crews");
      answer();
      await expect.poll(() => page.url()).toMatch(/#\/d\/D-\d+$/);
      await page.keyboard.type(".");
      await says(page, "Saved");
      expect(await source(page).evaluate((element) => (element as unknown as { mark?: number }).mark)).toBe(1);
      expect(await shown(page).getByRole("heading", { name: "Boats" }).boundingBox()).toEqual(before);
      expect(asked).toHaveLength(1);
      const [made, ...more] = await there("Regatta");
      expect(more).toEqual([]);
      expect(made).toMatchObject({ content: "## Boats\n\nThree. Two crews.", doc: { home: { target: home }, folder: "trips" } });

      // Its address took the place of the empty page's: Back leads to the list.
      await page.goBack();
      await page.locator(`main a[data-doc-row="${made!.doc.ref}"]`).waitFor();
    });
  }, 60_000);

  it("never makes a second one by itself when there is no answer, and offers the words at the next New Doc", async ({ web }) => {
    await making(web, async ({ page, asked, there, next, begin }) => {
      await begin();
      const { promise: held, resolve: lose } = Promise.withResolvers<void>();
      next(async (route) => {
        await held;
        await route.abort();
      });
      await page.keyboard.type("Lost letter");
      await comes(page, async () => String(asked.length), "1");
      // Also when the words are taken back meanwhile and typed again: they may be there.
      await name(page).fill("");
      lose();
      await bar(page).getByText("this Doc may be there already").waitFor();
      expect(await bar(page).getByRole("button", { name: "Copy this text" }).count()).toBe(0);
      await name(page).fill("Lost letters");
      await pass(page, 120_000);
      expect(asked).toHaveLength(1);

      await page.getByRole("link", { name: "Docs", exact: true }).first().click();
      await page.getByRole("region", { name: "Notifications" }).getByText("Your new Doc may not have been made").waitFor();
      await begin();
      await unmade(page).getByText("Pier did not say whether it made the Doc you began: “Lost letters”").waitFor();
      await pass(page, 60_000);
      expect(asked).toHaveLength(1);
      await unmade(page).getByRole("button", { name: "Go on with it" }).click();
      expect(await name(page).inputValue()).toBe("Lost letters");
      await source(page).waitFor();
      await page.keyboard.type("## Boats");
      await page.keyboard.press("Escape");
      await shown(page).getByRole("heading", { name: "Boats" }).waitFor();
      await pass(page, 60_000);
      expect(asked).toHaveLength(1);
      // Nothing leads to a part of a Doc that has no address.
      const link = page.getByRole("button", { name: "Copy link to Boats" });
      expect(await link.count()).toBe(0);
      await bar(page).getByRole("button", { name: "Make it again" }).click();
      await says(page, "Saved");
      expect(await link.count()).toBe(1);
      expect(asked).toHaveLength(2);
      expect(await there("Lost letters")).toHaveLength(1);
      await begin();
      expect(await unmade(page).count()).toBe(0);
    });
  }, 60_000);

  it("shows it to nobody else when the channel chosen is gone, and is made once the writer chooses again", async ({ web }) => {
    await web.api("POST", "/api/channels", { name: "short-lived", private: false, members: [] });
    const channel = (await web.api<ChannelsResponse>("GET", "/api/channels")).channels.find((each) => each.name === "short-lived")!;
    await making(web, async ({ page, asked, there, begin }) => {
      await begin();
      await seenBy(page).click();
      await page.getByRole("option", { name: "Seen in #short-lived" }).click();
      await web.api("POST", `/api/channels/${channel.id}/archive`, {});
      await name(page).click();
      await page.keyboard.type("Quiet plan");
      await comes(page, async () => String(asked.length), "1");
      expect(asked[0]!.home).toBe(channel.id);
      await bar(page).getByText("#short-lived is archived. Choose who can see this Doc, and it is made.").waitFor();
      await pass(page, 60_000);
      expect(asked).toHaveLength(1);
      expect(await there("Quiet plan")).toEqual([]);

      // The folder too can be chosen until then, also one there is already.
      await web.api("POST", "/api/docs", { title: "Neighbour", content: "", folder: "plans/quiet" });
      await page.getByRole("button", { name: "Add to a folder" }).click();
      const folder = page.getByRole("combobox", { name: "Folder of the Doc" });
      await folder.fill("pl");
      // The Enter that ends an input method's word, which WebKit sends after that end, is not the writer's.
      await folder.evaluate((element) => {
        const { CompositionEvent, KeyboardEvent } = element.ownerDocument.defaultView!;
        for (const type of ["compositionstart", "compositionend"]) element.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
        element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      await pass(page, 1_000);
      expect(await folder.inputValue()).toBe("pl");
      await folder.fill("plans");
      await page.getByRole("option", { name: "plans/quiet" }).click();
      await page.keyboard.press("Enter");
      await seenBy(page).click();
      await page.getByRole("option", { name: "Everyone can see it" }).click();
      await says(page, "Saved");
      expect(await there("Quiet plan")).toMatchObject([{ doc: { home: null, folder: "plans/quiet" } }]);
      // Who can see it is no longer a question, and the line over the name says it.
      expect(await seenBy(page).count()).toBe(0);
    });
  }, 60_000);

  it("is made once when two windows go on with the same words", async ({ web }) => {
    await making(web, async ({ page, asked, there, next, begin }) => {
      await begin();
      next((route) => route.abort());
      await page.keyboard.type("Shared");
      await bar(page).getByText("this Doc may be there already").waitFor();
      const other = await page.context().newPage();
      let more = 0;
      other.on("request", (request) => {
        if (request.method() === "POST" && isCreate(new URL(request.url()))) more += 1;
      });
      await other.goto(`${web.server.url}/#/docs/new`);
      await unmade(other).getByRole("button", { name: "Go on with it" }).click();
      const both = [page, other];
      // The other one is busy until the first one's Doc is there, and its writer presses before it can see that.
      const press = bar(other).getByRole("button", { name: "Make it again" }).evaluate((element) => {
        const { Event } = element.ownerDocument.defaultView!;
        const now = () => new Event("now").timeStamp;
        for (const until = now() + 1_500; now() < until;);
        (element as unknown as { click(): void }).click();
      });
      await bar(page).getByRole("button", { name: "Make it again" }).click();
      await press;
      const told = () => Promise.all(both.map(async (each) => (await bar(each).getByText("changed in another window").count()) > 0));
      await expect.poll(async () => (await told()).toSorted(), { timeout: 10_000 }).toEqual([false, true]);
      const kept = both[(await told()).indexOf(false)]!;
      await says(kept, "Saved");
      expect(asked.length + more).toBe(2);
      expect(await there("Shared")).toHaveLength(1);

      // From then on that page offers a name that the Doc did not get, as any page of a Doc does.
      const third = await page.context().newPage();
      await third.goto(kept.url());
      await name(third).fill("Shared plan");
      await third.close();
      await offered(kept).getByText("“Shared plan”").waitFor();
      await offered(kept).getByRole("button", { name: "Rename it" }).click();
      await expect.poll(async () => (await there("Shared plan")).length).toBe(1);
    });
  }, 60_000);

  it("keeps the channel chosen and the last name typed when the page is loaded again", async ({ web }) => {
    const { channelName } = web.workspace;
    await making(web, async ({ page, asked, there, next, begin }) => {
      await begin();
      await seenBy(page).click();
      await page.getByRole("option", { name: `Seen in #${channelName}` }).click();
      await page.reload();
      await name(page).waitFor();
      expect(await seenBy(page).innerText()).toBe(`Seen in #${channelName}`);
      const { promise: held, resolve: answer } = Promise.withResolvers<void>();
      next(async (route) => {
        const response = await route.fetch();
        await held;
        await route.fulfill({ response });
      });
      await name(page).fill("Half");
      await comes(page, async () => String(asked.length), "1");
      await name(page).fill("Halfway home");
      answer();
      await expect.poll(() => page.url()).toMatch(/#\/d\/D-\d+$/);
      await page.reload();
      await offered(page).getByText("“Halfway home”").waitFor();
      await pass(page, 10_000);
      expect([await name(page).inputValue(), await there("Halfway home")]).toEqual(["Half", []]);
      await offered(page).getByRole("button", { name: "Rename it" }).click();
      await expect.poll(async () => (await there("Halfway home")).length).toBe(1);
      expect([await name(page).inputValue(), await offered(page).count()]).toEqual(["Halfway home", 0]);
      expect(await there("Half")).toEqual([]);
      expect(await there("Halfway home")).toMatchObject([{ doc: { home: { target: `#${channelName}` } } }]);

      // Each window keeps its own, also when two write at the same moment, and what one leaves is offered here.
      const here = page.url();
      const others = await Promise.all([1, 2].map(async () => {
        const other = await page.context().newPage();
        await other.goto(here);
        await name(other).waitFor();
        return other;
      }));
      for (const text of ["T", "Ti", "Tid", "Tide"]) await Promise.all(others.map((other, at) => name(other).fill(`${text} ${at}`)));
      await name(page).fill("Halfway");
      expect(await offered(page).count()).toBe(0);
      await Promise.all(others.map((other) => other.close()));
      await offered(page).waitFor();
      // What was typed before that goes, and is no answer to it.
      await comes(page, async () => String((await there("Halfway")).length), "1");
      const left: (string | undefined)[] = [];
      for (const _ of others) {
        left.push(/“(.*)”/.exec(await offered(page).innerText())?.[1]);
        await offered(page).getByRole("button", { name: "Drop it" }).click();
        await pass(page, 1_000);
      }
      expect([left.toSorted(), await offered(page).count(), (await there("Halfway")).length]).toEqual([["Tide 0", "Tide 1"], 0, 1]);

      // Where the browser has no room for a longer one, that is said.
      await name(page).fill("Half");
      await page.evaluate(() => {
        const { setItem } = Storage.prototype;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (key.startsWith("pier.newDocDrafts.") && value.length > (this.getItem(key)?.length ?? 0)) throw new Error("Full");
          setItem.call(this, key, value);
        };
      });
      await name(page).fill("Halfway there and back");
      await page.getByRole("alert").getByText("This browser cannot keep the new name").waitFor();
      await page.reload();
      await offered(page).getByText("“Half”").waitFor();
      await offered(page).getByRole("button", { name: "Drop it" }).click();
      expect(await offered(page).count()).toBe(0);
      await page.reload();
      await name(page).waitFor();
      await pass(page, 10_000);
      expect([await name(page).inputValue(), await offered(page).count()]).toEqual(["Halfway", 0]);
    });
  }, 60_000);

  it("makes what was begun when the writer leaves at once", async ({ web }) => {
    await making(web, async ({ page, asked, there, begin }) => {
      await begin();
      await page.getByText("Write, or type /").click();
      await source(page).waitFor();
      await page.keyboard.type("Only words.");
      await page.goBack();
      await expect.poll(() => asked.length).toBe(1);
      expect(asked).toEqual([{ title: "Untitled", content: "Only words.", home: null }]);
      await page.locator("main [data-doc-row]", { hasText: "Untitled" }).waitFor();
      expect(await there("Untitled")).toHaveLength(1);
      await page.getByRole("button", { name: "New Doc" }).click();
      await name(page).waitFor();
      expect(await unmade(page).count()).toBe(0);
    });
  }, 60_000);

  it("makes the Doc for a file, and offers no words that are still on their way", async ({ web }) => {
    await making(web, async ({ page, asked, there, next, begin }) => {
      await begin();
      await page.getByText("Write, or type /").click();
      await source(page).waitFor();
      await page.evaluate(`(() => {
        const files = new DataTransfer();
        files.items.add(new File(["Tide at nine"], "tides.txt", { type: "text/plain" }));
        document.querySelector(".cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true }));
      })()`);
      // A file belongs to a Doc, so the Doc is there first and the link comes into it.
      await expect.poll(async () => (await there("Untitled")).filter(({ content }) => content.startsWith("[tides.txt](/api/attachments/")).length, { timeout: 10_000 }).toBe(1);
      expect(asked).toHaveLength(1);

      const { promise: held, resolve: answer } = Promise.withResolvers<void>();
      next(async (route) => {
        await held;
        await route.abort();
      });
      await begin();
      await page.keyboard.type("On its way");
      await page.goBack();
      await expect.poll(() => asked.length).toBe(2);
      await page.getByRole("button", { name: "New Doc" }).click();
      await name(page).waitFor();
      await pass(page, 1_000);
      expect(await unmade(page).count()).toBe(0);
      answer();
      // The notice of it goes where the offer is: it would lie over the buttons.
      await unmade(page).getByText("“On its way”").waitFor();
      await unmade(page).getByRole("button", { name: "Drop it" }).click();
      expect(await page.getByRole("region", { name: "Notifications" }).getByText("Your new Doc").count()).toBe(0);
      expect(await unmade(page).count()).toBe(0);
      expect(asked).toHaveLength(2);
    });
  }, 60_000);

  it("begins a Doc each time its address is opened, and from the notice of one that was not made", async ({ web }) => {
    await making(web, async ({ page, asked, there, next, begin }) => {
      const byAddress = async () => {
        await page.evaluate(`location.hash = "#/docs/new"`);
        await expect.poll(() => name(page).inputValue()).toBe("");
      };
      await page.goto(`${web.server.url}/#/docs`);
      await page.getByRole("button", { name: "New Doc" }).waitFor();
      await byAddress();
      const { promise: held, resolve: answer } = Promise.withResolvers<void>();
      next(async (route) => {
        const response = await route.fetch();
        await held;
        await route.fulfill({ response });
      });
      await name(page).fill("Tides");
      await comes(page, async () => String(asked.length), "1");
      await name(page).press("Enter");
      await source(page).waitFor();
      await page.keyboard.type("High at nine.");
      answer();
      await says(page, "Saved");
      expect(await there("Tides")).toMatchObject([{ content: "High at nine." }]);
      await byAddress();
      expect(await unmade(page).count()).toBe(0);

      const { promise: late, resolve: lose } = Promise.withResolvers<void>();
      next(async (route) => {
        await late;
        await route.abort();
      });
      await name(page).fill("Lost one");
      await page.goBack();
      await expect.poll(() => asked.length).toBe(2);
      // The notice comes while the next one has words already.
      await begin();
      await name(page).fill("Next one");
      lose();
      await page.getByRole("region", { name: "Notifications" }).locator("button", { hasText: "New Doc" }).click();
      await unmade(page).getByText("“Lost one”").waitFor();
      expect(await name(page).inputValue()).toBe("");
      await expect.poll(async () => (await there("Next one")).length).toBe(1);
      expect(await there("Lost one")).toEqual([]);
    });
  }, 60_000);

  it("writes the name of a Doc where it stands", async ({ web }) => {
    const { doc: { ref } } = await web.api<DocResponse>("POST", "/api/docs", { title: "Harbor  1", content: "Words." });
    const title = async () => (await web.api<DocContentResponse>("GET", `/api/docs/${ref}`)).doc.title;
    await making(web, async ({ page }) => {
      const [here, list] = [`${web.server.url}/#/d/${ref}`, `${web.server.url}/#/docs`];
      const leave = async () => {
        await page.goto(list);
        await page.getByRole("button", { name: "New Doc" }).waitFor();
      };
      await page.goto(here);
      await name(page).click();
      // Nobody has written in it, so it stays as it is.
      await leave();
      await pass(page, 10_000);
      expect(await title()).toBe("Harbor  1");
      await page.goto(here);
      await name(page).fill("Harbor");
      await page.keyboard.press("End");
      await page.keyboard.type(" plan");
      await page.keyboard.press("Enter");
      await source(page).waitFor();
      await expect.poll(title).toBe("Harbor plan");
      // Another's name shows, and an empty one is none.
      await web.api("PATCH", `/api/docs/${ref}`, { title: "Harbor map" }, web.workspace.agent.token);
      await expect.poll(() => name(page).inputValue()).toBe("Harbor map");
      await name(page).fill("");
      await source(page).focus();
      await expect.poll(() => name(page).inputValue()).toBe("Harbor map");
      expect(await title()).toBe("Harbor map");

      // One name after another, also when the Doc is left and opened again while the first is on its way.
      const { promise, resolve: answer } = Promise.withResolvers<void>();
      let [held, refuse] = [promise, false];
      const asked: string[] = [];
      await page.route((url) => url.pathname === `/api/docs/${ref}`, async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        asked.push(route.request().postDataJSON().title);
        await held;
        await (refuse ? route.abort() : route.fallback());
      });
      await name(page).fill("Harbor walk");
      await leave();
      await page.goto(here);
      await name(page).fill("Harbor walks");
      await pass(page, 10_000);
      expect(asked).toEqual(["Harbor walk"]);
      answer();
      await comes(page, title, "Harbor walks");
      expect(asked).toEqual(["Harbor walk", "Harbor walks"]);

      // And with the one from the dialog, which begins with the name typed last.
      const again = Promise.withResolvers<void>();
      held = again.promise;
      await name(page).fill("Harbor wall");
      await page.getByRole("button", { name: `More actions for ${ref}` }).click();
      await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: `Rename ${ref}` });
      await expect.poll(() => dialog.getByLabel("Doc name").inputValue()).toBe("Harbor wall");
      await dialog.getByLabel("Doc name").fill("Harbor walls");
      await dialog.getByLabel("Doc name").press("Enter");
      await dialog.getByRole("button", { name: "Renaming…" }).waitFor();
      expect(asked.slice(2)).toEqual(["Harbor wall"]);
      again.resolve();
      await dialog.waitFor({ state: "hidden" });
      expect([asked.slice(2), await title(), await name(page).inputValue()]).toEqual([["Harbor wall", "Harbor walls"], "Harbor walls", "Harbor walls"]);

      // Another window that only shows the Doc leaves a name alone that is being written here.
      await name(page).fill("Harbor w");
      const reader = await page.context().newPage();
      await reader.goto(here);
      await name(reader).waitFor();
      await pass(reader, 1_000);
      expect([await title(), await name(reader).inputValue(), await offered(reader).count()]).toEqual(["Harbor walls", "Harbor walls", 0]);
      await leave();
      await expect.poll(title).toBe("Harbor w");
      await page.goto(here);
      await expect.poll(() => name(page).inputValue()).toBe("Harbor w");
      await leave();
      // Once a window is gone, the next page of the Doc offers its name, and sends it only when the writer says so.
      await name(reader).fill("Harbor wind");
      await reader.close();
      expect(await title()).toBe("Harbor w");
      await page.goto(here);
      await offered(page).getByText("“Harbor wind”").waitFor();
      await pass(page, 10_000);
      expect([await title(), await name(page).inputValue()]).toEqual(["Harbor w", "Harbor w"]);
      await offered(page).getByRole("button", { name: "Rename it" }).click();
      await expect.poll(title).toBe("Harbor wind");

      // One that was not taken is told, goes again only when the writer asks, and does not come back over another's.
      refuse = true;
      asked.length = 0;
      await name(page).fill("Harbor wave");
      await name(page).press("Enter");
      const failed = page.getByRole("alert").filter({ hasText: "Not renamed:" });
      await failed.getByRole("button", { name: "Try again" }).click();
      await expect.poll(() => asked.length).toBe(2);
      await failed.waitFor();
      await name(page).focus();
      await page.getByRole("link", { name: "Docs", exact: true }).first().click();
      await page.getByRole("region", { name: "Notifications" }).getByText(`${ref} was not renamed to “Harbor wave”`).waitFor();
      await pass(page, 10_000);
      expect(asked).toEqual(["Harbor wave", "Harbor wave"]);
      refuse = false;
      await web.api("PATCH", `/api/docs/${ref}`, { title: "Harbor bay" }, web.workspace.agent.token);
      await page.goto(here);
      await expect.poll(() => name(page).inputValue()).toBe("Harbor bay");
      // The page says it itself then, and no notice lies over that.
      await offered(page).getByRole("alert").getByText("Not renamed to “Harbor wave”").waitFor();
      await page.getByRole("region", { name: "Notifications" }).getByText("Harbor wave").waitFor({ state: "detached" });
      await offered(page).getByRole("button", { name: "Drop it" }).click();
      await leave();
      await pass(page, 10_000);
      expect(await title()).toBe("Harbor bay");

      // An old draft of the text is gone on with only when the writer says so, not by the way from the name to the text.
      await page.evaluate(([key, kept]) => localStorage.setItem(key!, kept!), [`pier.docEditDrafts.${web.workspace.owner.id}`, JSON.stringify({ [ref]: { content: "Old words.", base_version: 1, sent: false } })]);
      await page.reload();
      await page.goto(here);
      const resume = page.getByRole("button", { name: "Resume draft" });
      await resume.waitFor();
      await name(page).fill("Harbor sketch");
      await name(page).press("Enter");
      await expect.poll(title).toBe("Harbor sketch");
      await pass(page, 10_000);
      expect(await resume.evaluate((element) => element === element.ownerDocument.activeElement)).toBe(true);
      expect(await web.api<DocContentResponse>("GET", `/api/docs/${ref}`)).toMatchObject({ content: "Words.", doc: { version: 1 } });
    });
  }, 60_000);

  it("begins a Doc on a phone, without a line wider than the page", async ({ web }) => {
    await making(web, async ({ page, there, begin }) => {
      await begin();
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
      expect(await page.getByRole("button", { name: "Edit" }).count()).toBe(0);
      const top = () => page.locator("[data-doc-masthead-title]").evaluate((element) => element.getBoundingClientRect().top);
      const before = await top();
      await name(page).tap();
      await page.keyboard.type("Pocket notes");
      await page.getByText("Write, or type /").tap();
      await source(page).waitFor();
      await page.keyboard.type("Short.");
      await page.getByRole("button", { name: "Done" }).tap();
      await says(page, "Saved");
      expect(await there("Pocket notes")).toMatchObject([{ content: "Short.", doc: { home: null } }]);
      expect(await state(page).count()).toBe(1);
      expect(await top()).toBe(before);
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);

      // No field shows a name while the Doc is read. One that was not taken stays where it was offered, and that says why.
      await page.getByRole("button", { name: "Edit" }).tap();
      await name(page).fill("Pocket plans");
      await page.reload();
      let refuse = true;
      await page.route((url) => /^\/api\/docs\/D-\d+$/.test(url.pathname), (route) => (refuse && route.request().method() === "PATCH" ? route.abort() : route.fallback()));
      await offered(page).getByRole("button", { name: "Rename it" }).tap();
      await offered(page).getByRole("alert").getByText("Not renamed to “Pocket plans”").waitFor();
      refuse = false;
      await offered(page).getByRole("button", { name: "Try again" }).tap();
      await expect.poll(async () => (await there("Pocket plans")).length).toBe(1);
      expect(await offered(page).count()).toBe(0);
    }, PHONE);
  }, 60_000);
});
