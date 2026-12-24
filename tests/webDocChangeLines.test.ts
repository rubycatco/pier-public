/**
 * The Docs an agent changed, where it says so (T-1723), through the real server: while it is at it, above the box to write
 * in; under its reply, one line for each Doc, opened in its place to what changed; and on its Task.
 */

import type { Locator, Page, Request } from "playwright";
import { expect } from "vitest";

import { runs } from "../packages/server/src/db/schema.ts";
import { createActor, insertTask, startRun } from "../packages/server/src/db/testing.ts";
import { RUN_ID_HEADER, type DocResponse, type MessageDto, type RunsResponse, type SendMessageResponse } from "../packages/shared/src/protocol/index.ts";
import type { WebStack } from "./web/stack.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const PHONE = { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } as const;
const DESKTOP = { viewport: { width: 1280, height: 800 } } as const;
const STRIP = "[data-editing-strip]";

const paragraphs = Array.from({ length: 5 }, (_, index) => `Quiet paragraph ${index + 1}.`).join("\n\n");
const sections = ["Timing", "Checks", "People", "Rollback", "Afterwards"];
const plan = `${sections.map((name) => `## ${name}\n\n${name} is on Monday.\n\n${paragraphs}`).join("\n\n")}\n`;
/** A message that takes a good part of a phone's screen. */
const tall = Array.from({ length: 14 }, (_, index) => `Line ${index + 1}`).join("\n");

const messagesOf = (target: string) => `/api/conversations/${encodeURIComponent(target)}/messages`;

/** What the agent does in one of its Runs, as `pier` does it there. */
function worker({ server, workspace }: WebStack, runId: string) {
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await fetch(`${server.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${workspace.runnerToken}`, [RUN_ID_HEADER]: runId, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`POST ${path} failed (${response.status}): ${await response.text()}`);
    return (await response.json()) as T;
  };
  return {
    make: async (title: string, content: string) => (await call<DocResponse>("/api/docs", { title, content, home: null })).doc.ref,
    change: (ref: string, old_text: string, new_text: string) => call(`/api/docs/${ref}/edits`, { edits: [{ old_text, new_text }] }),
    say: async (target: string, content: string) => (await call<SendMessageResponse>(messagesOf(target), { content, force: true })).message,
  };
}

/** An agent has one Run outside its Tasks: the case before left its own. */
async function workIn(web: WebStack, targetConversationId: string) {
  const { db } = web.database;
  await db.update(runs).set({ status: "stopped", endedAt: new Date() });
  return worker(web, (await db.transaction((tx) => startRun(tx, web.workspace, { targetConversationId }))).id);
}

/** The agent at work in the thread under a new topic. */
async function inThread(web: WebStack) {
  const { api, workspace } = web;
  const channel = `#${workspace.channelName}`;
  const topic = (await api<SendMessageResponse>("POST", messagesOf(channel), { content: "Bring the plan up to date." })).message;
  const target = `${channel}:${topic.conv_seq}`;
  const first = (await api<SendMessageResponse>("POST", messagesOf(target), { content: "Take your time." })).message;
  return { target, hash: `#/c/${workspace.channelName}:${topic.conv_seq}`, agent: await workIn(web, first.conversation_id) };
}

const newDoc = async ({ api }: WebStack, title: string, content = plan) => (await api<DocResponse>("POST", "/api/docs", { title, content })).doc.ref;
const lineOf = (page: Page, ref: string) => page.locator("[data-doc-change-lines] > *", { hasText: ref });
const listed = (page: Page) => page.getByRole("group", { name: "Docs this Task changed" });
/** The earlier versions the page read. */
function versionsRead(page: Page): string[] {
  const read: string[] = [];
  page.on("request", (request: Request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("version")) read.push(`${url.pathname.split("/").at(-1)} v${url.searchParams.get("version")}`);
  });
  return read;
}
const inView = async (page: Page, target: Locator) => {
  const box = await target.boundingBox();
  return box !== null && box.y >= 0 && box.y + box.height <= page.viewportSize()!.height;
};

describeWeb("Docs an agent changed, where it says so", () => {
  it("shows them being edited, then under the reply, opened in place", async ({ web }) => {
    const doc = await newDoc(web, "Release plan");
    const { target, hash, agent } = await inThread(web);
    const context = await web.browser.newContext({ ...PHONE, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const read = versionsRead(page);
      await web.signIn(page);
      await page.goto(`${web.server.url}/${hash}`);
      await page.getByText("Take your time.", { exact: true }).waitFor();

      for (const section of sections) await agent.change(doc, `${section} is on Monday.`, `${section} is on Friday.`);
      const strip = page.locator(STRIP).last();
      await expect.poll(() => strip.textContent()).toContain(`Editing${doc}`);
      const made = await agent.make("Checklist", "One.\n\nTwo.\n");
      await expect.poll(() => strip.textContent()).toContain(made);

      await web.api("POST", messagesOf(target), { content: tall });
      await agent.say(target, "Done: everything moved to Friday.");
      const line = lineOf(page, doc);
      await line.waitFor();
      expect(await line.textContent()).toBe(`${doc}Release planv1 → v6+5 −5`);
      expect(await page.locator(STRIP).count()).toBe(0);
      // One made here has nothing to compare with: it leads to the Doc.
      expect(await lineOf(page, made).textContent()).toBe(`${made}ChecklistNew`);
      expect(await lineOf(page, made).getAttribute("href")).toBe(`#/d/${made}`);
      expect(read).toEqual([]);

      // It opens under the line, which stays on screen though it was at the end of the thread.
      const button = line.getByRole("button", { name: doc });
      await button.tap();
      const hunks = line.locator("[data-doc-change]");
      await expect.poll(() => hunks.count()).toBe(3);
      expect(read.toSorted()).toEqual([`${doc} v1`, `${doc} v6`]);
      expect(await inView(page, button)).toBe(true);
      expect(await inView(page, hunks.first())).toBe(true);
      expect(await hunks.first().locator("del").allTextContents()).toEqual(["Monday"]);
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(true);
      await line.getByRole("button", { name: "Show 2 more changes" }).tap();
      await expect.poll(() => hunks.count()).toBe(5);
      await button.tap();
      await expect.poll(() => line.locator("[data-doc-compare]").count()).toBe(0);
      // The line stands low on the screen, with more under it than fits there.
      await web.api("POST", messagesOf(target), { content: `${tall}\nThe last line` });
      await page.getByText("The last line").waitFor();
      await line.evaluate((element) => {
        const scroller = element.closest("[data-message-scroller]")!;
        scroller.scrollBy(0, element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * 0.6);
      });
      await button.tap();
      await expect.poll(() => hunks.count()).toBe(3);
      expect(read).toHaveLength(2);
      // The button that leads back to the end floats over the list: what stands last in the comparison is clear of it.
      const jump = (await page.getByRole("button", { name: "Jump to the newest" }).boundingBox())!;
      const last = (await line.getByRole("link", { name: `Open ${doc}` }).boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(jump.y);
      expect(await inView(page, button)).toBe(true);

      // The Doc went on since, and the section has another name: the page goes by the passage's place, and says so.
      await web.api("POST", `/api/docs/${doc}/edits`, { edits: [{ old_text: "## Checks", new_text: "## What we check" }] });
      await hunks.nth(1).getByRole("link", { name: "Show in text" }).tap();
      await page.getByText("“Checks” is not a heading here now; showing §2 “What we check” instead.").waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("compares each stretch on its own when someone else changed the Doc in between, and says when one cannot be read", async ({ web }) => {
    const doc = await newDoc(web, "Shared plan");
    const { target, hash, agent } = await inThread(web);
    await agent.change(doc, "Timing is on Monday.", "Timing is on Friday.");
    await web.api("POST", `/api/docs/${doc}/edits`, { edits: [{ old_text: "Checks is on Monday.", new_text: "Checks is on Sunday." }] });
    await agent.change(doc, "People is on Monday.", "People is on Friday.");
    await agent.say(target, "Moved.");
    const context = await web.browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const read = versionsRead(page);
      let failing = true;
      await page.route((url) => url.searchParams.get("version") === "2", (route) =>
        failing ? route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "Try later." } } }) : route.continue());
      await web.signIn(page);
      await page.goto(`${web.server.url}/${hash}`);
      const line = lineOf(page, doc);
      await line.waitFor();
      expect(await line.textContent()).toContain("v1 → v2, v3 → v4+2 −2");
      await line.getByRole("button", { name: doc }).click();
      await line.getByText("Could not load v2: Try later.").waitFor();
      expect(new Set(read)).toEqual(new Set([`${doc} v1`, `${doc} v2`]));
      failing = false;
      await line.getByRole("button", { name: "Try again" }).click();
      await expect.poll(() => line.locator("ins").allTextContents()).toEqual(["Friday"]);

      await line.getByRole("button", { name: "v3 → v4", exact: true }).click();
      await expect.poll(() => line.locator("[data-doc-change]").count()).toBe(2);
      expect(await line.textContent()).not.toContain("Sunday");
    } finally {
      await context.close();
    }
  }, 90_000);

  it("shows them in a channel on a phone: whole however long the numbers, under a folded message, and in the thread of one", async ({ web }) => {
    const { api, workspace } = web;
    const channel = `#${workspace.channelName}`;
    const [report, moved, history] = [await newDoc(web, "Report"), await newDoc(web, "Plan of a thread"), await newDoc(web, "Plan with a long history")];
    const agent = await workIn(web, workspace.channelId);
    await agent.change(report, "Timing is on Monday.", "Timing is on Friday.");
    await agent.say(channel, `TL;DR: the report is there.\n\n${Array.from({ length: 40 }, (_, index) => `Point ${index + 1} of the report.`).join("\n\n")}`);
    for (const section of sections.slice(0, 3)) await agent.change(moved, `${section} is on Monday.`, `${section} is on Friday.`);
    const thread = `${channel}:${(await agent.say(channel, "Moved.")).conv_seq}`;
    // All of the thread fits on the screen until its comparison is open: opening it scrolls nothing.
    await api("POST", messagesOf(thread), { content: tall });
    await agent.change(history, "Timing is on Monday.", "Timing is on Friday.");
    await agent.say(channel, "Once more.");
    await agent.change(history, "Checks is on Monday.", "Checks is on Friday.");
    const context = await web.browser.newContext({ ...PHONE, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      // Numbers that take a hundred versions and Docs to get to.
      const long = { spans: [{ from: 101, to: 102 }, { from: 103, to: 104 }], added: 123, removed: 45 };
      await page.route((url) => url.pathname.endsWith("/messages"), async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as { messages: MessageDto[] };
        const messages = body.messages.map((message) => ({
          ...message,
          ...(message.doc_changes && { doc_changes: message.doc_changes.map((change) => (change.doc_ref === history ? { ...change, ...long } : change)) }),
        }));
        await route.fulfill({ response, json: { ...body, messages } });
      });
      await page.route("**/api/runs", async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as RunsResponse;
        const editing = Array.from({ length: 6 }, (_, index) => ({ doc_ref: `D-${270 + index}`, title: `Doc ${index}` }));
        await route.fulfill({ response, json: { ...body, runs: body.runs.map((run) => (run.editing ? { ...run, editing } : run)) } });
      });
      await web.signIn(page);
      const hash = `#/c/${workspace.channelName}`;
      await page.goto(`${web.server.url}/${hash}`);

      // The versions go under the title they would leave no room for, and the Docs being edited wrap.
      const title = lineOf(page, history).getByText("Plan with a long history");
      await title.waitFor();
      expect((await title.boundingBox())!.width).toBeGreaterThan(120);
      const versions = lineOf(page, history).getByText("v101 → v102, v103 → v104");
      expect((await versions.boundingBox())!.y).toBeGreaterThan((await title.boundingBox())!.y + 10);
      const links = page.locator(STRIP).last().getByRole("link");
      await expect.poll(() => links.count()).toBe(6);
      for (const link of await links.all()) {
        const box = (await link.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport.width);
      }

      // The line is there though its message is folded, and a tap on what changed does not open the thread.
      await expect.poll(() => page.locator('[data-message-body-tldr="folded"]').count()).toBe(1);
      await lineOf(page, report).getByRole("button", { name: report }).tap();
      await lineOf(page, report).locator("ins").tap();
      await page.waitForTimeout(300);
      expect(new URL(page.url()).hash).toBe(hash);

      // The words of a message still open it. Its thread has the line too, and what is open there stays when a reply arrives.
      await page.getByText("Moved.", { exact: true }).tap();
      const line = page.locator('section[aria-label^="Thread under"] [data-doc-change-lines] > *', { hasText: moved });
      const button = line.getByRole("button", { name: moved });
      await button.tap();
      await expect.poll(() => line.locator("ins").count()).toBe(3);
      const before = (await button.boundingBox())!.y;
      await agent.say(thread, "One more thing.");
      await page.getByText("One more thing.", { exact: true }).waitFor();
      await page.waitForTimeout(300);
      expect((await button.boundingBox())!.y).toBeCloseTo(before, 0);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("lists them on the Task as they change, and leads who may not read earlier versions to the Doc", async ({ web }) => {
    const { database, workspace } = web;
    const doc = await newDoc(web, "Task plan");
    const reader = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const task = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { status: "in_progress", assigneeId: workspace.agentId, homeId: workspace.channelId }));
    const run = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: task.workroomId, taskId: task.id }));
    const agent = worker(web, run.id);
    const context = await web.browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    const theirs = await web.browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await web.signIn(page);
      await page.goto(`${web.server.url}/#/t/T-${task.number}`);
      await page.locator("[data-task-overview]").waitFor();
      expect(await listed(page).count()).toBe(0);
      // Not said yet: the Task lists it all the same, and again as it goes on.
      await agent.change(doc, "Timing is on Monday.", "Timing is on Friday.");
      await expect.poll(() => listed(page).textContent()).toBe(`${doc}Task planv1 → v2`);
      await agent.change(doc, "Checks is on Monday.", "Checks is on Friday.");
      await expect.poll(() => listed(page).textContent()).toBe(`${doc}Task planv1 → v3`);
      await listed(page).getByRole("button", { name: doc }).click();
      await expect.poll(() => listed(page).locator("ins").allTextContents()).toEqual(["Friday", "Friday"]);

      const their = await theirs.newPage();
      const read = versionsRead(their);
      await web.signIn(their, reader.token);
      await their.goto(`${web.server.url}/#/t/T-${task.number}`);
      await listed(their).getByRole("link", { name: doc }).click();
      await their.getByText("Checks is on Friday.").waitFor();
      expect(read).toEqual([]);
    } finally {
      await context.close();
      await theirs.close();
    }
  }, 90_000);
});
