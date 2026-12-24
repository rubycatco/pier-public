/**
 * The card over a reference tag, and `D-n §k「heading」` landing on that heading (T-556), in WebKit: what a member
 * may read shows its title and state, what they may not shows nothing of it, a card marks nothing read, a touch
 * screen shows the card on the first tap and opens it from there. And the tag itself, a stub (T-1755): the marks of
 * the Tasks near the screen come in one request and follow the Tasks, no line gets higher, and a copied text is as it
 * was written.
 */

import type { BrowserContext } from "playwright";
import { expect } from "vitest";

import type { DocResponse, MessageDto, ReadMessagesResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const SECRET = "Quarterly vault inventory";

describeWeb("Reference cards and section links (T-556)", () => {
  let memberToken = "";
  let memberHandle = "";
  /** The member signed in, once for the file: each case opens a window of its own with it. */
  let signedIn: Awaited<ReturnType<BrowserContext["storageState"]>>;
  let visible = "";
  let hidden = "";
  let docRef = "";
  let secretDoc = "";
  let designSeq = 0;
  let channel = "";

  it.beforeAll(async ({ web: { api, browser, database, signIn, workspace } }) => {
    const member = await database.db.transaction(async (tx) => {
      const created = await createActor(tx, "human", { role: "member" });
      await tx.insert(schema.conversationMembers).values({ conversationId: workspace.channelId, actorId: created.id });
      return created;
    });
    memberToken = member.token;
    memberHandle = member.handle;
    channel = `#${workspace.channelName}`;
    // The member is in #design and has read none of it; the owner's #vault is not theirs.
    await api("POST", "/api/channels", { name: "design", private: false, members: [member.handle] });
    await api("POST", "/api/channels", { name: "vault", private: true, members: [] });
    const design = await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent("#design")}/messages`, {
      content: "TL;DR: Ship the darker toolbar.\n\nDetails follow.",
    });
    designSeq = design.message.conv_seq;
    visible = (await api<TaskResponse>("POST", "/api/tasks", { title: "Polish the toolbar", home: channel })).task.ref;
    hidden = (await api<TaskResponse>("POST", "/api/tasks", { title: SECRET, home: "#vault" })).task.ref;
    const filler = "Text.\n\n".repeat(40);
    // "Scope" was §2 when it was cited; a section added above makes it §3.
    docRef = (
      await api<DocResponse>("POST", "/api/docs", {
        title: "Toolbar plan",
        content: `# Toolbar plan\n\n## Goals\n\n${filler}## Added later\n\n${filler}## Scope\n\nThe toolbar only, as ${visible} and [the rules][rules] say.\n\n${filler}## End\n\nDone.\n\n[rules]: https://rules.example/toolbar`,
      })
    ).doc.ref;
    secretDoc = (await api<DocResponse>("POST", "/api/docs", { title: SECRET, content: `## One\n\n${SECRET} in words.`, home: "#vault" })).doc.ref;
    await api("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, {
      content: `See ${visible}, ${hidden}, ${docRef} §2「Scope」, ${docRef} §2「Gone」, ${secretDoc} §1 and #design:${designSeq}.`,
    });
    const context = await browser.newContext({ serviceWorkers: "block" });
    await signIn(await context.newPage(), memberToken);
    signedIn = await context.storageState();
    await context.close();
  }, 60_000);

  it("shows what a member may read, nothing of what they may not, and marks nothing read", async ({ web: { api, browser, server } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: signedIn, serviceWorkers: "block" });
    const page = await context.newPage();
    const readOfDesign = async () =>
      (await api<ReadMessagesResponse>("GET", `/api/conversations/${encodeURIComponent("#design")}/messages?peek=true&limit=1`, undefined, memberToken))
        .last_read_seq;
    try {
      await page.goto(`${server.url}/#/c/${encodeURIComponent(channel.slice(1))}`);
      const card = page.locator("[data-ref-preview]");
      const hover = async (ref: string) => {
        await page.mouse.move(0, 0);
        await card.waitFor({ state: "detached" }).catch(() => undefined);
        await page.locator(`main [data-pier-ref="${ref}"]`).first().hover();
        await card.waitFor();
        return card;
      };

      expect(await (await hover(visible)).innerText()).toMatch(/To do[\s\S]*Polish the toolbar/);
      const secret = await hover(hidden);
      await expect.poll(() => secret.innerText()).toContain("Not found, or not visible to you");
      const secretSection = await hover(`${secretDoc} §1`);
      await expect.poll(() => secretSection.innerText()).toContain("Not found, or not visible to you");
      expect(await secretSection.locator("[data-ref-preview-text]").count()).toBe(0);
      expect(await page.content()).not.toContain(SECRET);

      const before = await readOfDesign();
      const message = await hover(`#design:${designSeq}`);
      await expect.poll(() => message.innerText()).toContain(`Message ${designSeq} · @`);
      expect(await message.innerText()).toContain("Ship the darker toolbar.");
      expect(await readOfDesign()).toBe(before);

      // The heading wins over the number, and the card says where it opens.
      const section = await hover(`${docRef} §2`);
      await expect.poll(() => section.innerText()).toContain("§3 Scope (written as §2)");
      // And it says what that section says (T-1724): its beginning, with its references as links, and no other section's.
      const words = section.locator("[data-ref-preview-text]");
      await words.getByText("The toolbar only, as").waitFor();
      expect(await words.locator(`[data-pier-ref="${visible}"]`).getAttribute("href")).toBe(`#/t/${visible}`);
      expect(await words.innerText()).not.toMatch(/Added later|Done\./);
      // Its address stands in another section.
      expect(await words.getByRole("link", { name: "the rules" }).getAttribute("href")).toBe("https://rules.example/toolbar");

      // Clicked, it opens beside the channel at that heading.
      await page.locator(`main [data-pier-ref="${docRef} §2"]`).first().click();
      const pane = page.getByRole("complementary", { name: `Details of ${docRef}` }).or(page.locator(`[aria-label="Details of ${docRef}"]`));
      const scope = pane.locator('[data-doc-heading="scope"]');
      await scope.waitFor();
      await expect.poll(async () => (await scope.boundingBox())?.y ?? 9_999).toBeLessThan(400);
      expect(await page.locator("[data-doc-section-note]").count()).toBe(0);

      // A heading no longer there falls back to the number, and says so where the page is.
      await page.goto(`${server.url}/#/d/${docRef}?section=%C2%A72&heading=Gone`);
      const note = page.locator("[data-doc-section-note]");
      await note.waitFor();
      expect(await note.innerText()).toContain("“Gone” is not a heading here now; showing §2 “Added later” instead.");
      expect(await note.isVisible()).toBe(true);
      const box = await note.boundingBox();
      expect(box !== null && box.y >= 0 && box.y < 800).toBe(true);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("shows the card on the first tap of a touch screen and opens the reference from it", async ({ web: { browser, server } }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, storageState: signedIn, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}/#/c/${encodeURIComponent(channel.slice(1))}`);
      const tag = page.locator(`main [data-pier-ref="${visible}"]`).first();
      await tag.tap();
      const card = page.locator(`[data-ref-preview="${visible}"]`);
      // The card says Loading… until the reference's title has come.
      await card.getByText("Polish the toolbar").waitFor();
      expect(page.url()).not.toContain(`/t/${visible}`);
      await card.getByRole("link", { name: "Open" }).tap();
      // In a channel a Task opens beside it, as a tap on the tag did before the card.
      await expect.poll(() => page.url()).toContain(`task=${visible}`);

      // A section's words fit the screen, and its Open goes to the section.
      await page.goto(`${server.url}/#/c/${encodeURIComponent(channel.slice(1))}`);
      await page.locator(`main [data-pier-ref="${docRef} §2"]`).first().tap();
      const section = page.locator(`[data-ref-preview="${docRef} §2"]`);
      await section.locator("[data-ref-preview-text]").getByText("The toolbar only, as").waitFor();
      const box = await section.boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
      expect((await page.evaluate("document.documentElement.scrollWidth")) as number).toBeLessThanOrEqual(390);
      await section.getByRole("link", { name: "Open", exact: true }).tap();
      await expect.poll(() => page.url()).toContain(`/d/${docRef}?section=`);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("asks once about the Tasks near the screen, and draws each again as it changes", async ({ web: { api, browser, server } }) => {
    const task = async (title: string) => (await api<TaskResponse>("POST", "/api/tasks", { title, home: channel })).task.ref;
    const near = [await task("One"), await task("Two"), await task("Three")];
    const far = await task("Far down");
    const missed = await task("In a request that fails");
    const next = await task("Below it");
    for (const ref of [near[1], next]) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
    const doc = (await api<DocResponse>("POST", "/api/docs", {
      title: "Plan",
      content: `# Plan\n\nPlain line.\n\nWith ${near[0]}, ${near[1]}:2, ${near[2]}, ${hidden}, D-1 and ${channel}:1 in it.\n\n${"Text.\n\n".repeat(120)}Last ${far}.`,
    })).doc.ref;
    const other = (await api<DocResponse>("POST", "/api/docs", { title: "Other", content: `With ${missed}.\n\n${"Text.\n\n".repeat(120)}Last ${next}.` })).doc.ref;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: signedIn, serviceWorkers: "block" });
    const page = await context.newPage();
    const asked: string[] = [];
    page.on("request", (request) => {
      const { pathname, searchParams } = new URL(request.url());
      const refs = searchParams.get("ref");
      if (pathname === "/api/tasks" && refs !== null) asked.push(refs);
    });
    try {
      await page.goto(`${server.url}/#/d/${doc}`);
      const mark = (ref: string) => page.locator(`main .markdown [data-pier-ref^="${ref}"] [data-ref-mark]`).first();
      await expect.poll(() => mark(near[1]!).getAttribute("data-ref-mark")).toBe("canceled");
      expect(await mark(hidden).getAttribute("data-ref-mark")).toBe("");
      // All together. A page that connects after that reads its lists once more: here only what can still change.
      expect(asked[0]!.split(",").toSorted()).toEqual([hidden, ...near].toSorted());
      for (const again of asked.slice(1)) expect(again.split(",").toSorted()).toEqual([near[0], near[2]].toSorted());
      expect(asked.length).toBeLessThanOrEqual(2);

      // The mark had its room before it was known, and a line with references is as high as one without.
      const heights = await page.locator("main .markdown p").evaluateAll((all) => all.slice(0, 2).map((line) => line.getBoundingClientRect().height));
      expect(heights[1]).toBe(heights[0]);

      await api("PATCH", `/api/tasks/${near[0]}`, { status: "canceled" });
      await expect.poll(() => mark(near[0]!).getAttribute("data-ref-mark")).toBe("canceled");
      // Only what can still change is asked about again.
      expect(asked.at(-1)).not.toContain(near[1]);
      expect(asked.at(-1)).not.toContain(hidden);

      expect(asked.join()).not.toContain(far);
      await mark(far).scrollIntoViewIfNeeded();
      await expect.poll(() => asked.at(-1)).toContain(far);
      await api("PATCH", `/api/tasks/${far}`, { status: "canceled" });
      await expect.poll(() => mark(far).getAttribute("data-ref-mark")).toBe("canceled");

      const copied = await page.evaluate(`(() => {
        const line = document.querySelectorAll("main .markdown p")[1];
        getSelection().selectAllChildren(line);
        return getSelection().toString();
      })()`);
      expect(copied).toContain(`With ${near[0]}, ${near[1]}:2, ${near[2]}, ${hidden}, D-1 and #`);

      // A request that failed is not sent again by itself, and the numbers after it are still asked about.
      await page.route((url) => url.pathname === "/api/tasks" && url.searchParams.has("ref"), (route) => route.fulfill({ status: 503, json: {} }), { times: 1 });
      await page.goto(`${server.url}/#/d/${other}`);
      await expect.poll(() => asked.at(-1)).toBe(missed);
      const sent = asked.length;
      await mark(next).scrollIntoViewIfNeeded();
      await expect.poll(() => mark(next).getAttribute("data-ref-mark")).toBe("canceled");
      expect(asked.slice(sent)).toHaveLength(1);

      // Beside an open Task the Board gives numbers a narrow column, which still has room for one of four digits.
      await page.goto(`${server.url}/#/board?task=${visible}`);
      await page.getByRole("link", { name: `Open ${visible} as a full page` }).waitFor();
      const cell = page.locator(".overview-line .overview-ref", { hasText: near[2]! });
      await cell.getByText(near[2]!).evaluate((words) => { words.lastChild!.nodeValue = "T-1234"; });
      const room = await page.locator(".overview-ref", { hasText: "T-1234" }).evaluate((box) => ({ has: box.clientWidth, needs: box.scrollWidth }));
      expect(room.needs).toBeLessThanOrEqual(room.has);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("asks for more numbers than one request holds in turn, each once, and stops", async ({ web: { api, browser, server } }) => {
    const { task } = await api<TaskResponse>("GET", `/api/tasks/${visible}`);
    const refs = Array.from({ length: 130 }, (_, at) => `T-${1001 + at}`);
    const dense = (await api<DocResponse>("POST", "/api/docs", { title: "Dense", content: refs.join(", ") })).doc.ref;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: signedIn, serviceWorkers: "block" });
    const page = await context.newPage();
    const asked: string[][] = [];
    await page.route((url) => url.pathname === "/api/tasks" && url.searchParams.has("ref"), async (route) => {
      const wanted = new URL(route.request().url()).searchParams.get("ref")!.split(",");
      asked.push(wanted);
      await route.fulfill({ json: { tasks: wanted.map((ref) => ({ ...task, ref, status: "in_progress" })) } });
    });
    try {
      await page.goto(`${server.url}/#/d/${dense}`);
      const known = page.locator('main .markdown [data-ref-mark]:not([data-ref-mark=""])');
      await expect.poll(() => known.count()).toBe(refs.length);
      // Long enough for the next request, if the page still wanted one.
      await page.waitForTimeout(500);
      expect(asked.slice(0, 2).map((batch) => batch.length)).toEqual([100, 30]);
      expect(asked.slice(0, 2).flat().toSorted()).toEqual(refs);
      // The same once more at most, when the page connected after the first time.
      expect(asked.slice(2)).toEqual(asked.length === 2 ? [] : asked.slice(0, 2));
    } finally {
      await context.close();
    }
  }, 60_000);

  it("wraps the longest names on a narrow phone, and still copies the whole reference", async ({ web: { api, browser, server } }) => {
    // Handles are at most 32 letters. One sorts before the reader's and one after, so each side of the reference is shown.
    const refs = [`dm:${"a".repeat(32)}+${memberHandle}:1234`, `dm:${memberHandle}+${"z".repeat(32)}:1234`, `#${"c".repeat(32)}:1234:56`];
    const content = refs.map((ref) => `- ${ref}`).join("\n");
    await api("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content });
    const context = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, storageState: signedIn, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}/#/c/${encodeURIComponent(channel.slice(1))}`);
      const items = page.locator(".markdown", { hasText: "z".repeat(32) }).last().locator("li");
      await expect.poll(() => items.count()).toBe(refs.length);
      const boxes = await items.evaluateAll((all) => all.map((item) => {
        const { right } = item.getBoundingClientRect();
        const lines = [...item.querySelector(".ref-stub")!.getClientRects()];
        return { lines: lines.length, past: Math.max(...lines.map((line) => line.right)) - right };
      }));
      for (const { lines, past } of boxes) {
        expect(lines).toBe(2);
        expect(past).toBeLessThanOrEqual(0);
      }
      const copied = await items.evaluateAll((all) => all.map((item) => {
        const selection = item.ownerDocument.defaultView!.getSelection()!;
        selection.selectAllChildren(item);
        return selection.toString().trim();
      }));
      expect(copied).toEqual(refs);
    } finally {
      await context.close();
    }
  }, 60_000);
});
