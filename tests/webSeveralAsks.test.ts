import { expect } from "vitest";
import type { Locator, Page } from "playwright";

import { createActor } from "../packages/server/src/db/testing.ts";
import type { TaskAskDto, TaskDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { askBeside } from "./web/askBeside.ts";
import { describeWeb, webTests } from "./web/harness.ts";
import { answersSlowly, pressOnce } from "./web/pressOnce.ts";
import type { WebStack } from "./web/stack.ts";

/** Where to save pictures of the phone with its keyboard open; none unless asked. */
const SHOTS = process.env["ASKS_SHOT_DIR"];

// Counts all that waits on the reader.
const it = webTests({ ownPier: true });

const MERGE = [{ text: "Merge", decision: "approved" }, { text: "Hold", decision: "declined" }] as const;
const KEYBOARD_TOP = 500;
const pr = (n: number) => `Merge PR #${n} (https://github.com/example/export_jobs/pull/${n})?`;

/** A Task of the reader's agent that asks `first`, with nothing else waiting on them: a test before may have left its own. */
async function asking({ api, workspace: { agent, owner } }: WebStack, first: Record<string, unknown>): Promise<TaskDto> {
  const { tasks: before } = await api<{ tasks: readonly TaskDto[] }>("GET", "/api/tasks?waiting_for=me&limit=100");
  for (const { ref } of before) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
  const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Ship the importer", assignee: agent.handle });
  await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
  return (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_for: owner.handle, ...first }, agent.token)).task;
}
const idOf = (ask: TaskAskDto | undefined): string => ask!.waiting_event_id!;
const mergeOf = (ask: TaskAskDto | undefined) => `[data-request-card="${idOf(ask)}"] [data-waiting-option="approved"]`;
const cardOf = (within: Page | Locator, ask: TaskAskDto | undefined) => within.locator(`[data-request-card="${idOf(ask)}"]`);
/** What the page sends when it answers or decides, in order. */
function sentBy(page: Page): { readonly to: string; readonly body: unknown }[] {
  const sent: { readonly to: string; readonly body: unknown }[] = [];
  page.on("request", (request) => {
    const to = /\/(answer|approve|decline)$/.exec(request.url())?.[1];
    if (to !== undefined) sent.push({ to, body: request.postDataJSON() });
  });
  return sent;
}
const long = (lead: string) => `${lead}\n\n${Array.from({ length: 12 }, (_, n) => `Point ${n + 1}: what this choice changes, told in a line that wraps on a phone.`).join("\n\n")}`;
/** Whether it is whole in what a phone's keyboard leaves of the window. */
async function aboveKeyboard(what: Locator): Promise<boolean> {
  const box = (await what.boundingBox())!;
  return box.y >= 0 && box.y + box.height <= KEYBOARD_TOP;
}

describeWeb("A Task that asks several things (T-1155)", () => {
  it("leaves each card, its buttons and what is written in it as they were when another is answered", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, database, server, signIn, workspace: { owner, runnerId } } = web;
    const bob = await database.db.transaction((tx) => createActor(tx, "agent", { runtime: "claude", defaultRunnerId: runnerId }));
    let task = await asking(web, { waiting_on: "approval", waiting_note: "Merge the importer?" });
    task = await askBeside(web, task, { of: owner, on: "answer", note: "Which port should it use?" });
    task = await askBeside(web, task, { of: bob, on: "answer", note: "Which schema?" });
    const [merge, port, schema] = task.asks!;
    const path = `/api/tasks/${task.ref}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await cardOf(page, port).waitFor();
      expect(await page.locator(`[data-task-waiting="${task.ref}"]`).count()).toBe(3);
      expect(await cardOf(page, schema).getByRole("button", { name: /Answer|Approve/ }).count()).toBe(0);

      await cardOf(page, merge).getByRole("button", { name: "With note…" }).click();
      const note = cardOf(page, merge).getByRole("textbox");
      await note.fill("Only after the tests");
      await cardOf(page, port).getByRole("button", { name: "Answer…" }).click();
      const answer = cardOf(page, port).getByRole("textbox");
      await answer.fill("80");

      await api("POST", `${path}/answer`, { answer: "The new one.", waiting_event_id: idOf(schema) }, bob.token);
      await cardOf(page, schema).waitFor({ state: "detached" });
      expect([await note.inputValue(), await answer.inputValue()]).toEqual(["Only after the tests", "80"]);

      // The line above the requests can take a second row by itself, which moves them.
      await page.waitForTimeout(600);
      await cardOf(page, merge).getByRole("button", { name: "Approve", exact: true }).click();
      await cardOf(page, merge).waitFor({ state: "detached" });
      expect(sent).toEqual([{ to: "approve", body: { waiting_event_id: idOf(merge), note: "Only after the tests" } }]);
      expect(await answer.inputValue()).toBe("80");
      expect((await api<TaskResponse>("GET", path)).task).toMatchObject({ status: "waiting", waiting_event_id: idOf(port) });

      await page.reload({ waitUntil: "networkidle" });
      expect(await answer.inputValue()).toBe("80");
      await answer.fill("8080");
      await answer.press("Meta+Enter");
      await expect.poll(async () => (await api<TaskResponse>("GET", path)).task.status).toBe("in_progress");
      expect(sent.at(-1)).toEqual({ to: "answer", body: { waiting_event_id: idOf(port), answer: "8080" } });
    } finally {
      await context.close();
    }
  });

  it("opens an empty reply to the second when the first, half answered here, is answered elsewhere", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner } } = web;
    const first = await asking(web, { waiting_on: "answer", waiting_note: "Which host should it use?" });
    const task = await askBeside(web, first, { of: owner, on: "answer", note: "Which port should it use?" });
    const [host, port] = task.asks!;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await cardOf(page, host).getByRole("button", { name: "Answer…" }).click();
      await cardOf(page, host).getByRole("textbox").fill("The old host, beca");
      await api("POST", `/api/tasks/${task.ref}/answer`, { answer: "The new host.", waiting_event_id: idOf(host) });
      await cardOf(page, host).waitFor({ state: "detached" });
      await cardOf(page, port).getByRole("button", { name: "Answer…" }).click();
      expect(await cardOf(page, port).getByRole("textbox").inputValue()).toBe("");
    } finally {
      await context.close();
    }
  });

  it("sends nothing from a card that has just moved up, and at once from one that stayed", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner } } = web;
    let task = await asking(web, { waiting_on: "approval", waiting_note: "Merge the reader?", waiting_options: MERGE });
    task = await askBeside(web, task, { of: owner, on: "approval", note: "Merge the writer?", waiting_options: MERGE });
    const [reader, writer] = task.asks!;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      await page.locator(mergeOf(writer)).waitFor();
      // The answer takes longer than a double click, so the next card comes up under a finger that has long let go.
      await answersSlowly(page, "**/approve");
      const early = pressOnce(page, `!document.querySelector('[data-request-card="${idOf(reader)}"]')`, mergeOf(writer));
      await page.locator(mergeOf(reader)).click();
      expect(await early).toBe(false);
      expect(sent.map(({ body }) => body)).toEqual([{ waiting_event_id: idOf(reader), note: "Merge" }]);

      // One more comes in under it, and the first can be pressed that moment.
      await page.waitForTimeout(600);
      const pressed = pressOnce(page, `document.querySelectorAll('[data-task-waiting="${task.ref}"]').length === 2`, mergeOf(writer));
      task = await askBeside(web, task, { of: owner, on: "approval", note: "Merge the docs?", waiting_options: MERGE });
      const docs = task.asks![1];
      expect(await pressed).toBe(true);
      await cardOf(page, writer).waitFor({ state: "detached" });
      expect(sent.map(({ body }) => body)).toEqual([{ waiting_event_id: idOf(reader), note: "Merge" }, { waiting_event_id: idOf(writer), note: "Merge" }]);
      expect((await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.asks?.map((ask) => ask.waiting_event_id)).toEqual([idOf(docs)]);
    } finally {
      await context.close();
    }
  });

  it("sends nothing in Decisions from a request that has just come up by itself, and approves it after a moment", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner } } = web;
    let task = await asking(web, { waiting_on: "approval", waiting_note: "Merge the reader?" });
    task = await askBeside(web, task, { of: owner, on: "approval", note: "Merge the writer?", waiting_options: MERGE });
    task = await askBeside(web, task, { of: owner, on: "approval", note: "Merge the docs?" });
    const [reader, writer, docs] = task.asks!;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/board?view=decisions`, { waitUntil: "networkidle" });
      const approveOf = (ask: TaskAskDto | undefined) => `[data-request-card="${idOf(ask)}"] [data-send-decision]`;
      // Answered slowly: the next, with a ready decision, comes up long after the click.
      await page.locator(approveOf(reader)).waitFor();
      await answersSlowly(page, "**/approve");
      const first = pressOnce(page, `document.querySelector('${mergeOf(writer)}')`, mergeOf(writer));
      await page.locator(approveOf(reader)).click();
      expect(await first).toBe(false);
      // Ended elsewhere: the one after it comes up with no click at all.
      const second = pressOnce(page, `document.querySelector('${approveOf(docs)}')`, approveOf(docs));
      await api("POST", `/api/tasks/${task.ref}/approve`, { waiting_event_id: idOf(writer) });
      expect(await second).toBe(false);
      expect(sent).toEqual([{ to: "approve", body: { waiting_event_id: idOf(reader) } }]);
      await page.waitForTimeout(600);
      await page.locator(approveOf(docs)).click();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.status).toBe("in_progress");
      expect(sent.at(-1)).toEqual({ to: "approve", body: { waiting_event_id: idOf(docs) } });
    } finally {
      await context.close();
    }
  });

  it("counts and queues each request of one Task, says which is which, and decides the one chosen", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner } } = web;
    const first = await asking(web, { waiting_on: "approval", waiting_note: pr(81) });
    const task = await askBeside(web, first, { of: owner, on: "approval", note: pr(82) });
    const [one, two] = task.asks!;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const badge = page.locator('a[data-sidebar-row][href^="#/board"] .action-badge');
      await expect.poll(() => badge.innerText()).toBe("2");
      // One line for the Task, with a link for each request.
      const line = page.locator(`[data-task-card="${task.ref}"]`);
      await line.first().waitFor();
      expect(await line.count()).toBe(1);
      await page.getByRole("link", { name: /export_jobs#82/ }).click();
      const decision = page.locator(`[data-decision="${task.ref}"]`);
      await decision.getByText("2 of 2", { exact: true }).waitFor();
      const queue = decision.locator(".decision-choices > *");
      expect(await queue.allInnerTexts()).toEqual([expect.stringContaining("export_jobs#81"), expect.stringContaining("export_jobs#82")]);
      expect(await decision.locator(".decision-note").innerText()).toContain("#82");

      await decision.getByRole("button", { name: "Approve", exact: true }).click();
      await decision.getByText("1 of 1", { exact: true }).waitFor();
      expect(sent).toEqual([{ to: "approve", body: { waiting_event_id: idOf(two) } }]);
      expect(await decision.locator(".decision-note").innerText()).toContain("#81");
      expect(await decision.getByText("Asked again").count()).toBe(0);
      await expect.poll(() => badge.innerText()).toBe("1");
      expect((await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.asks).toMatchObject([{ waiting_event_id: idOf(one), waiting_note: pr(81) }]);
    } finally {
      await context.close();
    }
  });

  it("has a row for each in Activity, and puts them off and brings them back together", { timeout: 60_000 }, async ({ web }) => {
    const { browser, server, signIn, workspace: { owner } } = web;
    const first = await asking(web, { waiting_on: "answer", waiting_note: "Which layout?", waiting_options: [{ text: "List" }, { text: "Grid" }] });
    const task = await askBeside(web, first, { of: owner, on: "answer", note: "Which color?", waiting_options: [{ text: "Blue" }, { text: "Green" }] });
    const [layout, color] = task.asks!;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/activity`, { waitUntil: "networkidle" });
      const waiting = page.getByRole("region", { name: "Waiting on you" });
      const rows = waiting.locator(`[data-request-target="${task.ref}"]`);
      await expect.poll(() => rows.count()).toBe(2);
      expect(await waiting.getByRole("heading").innerText()).toContain("2");

      await cardOf(waiting, color).locator("[data-later-menu]").click();
      await page.getByRole("menuitem", { name: "1 hour" }).click();
      await expect.poll(() => rows.count()).toBe(0);
      const fold = waiting.locator("[data-later-fold]");
      await fold.locator("summary").click();
      await fold.getByRole("button").first().click();
      await expect.poll(() => rows.count()).toBe(2);

      await answersSlowly(page, "**/answer");
      const early = pressOnce(page, `!document.querySelector('[data-request-card="${idOf(layout)}"]')`, `[data-request-card="${idOf(color)}"] [data-waiting-option]`);
      await cardOf(waiting, layout).getByRole("button", { name: "Answer: Grid" }).click();
      expect(await early).toBe(false);
      await expect.poll(() => rows.count()).toBe(1);
      await page.waitForTimeout(600);
      await cardOf(waiting, color).getByRole("button", { name: "Answer: Blue" }).click();
      await expect.poll(() => rows.count()).toBe(0);
      expect(sent.map(({ body }) => body)).toEqual([{ waiting_event_id: idOf(layout), answer: "Grid" }, { waiting_event_id: idOf(color), answer: "Blue" }]);
    } finally {
      await context.close();
    }
  });

  it("keeps the question being answered and its send button in sight on a phone with the keyboard open", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { owner } } = web;
    const first = await asking(web, { waiting_on: "answer", waiting_note: long("Which host should it use?") });
    const task = await askBeside(web, first, { of: owner, on: "answer", note: long("Which port should it use?") });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      for (const [ask, lead] of [[task.asks![1], "Which port should it use?"], [task.asks![0], "Which host should it use?"]] as const) {
        const card = cardOf(page, ask);
        await card.getByRole("button", { name: "Answer…" }).tap();
        const field = card.getByRole("textbox");
        await field.waitFor();
        await page.evaluate(`(async () => {
          document.querySelector('[data-request-card="${idOf(ask)}"] textarea').focus();
          Object.defineProperty(visualViewport, "height", { value: ${KEYBOARD_TOP}, configurable: true });
          visualViewport.dispatchEvent(new Event("resize"));
          await new Promise((resolve) => setTimeout(resolve, 400));
        })()`);
        await expect.poll(() => aboveKeyboard(field), { message: `the field for ${lead}` }).toBe(true);
        await expect.poll(() => aboveKeyboard(card.getByRole("button", { name: "Answer", exact: true })), { message: `the send button for ${lead}` }).toBe(true);
        await expect.poll(() => aboveKeyboard(card.getByText(lead)), { message: lead }).toBe(true);
        if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/keyboard-${lead.split(" ")[1]}.png` });
        await page.evaluate(`(() => {
          document.activeElement.blur();
          Object.defineProperty(visualViewport, "height", { value: 844, configurable: true });
          visualViewport.dispatchEvent(new Event("resize"));
        })()`);
        await card.getByRole("button", { name: "Not yet" }).tap();
      }

      // The other is answered elsewhere: what is being written stays open, with the cursor in it.
      const [host, port] = task.asks!;
      const field = cardOf(page, port).getByRole("textbox");
      await cardOf(page, port).getByRole("button", { name: "Answer…" }).tap();
      await field.fill("8080");
      await field.evaluate((node: { focus(): void }) => node.focus());
      await api("POST", `/api/tasks/${task.ref}/answer`, { answer: "The new host.", waiting_event_id: idOf(host) });
      await cardOf(page, host).waitFor({ state: "detached" });
      expect(await field.inputValue()).toBe("8080");
      expect(await page.evaluate("document.activeElement.value")).toBe("8080");
      if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/keyboard-alone.png` });
      // The card has just moved up.
      await page.waitForTimeout(600);
      await cardOf(page, port).getByRole("button", { name: "Answer", exact: true }).tap();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.status).toBe("in_progress");
    } finally {
      await context.close();
    }
  });

  // Beside another request an answer folds its own, and stands under the text once that is shown again. An approval
  // stays whole while its note is written: nothing is decided from a part of it (T-2710).
  for (const on of ["approval", "answer"] as const) it(`leaves the requests where the reader scrolled them as a reply closes, and puts them back where only the reply moved them (${on})`, { timeout: 60_000 }, async ({ web }) => {
    const { browser, server, signIn, workspace: { owner } } = web;
    const first = await asking(web, { waiting_on: on, waiting_note: long("Merge the reader?") });
    const task = await askBeside(web, first, { of: owner, on, note: long("Merge the writer?") });
    const [reader, writer] = task.asks!;
    const context = await browser.newContext({ viewport: { width: 390, height: 700 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`, { waitUntil: "networkidle" });
      const card = cardOf(page, reader);
      const whole = (of: typeof card) => of.getByRole("button", { name: "Show full request" });
      for (const each of [cardOf(page, writer), card]) {
        await each.getByRole("button", { name: on === "approval" ? "Decide…" : "Answer…" }).tap();
        if (on === "approval") continue;
        await whole(each).dispatchEvent("click");
        await page.keyboard.press("Escape");
        await each.getByRole("textbox").waitFor({ state: "detached" });
      }
      /** Scrolls the list as the reader does, by a script that also sends the event. */
      const list = (then: string) => page.evaluate<number>(`(() => {
        const view = document.querySelector("[data-task-requests]");
        ${then}
        return view.scrollTop;
      })()`);
      const scrolled = (by: string) => list(`view.scrollTop ${by}; view.dispatchEvent(new Event("scroll"));`);
      for (const further of [0, 90]) {
        const reply = card.getByRole("button", { name: on === "approval" ? "With note…" : "Answer…" });
        if (on === "answer") await reply.dispatchEvent("click");
        const from = await scrolled("= 20");
        if (on === "answer") await whole(card).dispatchEvent("click");
        else await reply.dispatchEvent("click");
        await card.getByRole("textbox").waitFor();
        expect(await card.getAttribute("data-folded")).toBe("false");
        await card.getByText("Point 12").waitFor();
        const to = await list("");
        expect(to).toBeGreaterThan(from + 200);
        const left = further === 0 ? from : await scrolled(`+= ${further}`);
        if (further > 0) expect(left).toBe(to + further);
        await page.keyboard.press("Escape");
        await card.getByRole("textbox").waitFor({ state: "detached" });
        await page.waitForTimeout(100);
        expect(Math.abs(await list("") - left)).toBeLessThanOrEqual(1);
      }
    } finally {
      await context.close();
    }
  });
});
