import type { Page } from "playwright";
import { expect } from "vitest";

import type { SendMessageResponse, TaskDto, TaskResponse, TaskWaitingQuestion } from "../packages/shared/src/protocol/index.ts";
import { askBeside } from "./web/askBeside.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import { pressOnce } from "./web/pressOnce.ts";
import type { WebStack } from "./web/stack.ts";

const DESKTOP = { viewport: { width: 1440, height: 833 }, serviceWorkers: "block" } as const;
const RAISE = [{ text: "Raise it", decision: "approved" }, { text: "Keep it", decision: "declined" }] as const;
const DETAIL = "Takes two more days and another round of design, but adding a harbor later needs no code.";
const question = (text: string): TaskWaitingQuestion => ({ text, options: ["First", "Second", "Third"].map((option) => ({ text: option, detail: DETAIL })) });
const long = (first: string) => [first, "", ...Array(14).fill("- **Why now:** the limit runs out tomorrow, and from then on every check fails until the month ends.")].join("\n");

const ready = (text: string) => ({ waiting_on: "answer", waiting_note: "Which way?", waiting_options: ["1", "2", "3"].map((each) => ({ text: `${each} ${text}` })) });

async function waits({ api, workspace: { agent, owner } }: WebStack, asked: Record<string, unknown>, made: Record<string, unknown> = {}): Promise<TaskDto> {
  const { task: { ref } } = await api<TaskResponse>("POST", "/api/tasks", { title: "Plan the release", assignee: agent.handle, ...made });
  await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, agent.token);
  return (await api<TaskResponse>("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_for: owner.handle, ...asked }, agent.token)).task;
}

/** How much of the window the Task's messages have. */
const messagesHeight = async (page: Page) => (await page.locator("[data-message-scroller]").last().boundingBox())!.height;

/** The next answer to `path` comes when `finish` is called, as the server's error or as it really is. */
async function heldAnswer(page: Page, path: string) {
  let finish!: (fails: boolean) => void;
  const finished = new Promise<boolean>((resolve) => { finish = resolve; });
  await page.route(`**${path}`, async (route) => {
    if (await finished) await route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again." } });
    else await route.fallback();
  }, { times: 1 });
  return finish;
}

describeWeb("Requests too tall for the Task's messages on a wide screen (T-2051)", () => {
  it("opens questions folded, or open when they were chosen in the thread, and keeps the answers through folding and a failed send", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { channelName } } = web;
    const target = `#${channelName}`;
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content: "Plan the release", force: true });
    const { ref } = await waits(web, { waiting_on: "answer", waiting_note: long("Before I start."), waiting_questions: [question("Which harbor?"), question("Which pier?")] },
      { from_message: { target, seq: message.conv_seq } });
    const context = await browser.newContext(DESKTOP);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent: unknown[] = [];
      page.on("request", (request) => { if (request.url().endsWith("/answer")) sent.push(request.postDataJSON()); });
      await signIn(page);
      const card = page.locator(`[data-side-pane] [data-task-waiting="${ref}"]`);
      const folded = () => card.getAttribute("data-folded");
      const less = card.getByRole("button", { name: "Show less" });
      const open = card.getByRole("button", { name: "Answer 2 questions…" });
      const first = card.getByRole("radio", { name: /First/ });

      await page.goto(`${server.url}/#/c/${channelName}?task=${ref}`);
      await open.waitFor();
      expect(await folded()).toBe("true");
      expect(await messagesHeight(page)).toBeGreaterThan(400);
      // Nothing but the reader opens or folds it from here on.
      await page.setViewportSize({ width: 1440, height: 1800 });
      await page.waitForTimeout(200);
      expect(await folded()).toBe("true");
      await page.setViewportSize(DESKTOP.viewport);

      // Chosen in the thread, with nothing answered yet.
      await page.goto(`${server.url}/#/threads?view=all`);
      await page.getByRole("main").getByRole("link", { name: /Plan the release/ }).first().click();
      const inThread = page.locator(`[data-projection-waiting="${ref}"]`).getByRole("button", { name: "Answer 2 questions…" });
      await inThread.waitFor();
      // A thread that has just opened still moves as its messages come in.
      await page.waitForTimeout(600);
      await inThread.click();
      await card.waitFor();
      expect(await folded()).toBe("false");

      // The keyboard goes on where it was.
      await less.focus();
      await page.keyboard.press("Enter");
      expect(await folded()).toBe("true");
      expect(await page.evaluate("document.activeElement.textContent")).toBe("Answer 2 questions…");
      await page.keyboard.press("Enter");
      expect(await folded()).toBe("false");
      expect(await page.evaluate("document.activeElement.textContent")).toBe("Show less");

      await first.first().click();
      await first.last().click();
      await less.click();
      expect(await card.locator("[data-question-option]").count()).toBe(0);
      await open.click();
      expect(await first.evaluateAll((all) => all.map((each) => each.getAttribute("aria-checked")))).toEqual(["true", "true"]);

      // Folding would forget that an answer is on its way, and a second one could be sent.
      const finish = await heldAnswer(page, `/api/tasks/${ref}/answer`);
      const send = card.getByRole("button", { name: "Send answers" });
      await page.waitForTimeout(600);
      await send.click();
      await page.waitForTimeout(600);
      expect([await less.isDisabled(), await send.isDisabled()]).toEqual([true, true]);
      await less.dispatchEvent("click");
      expect(await folded()).toBe("false");
      finish(true);
      await expect.poll(() => less.isDisabled()).toBe(false);
      expect(sent).toHaveLength(1);
      await less.click();
      await open.click();
      await page.waitForTimeout(600);
      await send.click();
      await card.waitFor({ state: "detached" });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
    } finally {
      await context.close();
    }
  });

  it("comes open on the Task's page when answered from a direct conversation, also with its folded card beside that", async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent } } = web;
    const target = `@${agent.handle}`;
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content: "Plan the release" });
    const { ref } = await waits(web, { waiting_on: "answer", waiting_note: long("Before I start."), waiting_questions: [question("Which harbor?"), question("Which pier?")] },
      { from_message: { target, seq: message.conv_seq } });
    const context = await browser.newContext(DESKTOP);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await signIn(page);
      const card = page.locator(`[data-task-waiting="${ref}"]`);
      const row = page.locator(`[data-projection-waiting="${ref}"]`);
      await page.goto(`${server.url}/#/dm/${agent.handle}`);
      await row.getByRole("link", { name: `Open Task ${ref}` }).click();
      await card.waitFor();
      expect(await card.getAttribute("data-folded")).toBe("true");
      await page.waitForTimeout(600);
      await row.getByRole("button", { name: "Answer 2 questions…" }).click();
      await page.waitForURL(`**/#/t/${ref}`);
      await expect.poll(() => card.getAttribute("data-folded")).toBe("false");
    } finally {
      await context.close();
    }
  });

  it("sends nothing while the Enter that opened it is still held, though the field written in has the focus", async ({ web }) => {
    const { browser, server, signIn } = web;
    const { ref } = await waits(web, { waiting_on: "answer", waiting_note: long("Before I start."), waiting_questions: [question("Which harbor?"), question("Which pier?")] });
    const context = await browser.newContext(DESKTOP);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent: unknown[] = [];
      page.on("request", (request) => { if (request.url().endsWith("/answer")) sent.push(request.postDataJSON()); });
      await signIn(page);
      await page.goto(`${server.url}/#/board?task=${ref}`);
      const card = page.locator(`[data-side-pane] [data-task-waiting="${ref}"]`);
      const open = card.getByRole("button", { name: "Answer 2 questions…" });
      const words = card.getByRole("textbox");
      await open.click();
      await card.getByRole("radio", { name: /First/ }).first().click();
      await card.getByRole("radio", { name: "Other…" }).last().click();
      await words.fill("The one by the");
      await card.getByRole("button", { name: "Show less" }).click();
      await open.focus();
      // Playwright repeats a key that is pressed again before it is let go.
      await page.keyboard.down("Enter");
      await words.waitFor();
      expect(await words.evaluate((field) => field === field.ownerDocument.activeElement)).toBe(true);
      await page.waitForTimeout(650);
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await page.waitForTimeout(300);
      expect(sent).toEqual([]);
      expect(await words.inputValue()).toBe("The one by the");
      await page.keyboard.up("Enter");
      await page.keyboard.press("Enter");
      await card.waitFor({ state: "detached" });
      expect(sent).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it("folds few words with long ready answers in a narrow pane, not with short ones, and a mockup by the room it will take", { timeout: 60_000 }, async ({ web }) => {
    const { browser, server, signIn } = web;
    const tall = await waits(web, ready("把三条航线一起搬到新的码头，旧港口留到月底再关，".repeat(3)));
    const short = await waits(web, ready("先不搬"));
    const mockup = await waits(web, { waiting_on: "answer", waiting_note: "Pick a layout.",
      waiting_questions: [{ text: "Which layout?", detail: "Two layouts:\n\n```html\n<p>Plain text</p>\n```", options: [{ text: "A" }, { text: "B" }] }] });
    const context = await browser.newContext({ ...DESKTOP, viewport: { width: 1120, height: 833 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await signIn(page);
      const open = async ({ ref }: TaskDto) => {
        await page.goto(`${server.url}/#/board?task=${ref}`);
        const card = page.locator(`[data-side-pane] [data-task-waiting="${ref}"]`);
        await card.waitFor();
        return card;
      };
      const wordy = await open(tall);
      expect(await wordy.getAttribute("data-folded")).toBe("true");
      expect(await messagesHeight(page)).toBeGreaterThan(400);
      await wordy.getByRole("button", { name: "Answer…", exact: true }).click();
      expect(await wordy.locator("[data-waiting-option]").count()).toBe(3);
      await wordy.getByRole("button", { name: "Show less" }).click();
      expect(await wordy.getAttribute("data-folded")).toBe("true");

      const plain = await open(short);
      expect(await plain.getAttribute("data-folded")).toBe(null);
      expect(await plain.locator("[data-waiting-option]").count()).toBe(3);

      // What draws the mockup is still on its way as the request opens.
      let arrive!: () => void;
      const arrived = new Promise<void>((resolve) => { arrive = resolve; });
      await page.route("**/assets/richBlocks*", async (route) => { await arrived; await route.fallback(); });
      const drawing = await open(mockup);
      expect(await drawing.getAttribute("data-folded")).toBe("true");
      await drawing.getByRole("button", { name: "Answer the question…" }).click();
      const places = () => drawing.evaluate((card) => [card.scrollHeight, card.querySelector("[data-question-option]")!.getBoundingClientRect().top]);
      const before = await places();
      expect(await drawing.locator("iframe").count()).toBe(0);
      arrive();
      await drawing.locator("iframe").waitFor();
      expect(await places()).toEqual(before);
    } finally {
      await context.close();
    }
  });

  it("keeps a condition written for an approval in front of its ready answers, folded or not", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn } = web;
    // Its lines stand closer than a list's, so it is the space between them that makes it too tall.
    const waiting_note = long("May I raise the limit?").replaceAll("\n-", "\n\n-");
    const { ref } = await waits(web, { waiting_on: "approval", waiting_note, waiting_options: RAISE });
    const context = await browser.newContext(DESKTOP);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent: unknown[] = [];
      page.on("request", (request) => { if (request.url().endsWith("/approve")) sent.push(request.postDataJSON()); });
      await signIn(page);
      const card = page.locator(`[data-task-waiting="${ref}"]`);
      const button = (name: string) => card.getByRole("button", { name, exact: true });
      const note = card.getByRole("textbox");
      await page.goto(`${server.url}/#/t/${ref}`);
      await button("Decide…").click();
      await button("Other…").click();
      await note.fill("Only this month.");
      // Folded with the note open, it keeps it, and Escape is not for what cannot be seen.
      await button("Show less").click();
      expect(await note.count()).toBe(0);
      await page.keyboard.press("Escape");
      await button("Decide…").click();
      expect(await note.inputValue()).toBe("Only this month.");
      await note.press("Escape");
      expect(await button("Approve: Raise it").isDisabled()).toBe(true);

      // Come back to later, it opens with what was begun, and the ready answers still wait for it.
      await page.goto(`${server.url}/#/board?task=${ref}`);
      await button("Other…").waitFor();
      expect(await card.getAttribute("data-folded")).toBe("false");
      expect(await button("Approve: Raise it").isDisabled()).toBe(true);
      await button("Other…").click();
      await note.fill("");
      await note.press("Escape");

      const finish = await heldAnswer(page, `/api/tasks/${ref}/approve`);
      await page.waitForTimeout(600);
      await button("Approve: Raise it").click();
      await page.waitForTimeout(600);
      expect(await button("Show less").isDisabled()).toBe(true);
      finish(true);
      await expect.poll(() => button("Show less").isDisabled()).toBe(false);
      expect(sent).toHaveLength(1);
      await button("Show less").click();
      await button("Decide…").click();
      await page.waitForTimeout(600);
      await button("Approve: Raise it").click();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${ref}`)).task.decisions.length).toBe(1);
      expect(sent).toHaveLength(2);

      // What waits on something else has nothing to answer, and still shows how it begins.
      await api("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_on: "external", waiting_note: long("The budget page is down.") }, web.workspace.agent.token);
      await button("Show full request").waitFor();
      expect(await card.getAttribute("data-folded")).toBe(null);
    } finally {
      await context.close();
    }
  });

  it("folds only the long ones of several, leaves an open one as another comes, and approves nothing that moves up under the finger", { timeout: 60_000 }, async ({ web }) => {
    const { browser, server, signIn, workspace: { owner } } = web;
    const ask = (task: TaskDto, note: string) => askBeside(web, task, { of: owner, on: "approval", note, waiting_options: RAISE });
    let task = await ask(await waits(web, { waiting_on: "approval", waiting_note: long("Raise the first limit?"), waiting_options: RAISE }), "Raise the second limit?");
    const context = await browser.newContext(DESKTOP);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent: unknown[] = [];
      page.on("request", (request) => { if (request.url().endsWith("/approve")) sent.push(request.postDataJSON()); });
      await signIn(page);
      await page.goto(`${server.url}/#/board?task=${task.ref}`);
      const cards = page.locator("[data-side-pane] [data-task-waiting]");
      const folded = () => cards.evaluateAll((all) => all.map((each) => each.getAttribute("data-folded")));
      const second = `[data-request-card="${task.asks![1]!.waiting_event_id!}"] [data-waiting-option="approved"]`;
      await page.locator(second).waitFor();
      expect(await folded()).toEqual(["true", null]);

      await cards.first().getByRole("button", { name: "Decide…" }).click();
      expect(await folded()).toEqual(["false", null]);
      task = await ask(task, long("Raise the third limit?"));
      await expect.poll(folded).toEqual(["false", null, "true"]);

      const pressed = pressOnce(page, `document.querySelector('[data-side-pane] [data-folded]').dataset.folded === "true"`, second);
      await page.waitForTimeout(600);
      await cards.first().getByRole("button", { name: "Show less" }).click();
      expect(await pressed).toBe(false);
      expect(sent).toEqual([]);
      await page.waitForTimeout(600);
      await page.locator(second).click();
      await expect.poll(() => sent).toEqual([{ waiting_event_id: task.asks![1]!.waiting_event_id, note: "Raise it" }]);
    } finally {
      await context.close();
    }
  });
});
