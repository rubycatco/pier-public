/**
 * A Task that waits on the reader, answered under the line of a Doc that names it (T-1725), in WebKit: only the request
 * that was opened can be answered, and no second tap reaches another one.
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { DocContentResponse, DocResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { askBeside } from "./web/askBeside.ts";
import { tag } from "./web/docUnder.ts";
import { describeWeb, webTest as it, type WebApi } from "./web/harness.ts";
import { buildSolidPng } from "./web/png.ts";
import { answersSlowly, pressOnce, tapAt } from "./web/pressOnce.ts";

const under = (page: Page, ref: string) => page.locator(`[data-under-task="${ref}"]`);
/** The stub as it is while its Task waits on the reader. */
const red = (page: Page, ref: string) => tag(page, ref).and(page.locator(":has([data-ref-mark=you])"));

const approveOf = (request: string) => `[data-request-card="${request}"] [data-send-decision]`;

/** A Doc that names Tasks of an agent, which can ask the owner something. */
async function world(api: WebApi, { agent, owner }: { agent: { handle: string; token: string }; owner: { handle: string } }, titles: readonly string[]) {
  const refs: string[] = [];
  for (const title of titles) refs.push((await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle })).task.ref);
  const content = refs.map((ref, index) => `Step ${index + 1} is ${ref} now.`).join("\n\n");
  const doc = (await api<DocResponse>("POST", "/api/docs", { title: "Steps", content })).doc.ref;
  const go = (ref: string) => api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
  const task = async (ref: string) => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task;
  const ask = async (ref: string, note: string, more: object = {}) => {
    await go(ref);
    await api("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: note, ...more }, agent.token);
    return (await task(ref)).waiting_event_id!;
  };
  return { refs, doc, ask, go, task };
}

const paragraph = (n: number) => `Paragraph ${n} stands above.`;

type Button = readonly [ref: string, name: string];
/**
 * Two quick taps in one place, on the button that is there and on the one that has come there by the second. A touch
 * screen gives both a `detail` of 1. Sent from inside the page: between two calls from here, half a second can go by.
 */
const tapTwice = (page: Page, first: Button, second: Button) => page.locator("body").evaluate(async (body, taps) => {
  const { MouseEvent } = body.ownerDocument.defaultView!;
  for (const [ref, name] of taps) {
    const button = [...body.querySelectorAll(`[data-under-task="${ref}"] button`)].find((each) => each.textContent === name);
    if (button === undefined) throw new Error(`No ${name} under ${ref}`);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, button: 0, clientX: 200, clientY: 300 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, [first, second]);

describeWeb("A Task that waits, answered under its line in a Doc (T-1725)", () => {
  it("answers the request that was opened, and leaves every other Task a link", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { refs: [asks, works], doc, ask, go, task } = await world(api, workspace, ["Ship it", "Write it"]);
    await ask(asks!, "May I ship v2?\n\nIt has the new parser.");
    await go(works!);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const sent: { waiting_event_id?: string }[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes(`/api/tasks/${asks}/`)) sent.push(request.postDataJSON());
    });
    try {
      await signIn(page);
      const here = `${server.url}/#/d/${doc}`;
      await page.goto(here);
      await red(page, asks!).click();
      const panel = under(page, asks!);
      await panel.getByText("It has the new parser.").waitFor();
      expect(await panel.getByText("Ship it").count()).toBe(1);
      expect(await panel.locator("[data-you-dot]").count()).toBe(1);
      expect(page.url()).toBe(here);
      await tag(page, asks!).click();
      await expect.poll(() => panel.count()).toBe(0);

      // Put off, or answered elsewhere, it has no button left. What was written is there when it is opened again.
      await tag(page, asks!).click();
      await panel.getByRole("button", { name: "Decline…" }).click();
      await panel.getByRole("textbox").fill("Not on a Friday");
      await tag(page, asks!).click();
      await tag(page, asks!).click();
      await panel.getByRole("button", { name: "Continue reply" }).waitFor();
      expect(await panel.getByText("May I ship v2?").count()).toBe(1);
      expect(await panel.getByRole("textbox").count()).toBe(0);
      // The form comes up under the finger: the second of two taps sends nothing.
      await tapTwice(page, [asks!, "Continue reply"], [asks!, "Decline"]);
      expect(await panel.getByRole("textbox").inputValue()).toBe("Not on a Friday");
      await panel.getByRole("button", { name: "Not yet" }).click();
      expect(sent).toEqual([]);

      // Asked anew in the same words, it is another request: its button waits until the reader has asked to see it.
      const second = await ask(asks!, "May I ship v2?\n\nIt has the new parser.");
      await panel.getByText("asks something else now").waitFor();
      expect(await panel.getByRole("button", { name: /Approve|Decline/ }).count()).toBe(0);
      // Its Approve comes up at once: the second of two taps on Show does not press it.
      await tapTwice(page, [asks!, "Show the new request"], [asks!, "Approve"]);
      await page.waitForTimeout(600);
      expect(sent).toEqual([]);
      expect((await task(asks!)).waiting_event_id).toBe(second);
      await panel.getByRole("button", { name: "Approve", exact: true }).waitFor();
      expect(await panel.getByRole("textbox").count()).toBe(0);

      // The server refuses an answer to a request the page has not heard is over, and nothing is sent again.
      let hold = true;
      const old = await task(asks!);
      await page.route(`**/api/tasks/${asks}`, (route) => (hold ? route.fulfill({ json: { task: old } }) : route.continue()));
      const third = await ask(asks!, "May I ship v3?");
      await page.waitForTimeout(600);
      await panel.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByText(`${asks} was not changed`).first().waitFor();
      expect(sent.map((each) => each.waiting_event_id)).toEqual([second]);
      expect((await task(asks!)).waiting_event_id).toBe(third);
      hold = false;
      await go(works!);
      await api("PATCH", `/api/tasks/${works}`, { title: "Write it all" });
      await panel.getByRole("button", { name: "Show the new request" }).click();
      await panel.getByText("May I ship v3?").waitFor();
      await page.waitForTimeout(600);
      await panel.getByRole("button", { name: "Approve", exact: true }).click();
      await expect.poll(() => panel.count()).toBe(0);
      expect((await task(asks!)).status).toBe("in_progress");
      expect(sent.map((each) => each.waiting_event_id)).toEqual([second, third]);
      await expect.poll(() => red(page, asks!).count()).toBe(0);
      expect(page.url()).toBe(here);

      // A Task that waits on nobody opens as it did.
      await tag(page, works!).click();
      await page.locator(`section[aria-label="Task ${works}"]`).waitFor();
      expect(await page.locator("[data-under-task]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("has a card for each thing the Task asks, and sends nothing from one that has just moved up", async ({ web }) => {
    const { api, browser, server, signIn, workspace } = web;
    const { owner } = workspace;
    const { refs: [ref], doc, ask, task } = await world(api, workspace, ["Ship the importer"]);
    const reader = await ask(ref!, "Merge the reader?");
    const beside = async (note: string) => (await askBeside(web, await task(ref!), { of: owner, on: "approval", note })).asks!.at(-1)!.waiting_event_id!;
    const writer = await beside("Merge the writer?");
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith(`/${ref}/approve`)) sent.push(request.postDataJSON());
    });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc}`);
      await red(page, ref!).click();
      const panel = under(page, ref!);
      const cards = panel.locator("[data-request-card]");
      const ids = () => cards.evaluateAll((all) => all.map((card) => card.getAttribute("data-request-card")));
      await expect.poll(ids).toEqual([reader, writer]);

      // Asked while they are open: it comes in only when the reader asks to see it.
      const docs = await beside("Merge the docs?");
      await api("PATCH", `/api/tasks/${ref}`, { title: "Ship the importer today" });
      await panel.getByText("asks something else too.").waitFor();
      expect(await ids()).toEqual([reader, writer]);
      await panel.getByRole("button", { name: "Show the new request" }).click();
      await expect.poll(ids).toEqual([reader, writer, docs]);
      await panel.locator(`[data-request-card="${docs}"]`).getByRole("button", { name: "Decline…" }).click();
      const note = panel.getByRole("textbox");
      await note.fill("Not yet written");

      // Answered slowly: the next card comes up long after the click.
      await page.waitForTimeout(600);
      await answersSlowly(page, "**/approve");
      const early = pressOnce(page, `!document.querySelector('[data-request-card="${reader}"]')`, approveOf(writer));
      await page.locator(approveOf(reader)).click();
      expect(await early).toBe(false);
      expect(await ids()).toEqual([writer, docs]);
      await page.waitForTimeout(600);
      await page.locator(approveOf(writer)).click();
      await expect.poll(ids).toEqual([docs]);
      expect(sent).toEqual([{ waiting_event_id: reader }, { waiting_event_id: writer }]);
      expect(await note.inputValue()).toBe("Not yet written");

      await page.waitForTimeout(600);
      await panel.getByRole("button", { name: "Decline", exact: true }).click();
      await expect.poll(() => panel.count()).toBe(0);
      expect((await task(ref!)).status).toBe("in_progress");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("sends nothing from a request that has moved up because the one above it went with its line, or was answered late", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { refs: [late, cut, last], doc, ask, task } = await world(api, workspace, ["First", "Second", "Third"]);
    const first = await ask(late!, "Merge the reader?");
    const second = await ask(cut!, "Merge the writer?");
    const third = await ask(last!, "Merge the docs?");
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/approve")) sent.push(request.postDataJSON());
    });
    /** Whether a click on `Approve` of `request` goes through the moment the panel of the Task above it is gone. */
    const pressAfter = (gone: string, request: string) => pressOnce(page, `!document.querySelector('[data-under-task="${gone}"]')`, approveOf(request));
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc}`);
      for (const ref of [late!, cut!, last!]) {
        await red(page, ref).click();
        await under(page, ref).locator("[data-send-decision]").waitFor();
      }
      // The server has the answer long before the page hears that it does.
      const answer = Promise.withResolvers<void>();
      await page.route(`**/${late}/approve`, async (route) => {
        const response = await route.fetch();
        await answer.promise;
        await route.fulfill({ response });
      });
      await page.waitForTimeout(600);
      await page.locator(approveOf(first)).click();
      await under(page, late!).getByText("Sending your reply…").waitFor();
      await page.waitForTimeout(600);
      const afterLate = pressAfter(late!, second);
      answer.resolve();
      expect(await afterLate).toBe(false);

      await page.waitForTimeout(600);
      const afterCut = pressAfter(cut!, third);
      const { doc: { version }, content } = await api<DocContentResponse>("GET", `/api/docs/${doc}`);
      await api("PUT", `/api/docs/${doc}/content`, { base_version: version, content: content.split("\n\n").filter((line) => !line.includes(`${cut} `)).join("\n\n") });
      expect(await afterCut).toBe(false);
      expect(sent).toEqual([{ waiting_event_id: first }]);

      await page.waitForTimeout(600);
      await page.locator(approveOf(third)).click();
      await expect.poll(() => under(page, last!).count()).toBe(0);
      expect(sent).toEqual([{ waiting_event_id: first }, { waiting_event_id: third }]);
      expect((await task(cut!)).status).toBe("waiting");
    } finally {
      await context.close();
    }
  }, 60_000);

  for (const [device, options] of Object.entries({ desktop: { viewport: { width: 1280, height: 900 } }, phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } })) {
    it(`goes by what moved on the screen at the end of a long Doc (${device})`, async ({ web }) => {
      const { api, browser, server, signIn, workspace } = web;
      const { refs: [ref], doc, ask, task } = await world(api, workspace, ["Ship the importer"]);
      const above = await ask(ref!, "Merge the reader?");
      const beside = async (note: string) => (await askBeside(web, await task(ref!), { of: workspace.owner, on: "approval", note })).asks!.at(-1)!.waiting_event_id!;
      const stays = await beside("Merge the writer?");
      const last = await beside("Merge the docs?");
      const { doc: { version }, content } = await api<DocContentResponse>("GET", `/api/docs/${doc}`);
      await api("PUT", `/api/docs/${doc}/content`, { base_version: version, content: `${Array.from({ length: 40 }, (_, n) => `${paragraph(n)}\n\n`).join("")}${content}` });
      const context = await browser.newContext({ ...options, serviceWorkers: "block" });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent: unknown[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/approve")) sent.push(request.postDataJSON());
      });
      const top = async () => (await page.locator(approveOf(stays)).boundingBox())!.y;
      const pressAfter = (gone: string) => pressOnce(page, `!document.querySelector('[data-request-card="${gone}"]')`, approveOf(stays));
      try {
        await signIn(page);
        await page.goto(`${server.url}/#/d/${doc}`);
        await tag(page, ref!).scrollIntoViewIfNeeded();
        await red(page, ref!).click();
        await page.locator(approveOf(last)).waitFor();
        // Where Chrome holds the text in place by itself, a click on what it brought up goes through. WebKit, which runs here, does not show it.
        expect(await page.locator(".doc-reader, [data-doc-article]").evaluateAll((all) => all.map((each) => each.ownerDocument.defaultView!.getComputedStyle(each).getPropertyValue("overflow-anchor")))).toEqual(["none", "none"]);

        if (device === "desktop") {
          // The line being written stays where it is on the screen: the page scrolls, by as much as it brings this one up.
          await page.locator(approveOf(above)).evaluate((button) => button.scrollIntoView({ block: "center" }));
          await page.locator(".doc-prose > .markdown > p", { hasText: paragraph(37) }).click({ position: { x: 24, y: 12 } });
          const line = page.locator(".cm-content");
          await expect.poll(() => line.innerText()).toBe(paragraph(37));
          await page.keyboard.press("End");
          await page.keyboard.insertText(" Mine.");
          await expect.poll(() => line.innerText()).toContain("Mine.");
          await page.waitForTimeout(600);
          const { x, y, height } = (await page.locator(approveOf(above)).boundingBox())!;
          const comesUp = `document.querySelector('${approveOf(above)}').getBoundingClientRect().top`;
          const written = tapAt(page, `${comesUp} < ${y - 20}`, { x: x + 10, y: y - 36 + height / 2 });
          await api("POST", `/api/docs/${doc}/edits`, { edits: [
            { old_text: paragraph(3), new_text: `${paragraph(3)}\n\nOne more.` }, { old_text: `${paragraph(39)}\n\n`, new_text: "" },
          ] }, workspace.agent.token);
          expect(await written).toEqual({ request: above, button: "Approve", through: false });
          await page.keyboard.press("ControlOrMeta+z");
          await page.keyboard.press("Escape");
        }

        await page.evaluate(`for (const each of document.querySelectorAll(".doc-reader, [data-doc-article]")) each.scrollTop = each.scrollHeight`);
        await page.waitForTimeout(600);

        // The end of the text comes up, so the page scrolls back by itself and brings this one down to where the last was.
        const before = await top();
        const lastGone = pressAfter(last);
        await api("POST", `/api/tasks/${ref}/approve`, { waiting_event_id: last });
        expect(await lastGone).toBe(false);
        const after = await top();
        expect(after - before).toBeGreaterThan(50);

        // What goes above it here leaves it where it is on the screen, so it can be pressed at once.
        await page.waitForTimeout(600);
        const firstGone = pressAfter(above);
        await api("POST", `/api/tasks/${ref}/approve`, { waiting_event_id: above });
        expect(await firstGone).toBe(true);
        await expect.poll(async () => (await task(ref!)).status).toBe("in_progress");
        expect(sent).toEqual([{ waiting_event_id: stays }]);
      } finally {
        await context.close();
      }
    }, 60_000);
  }

  it("sends nothing from a button that has only just come, or that a late picture or a wider page has moved", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { refs: [ref], doc, ask, task } = await world(api, workspace, ["Ship the reader"]);
    const upload = await fetch(`${server.url}/api/attachments?to=${ref}&name=preview.png`, {
      method: "POST", headers: { authorization: `Bearer ${workspace.agent.token}`, "content-type": "image/png" }, body: new Uint8Array(buildSolidPng(320, 240)),
    });
    const { attachment: { markdown } } = await upload.json() as { attachment: { markdown: string } };
    const id = await ask(ref!, `Merge the reader?\n\n${markdown}`, { waiting_options: [{ text: "Merge", decision: "approved" }, { text: "Hold", decision: "declined" }] });
    const write = async (headings: readonly string[]) => {
      const { doc: { version } } = await api<DocContentResponse>("GET", `/api/docs/${doc}`);
      await api("PUT", `/api/docs/${doc}/content`, { base_version: version, content: [`Step 1 is ${ref} now.`, ...headings.map((each) => `## ${each}\n\nMore of it.`)].join("\n\n") });
    };
    await write(["Scope", "Rollback", "Notes"]);
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (/\/(approve|decline)$/.test(request.url())) sent.push(request.postDataJSON());
    });
    const merge = `[data-request-card="${id}"] [data-waiting-option="approved"]`;
    const at = async () => (await page.locator(merge).boundingBox())!;
    const picture = Promise.withResolvers<void>();
    try {
      await signIn(page);
      await page.route("**/api/attachments/**", async (route) => {
        await picture.promise;
        await route.continue();
      });
      await page.goto(`${server.url}/#/d/${doc}`);
      await page.locator(".doc-toc-side").waitFor();
      await red(page, ref!).waitFor();
      const come = pressOnce(page, `document.querySelector('${merge}')`, merge);
      await red(page, ref!).click();
      expect(await come).toBe(false);

      await page.waitForTimeout(600);
      const before = await at();
      const lower = pressOnce(page, `document.querySelector('${merge}').getBoundingClientRect().top > ${before.y + 80}`, merge);
      picture.resolve();
      expect(await lower).toBe(false);

      // With fewer headings the list of them at the side goes, and the text takes its room.
      await page.waitForTimeout(600);
      const aside = pressOnce(page, `!document.querySelector(".doc-toc-side")`, merge);
      // A key that opens nothing does not make it the reader's doing.
      await page.locator(merge).focus();
      await page.keyboard.press("Tab");
      await write(["Scope", "Rollback"]);
      expect(await aside).toBe(false);
      expect(Math.abs((await at()).x - before.x)).toBeGreaterThan(50);
      expect(sent).toEqual([]);

      await page.waitForTimeout(600);
      await page.locator(merge).click();
      await expect.poll(async () => (await task(ref!)).status).toBe("in_progress");
      expect(sent).toEqual([{ waiting_event_id: id, note: "Merge" }]);
    } finally {
      picture.resolve();
      await context.close();
    }
  }, 60_000);

  it("on a phone opens with one tap, and a second tap never answers the next request", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { refs: [one, two, long], doc, ask, go, task } = await world(api, workspace, ["First", "Second", "Third"]);
    await ask(one!, "May I delete the old files?");
    await ask(two!, "May I send the mail?");
    await ask(long!, `Which name? ${"A long line of the request. ".repeat(8)}`, { waiting_on: "answer", waiting_options: [{ text: "Harbour" }, { text: "Pier" }] });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/d/${doc}`);
      const approve = (ref: string) => under(page, ref).getByRole("button", { name: "Approve", exact: true });
      for (const ref of [one!, two!]) {
        await red(page, ref).tap();
        await approve(ref).waitFor();
      }
      // Opening the second moved things: until its button has stood still for a moment, the first tap sends nothing either.
      await page.waitForTimeout(600);
      await tapTwice(page, [one!, "Approve"], [two!, "Approve"]);
      await expect.poll(() => under(page, one!).count()).toBe(0);
      expect((await task(one!)).status).toBe("in_progress");
      expect((await task(two!)).status).toBe("waiting");
      await page.waitForTimeout(600);
      await approve(two!).tap();
      await expect.poll(() => under(page, two!).count()).toBe(0);
      expect((await task(two!)).status).toBe("in_progress");

      await red(page, long!).tap();
      await under(page, long!).getByRole("button", { name: "Pier" }).waitFor();
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
      expect(await under(page, long!).evaluate((panel) => panel.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
      await go(long!);
      await under(page, long!).getByText("This request no longer waits on you.").waitFor();
      expect(await under(page, long!).getByRole("button").allTextContents()).toEqual([""]);
    } finally {
      await context.close();
    }
  }, 60_000);
});
