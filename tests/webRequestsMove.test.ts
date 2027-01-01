/**
 * Where several requests wait in one list, a tap goes to the one it was meant for though the list moved by itself just
 * before it (T-1810), in WebKit. Each taps the place where a button was, as a finger already on its way does.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import type { SendMessageResponse, TaskDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { askBeside } from "./web/askBeside.ts";
import { describeWeb, webTests, type WebApi } from "./web/harness.ts";
import { buildSolidPng } from "./web/png.ts";
import { pressOnce, tapAt } from "./web/pressOnce.ts";
import type { WebStack } from "./web/stack.ts";

// Counts all that waits on the reader.
const it = webTests({ ownPier: true });

const DESKTOP = { viewport: { width: 1280, height: 700 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const DECIDE = [{ text: "Merge", decision: "approved" }, { text: "Hold", decision: "declined" }] as const;
const LAYOUTS = ["List", "Grid", "Table", "Cards"].map((text) => ({ text }));

const buttonOf = (request: string) => `[data-request-card="${request}"] [data-waiting-option]`;
const gone = (request: string) => `!document.querySelector('[data-request-card="${request}"]')`;

async function asks({ api, workspace: { agent, owner } }: WebStack, title: string, request: Record<string, unknown>, more: object = {}): Promise<TaskDto> {
  const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle, ...more });
  await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
  return (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_for: owner.handle, ...request }, agent.token)).task;
}
async function endAll(api: WebApi, tasks: readonly TaskDto[]) {
  for (const { ref } of tasks) await api("PATCH", `/api/tasks/${ref}`, { status: "canceled" });
}

/** What the page sends when it answers or decides, in order. */
function sentBy(page: Page): unknown[] {
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (/\/(answer|approve|decline)$/.test(request.url())) sent.push(request.postDataJSON());
  });
  return sent;
}
async function middle(button: Locator) {
  const { x, y, width, height } = (await button.boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
}
const toTheEnd = (page: Page, request: string) => page.evaluate(`(() => {
  for (let each = document.querySelector('[data-request-card="${request}"]'); each; each = each.parentElement) each.scrollTop = each.scrollHeight;
})()`);
/** Longer than anything is held for having moved. */
const settle = (page: Page) => page.waitForTimeout(600);

/** The reader has scrolled by 7 px and stopped. */
const SCROLLED = `view.scrollTop += 7; for (const type of ["scroll", "scrollend"]) view.dispatchEvent(new Event(type));`;
/** The reader's wheel on `view` or on the text in `gap`. Nothing scrolls by it here. */
const WHEEL = (on: "view" | "gap.firstChild", by: { readonly deltaX?: number; readonly deltaY?: number }) =>
  `${on}.dispatchEvent(new WheelEvent("wheel", ${JSON.stringify({ ...by, bubbles: true })}));`;
/**
 * Taps where the first of `options` was as the list goes up under it by itself. Chrome does so to hold its place, as one
 * row comes above and another goes (T-1827). Done by hand, since CI has no Chrome: the scroll is there before its event.
 * `first` is what the reader has just done, which took the buttons up by `by`.
 */
async function tapAsItHoldsItsPlace(page: Page, options: string, first: string, by = 0) {
  const parts = `const row = document.querySelector('${options}').closest("li"), view = row.closest("[data-message-scroller]"), gap = document.getElementById("gap");`;
  // Not at the end, which the list would follow.
  await page.evaluate(`{ ${parts} view.scrollTop = view.scrollHeight; view.scrollTop -= 92; }`);
  await settle(page);
  await page.evaluate(`{
    ${parts}
    view.style.setProperty("overflow-anchor", "none");
    row.insertAdjacentHTML("beforebegin", '<li id="gap"><div style="height: 38px; overflow-y: auto"><div style="height: 99px"></div></div></li>');
  }`);
  await settle(page);
  const place = await middle(page.locator(options).first());
  const tap = await tapAt(page, "true", { ...place, y: place.y - by }, `{ ${parts} ${first} gap.parentElement.prepend(gap); view.scrollTop += 38; }`);
  // The buttons are gone if that has answered.
  await page.evaluate(`{
    const gap = document.getElementById("gap"), view = gap.closest("[data-message-scroller]");
    gap.remove();
    view.scrollTop = view.scrollHeight;
    view.style.removeProperty("overflow-anchor");
  }`);
  return tap;
}

describeWeb("Requests that move by themselves (T-1810)", () => {
  for (const [device, options] of Object.entries({ desktop: DESKTOP, phone: PHONE })) {
    it(`decides nothing on a Task's page as the last request goes and another comes down to its place (${device})`, { timeout: 60_000 }, async ({ web }) => {
      const { api, browser, server, signIn, workspace: { owner } } = web;
      let task = await asks(web, "Ship the importer", { waiting_on: "approval", waiting_note: "Merge the reader?", waiting_options: DECIDE });
      // More than the height of the window.
      for (const what of ["parser", "linter", "writer", "docs"]) task = await askBeside(web, task, { of: owner, on: "approval", note: `Merge the ${what}?`, waiting_options: DECIDE });
      const ids = task.asks!.map((ask) => ask.waiting_event_id!);
      const [next, last] = [ids.at(-2)!, ids.at(-1)!];
      const context = await browser.newContext({ ...options, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        const sent = sentBy(page);
        await signIn(page);
        await page.goto(`${server.url}/#/board?task=${task.ref}`);
        await page.locator(buttonOf(last)).first().waitFor();
        await toTheEnd(page, last);
        await settle(page);
        const tap = tapAt(page, gone(last), await middle(page.locator(buttonOf(last)).first()));
        await api("POST", `/api/tasks/${task.ref}/approve`, { waiting_event_id: last });
        expect(await tap).toEqual({ request: next, button: "Approve: Merge", through: false });
        expect(sent).toEqual([]);

        await settle(page);
        await page.locator(buttonOf(next)).first().click();
        await page.locator(buttonOf(next)).first().waitFor({ state: "detached" });
        expect(sent).toEqual([{ waiting_event_id: next, note: "Merge" }]);
      } finally {
        await context.close();
        await endAll(api, [task]);
      }
    });
  }

  it("decides nothing on a Task's page as a picture that comes late pushes the buttons down", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent } } = web;
    let task = await asks(web, "Ship the reader", { waiting_on: "approval", waiting_note: "Merge?" });
    const upload = await fetch(`${server.url}/api/attachments?to=${task.ref}&name=preview.png`, {
      method: "POST", headers: { authorization: `Bearer ${agent.token}`, "content-type": "image/png" }, body: new Uint8Array(buildSolidPng(320, 240)),
    });
    const { attachment: { markdown } } = await upload.json() as { attachment: { markdown: string } };
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    task = (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting", waiting_for: web.workspace.owner.handle, waiting_on: "approval", waiting_note: `Merge the reader?\n\n${markdown}`, waiting_options: DECIDE,
    }, agent.token)).task;
    const merge = buttonOf(task.waiting_event_id!);
    const picture = Promise.withResolvers<void>();
    // So high that the buttons do not stick to the lower edge.
    const context = await browser.newContext({ viewport: { width: 1280, height: 1200 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent = sentBy(page);
      await signIn(page);
      await page.route("**/api/attachments/**", async (route) => {
        await picture.promise;
        await route.continue();
      });
      await page.goto(`${server.url}/#/t/${task.ref}`);
      await page.locator(merge).first().waitFor();
      await settle(page);
      const { x, y } = await middle(page.locator(merge).first());
      const lower = `document.querySelector('${merge}').getBoundingClientRect().top > ${y + 40}`;
      const pressed = page.evaluate(`new Promise((resolve) => {
        const look = () => {
          if (!(${lower})) return requestAnimationFrame(look);
          const button = document.querySelector('${merge}');
          resolve(button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: ${x}, clientY: button.getBoundingClientRect().top + 5 })));
        };
        look();
      })`);
      picture.resolve();
      expect(await pressed).toBe(false);
      expect(sent).toEqual([]);

      // What stands above the requests moves them too, also in an overview so long that nothing around it changes its size.
      // Once they stand still again, one tap is enough.
      await page.evaluate(`(() => {
        const rest = document.createElement("div");
        rest.style.height = "2000px";
        document.querySelector("[data-task-requests]").after(rest);
      })()`);
      await settle(page);
      const before = (await middle(page.locator(merge).first())).y;
      await page.evaluate(`document.querySelector("[data-task-requests]").previousElementSibling.style.minHeight = "120px"`);
      await expect.poll(async () => (await middle(page.locator(merge).first())).y).toBeGreaterThan(before + 40);
      await settle(page);
      await page.locator(merge).first().click();
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.status).toBe("in_progress");
      expect(sent).toEqual([{ waiting_event_id: task.waiting_event_id, note: "Merge" }]);
    } finally {
      picture.resolve();
      await context.close();
      await endAll(api, [task]);
    }
  });

  it("decides nothing as the row at the edge of a request goes down with it, or as another window closes the reply over it", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const lines = Array(20).fill("- Go through the changes to the reader and the writer together before the release.").join("\n");
    const task = await asks(web, "Ship the release", {
      waiting_on: "approval", waiting_note: `Can I release these changes?\n\n${lines}`, waiting_options: [
        { text: "Ship the reader and the writer to all the workspaces right now", decision: "approved" },
        { text: "Hold the release for one more day and check the last two issues", decision: "declined" },
      ],
    });
    const [approve, decline] = ["approved", "declined"].map((decision) => `[data-waiting-option="${decision}"]`) as [string, string];
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    context.setDefaultTimeout(10_000);
    try {
      const page = await context.newPage();
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      await page.getByRole("button", { name: "Decide…" }).click();
      await page.locator(decline).waitFor();
      await settle(page);
      const aim = await middle(page.locator(decline));
      const lower = aim.y - (await middle(page.locator(approve))).y;
      const grown = tapAt(page, `document.querySelector('${approve}').getBoundingClientRect().bottom > ${aim.y}`, aim);
      await page.setViewportSize({ width: 1280, height: 800 + Math.round(lower) });
      expect(await grown).toMatchObject({ button: expect.stringContaining("Ship the reader"), through: false });

      // What is written in a reply is the same in both windows, and so is whether it is open.
      const other = await context.newPage();
      await other.goto(`${server.url}/#/t/${task.ref}`);
      await other.getByRole("button", { name: "Decide…" }).click();
      await other.getByRole("button", { name: "Other…" }).click();
      const field = page.locator("[data-task-waiting] textarea");
      await field.waitFor();
      await settle(page);
      const { x, y } = (await field.boundingBox())!;
      await field.focus();
      const closed = tapAt(page, `document.querySelector('${approve}')`, { x: x + 60, y: y + 20 });
      const closing = other.getByRole("button", { name: "Not yet" }).click();
      await page.keyboard.press("Tab");
      expect(await closed).toMatchObject({ button: expect.stringContaining("Ship the reader"), through: false });
      await closing;
      expect(sent).toEqual([]);

      // The one window it was closed in is the reader's own.
      await page.getByRole("button", { name: "Other…" }).click();
      await page.getByRole("button", { name: "Not yet" }).click();
      const own = await middle(page.locator(decline));
      await page.waitForTimeout(50);
      expect(await tapAt(page, "true", own)).toMatchObject({ button: expect.stringContaining("Hold the release"), through: true });
      await expect.poll(() => sent.length).toBe(1);
    } finally {
      await context.close();
      await endAll(api, [task]);
    }
  });

  it("answers nothing in Activity as the last question goes and another comes down to its place", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn } = web;
    const tasks: TaskDto[] = [];
    for (const what of ["reader", "writer", "docs"]) {
      tasks.push(await asks(web, `Ship the ${what}`, { waiting_on: "answer", waiting_note: `Which layout for the ${what}?`, waiting_options: LAYOUTS.slice(0, 2) }));
    }
    const [, next, last] = tasks.map((task) => task.waiting_event_id!);
    const context = await browser.newContext({ ...PHONE, viewport: { width: 390, height: 480 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/#/activity`);
      await page.locator(buttonOf(last!)).first().waitFor();
      await page.getByRole("button", { name: /Show only Waiting on you/ }).tap();
      await toTheEnd(page, last!);
      await settle(page);
      const tap = tapAt(page, gone(last!), await middle(page.locator(buttonOf(last!)).first()));
      await api("POST", `/api/tasks/${tasks[2]!.ref}/answer`, { answer: "Grid", waiting_event_id: last });
      expect(await tap).toMatchObject({ request: next, through: false });
      expect(sent).toEqual([]);
    } finally {
      await context.close();
      await endAll(api, tasks);
    }
  });

  it("answers nothing in a thread as a new message brings another answer up to the finger", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent, channelName } } = web;
    const post = async (target: string, content: string, token?: string) =>
      (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message.conv_seq;
    const thread = `#${channelName}:${await post(`#${channelName}`, "Get the release ready")}`;
    for (let line = 0; line < 14; line++) await post(thread, `What was said before, ${line}.`);
    const task = await asks(web, "Ship the reader", { waiting_on: "answer", waiting_note: "Which layout?", waiting_options: LAYOUTS },
      { from_message: { target: thread, seq: await post(thread, "Ship the reader") } });
    const options = buttonOf(task.waiting_event_id!);
    const context = await browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(thread)}`);
      await page.locator(options).first().waitFor();
      await toTheEnd(page, task.waiting_event_id!);
      await settle(page);
      const aim = await middle(page.locator(options).first());
      // A click on words opens nothing, so what moves after it is not the reader's doing.
      await page.getByText("Preset replies send immediately.").click();
      const tap = tapAt(page, `document.querySelector('${options}').getBoundingClientRect().bottom < ${aim.y}`, aim);
      await post(thread, "One line more.", agent.token);
      expect(await tap).toMatchObject({ request: task.waiting_event_id, button: "Table", through: false });
      expect(sent).toEqual([]);

      // Further up, the list goes to its end only for what the reader wrote, here in another window.
      const view = `document.querySelector('${options}').closest("[data-message-scroller]")`;
      await page.evaluate(`${view}.scrollTop -= 54`);
      await settle(page);
      const further = await middle(page.locator(options).first());
      const followed = pressOnce(page, `document.querySelector('${options}').getBoundingClientRect().bottom < ${further.y}`, options);
      await post(thread, "Written elsewhere.");
      expect(await followed).toBe(false);
      expect(sent).toEqual([]);

      // The reader has just scrolled a little and stopped, scrolled sideways, or turned the wheel on what scrolls in a message.
      for (const [first, by] of [
        [SCROLLED, 7],
        [`${WHEEL("view", { deltaX: 8, deltaY: 1 })} view.dispatchEvent(new Event("scroll"));`, 0],
        [WHEEL("gap.firstChild", { deltaY: 8 }), 0],
        // To its end at once, before the first event, and then on.
        [`gap.firstChild.scrollTop = 99; ${WHEEL("gap.firstChild", { deltaY: 63 })}`, 0],
        [`gap.firstChild.scrollTop = 99; gap.firstChild.dispatchEvent(new Event("scroll")); ${WHEEL("gap.firstChild", { deltaY: 8 })}`, 0],
      ] as const) {
        expect(await tapAsItHoldsItsPlace(page, options, first, by), first).toMatchObject({ button: "Table", through: false });
      }
      expect(sent).toEqual([]);

      // A message from anyone else moves nothing. The reader's own scrolling right after it does not hold the button.
      // Theirs is told in its event before the page is laid out again, a script's only after.
      await page.evaluate(`${view}.scrollTop -= 92`);
      await settle(page);
      const { x, y } = await middle(page.locator(options).first());
      const own = tapAt(page, `${view}.textContent.includes("And one more.")`, { x, y: y - 38 }, `${view}.scrollTop += 38; ${view}.dispatchEvent(new Event("scroll"))`);
      await post(thread, "And one more.", agent.token);
      expect(await own).toMatchObject({ button: "List", through: true });
      await expect.poll(async () => (await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task.status).toBe("in_progress");
      expect(sent).toEqual([{ waiting_event_id: task.waiting_event_id, answer: "List" }]);
    } finally {
      await context.close();
      await endAll(api, [task]);
    }
  });

  it("still tells the browser's scrolling from the reader's once a Task beside the messages has closed (T-1827)", { timeout: 60_000 }, async ({ web }) => {
    const { api, browser, server, signIn, workspace: { agent } } = web;
    const direct = `@${agent.handle}`;
    const post = async (content: string) =>
      (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(direct)}/messages`, { content, force: true })).message.conv_seq;
    for (let line = 0; line < 14; line++) await post(`What was said before, ${line}.`);
    const task = await asks(web, "Ship the reader", { waiting_on: "answer", waiting_note: "Which layout?", waiting_options: LAYOUTS },
      { from_message: { target: direct, seq: await post("Ship the reader") } });
    const options = buttonOf(task.waiting_event_id!);
    const context = await browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const sent = sentBy(page);
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(direct)}`);
      await page.locator(options).first().waitFor();
      await page.getByRole("link", { name: `Open Task ${task.ref}` }).first().click();
      const beside = page.locator("[data-side-pane] [data-task-requests]");
      await beside.waitFor();
      await page.keyboard.press("Escape");
      await beside.waitFor({ state: "detached" });
      // The list is wider now. Until it has noted its new size it takes no scroll for the reader's and stays at its end.
      await settle(page);
      expect(await tapAsItHoldsItsPlace(page, options, SCROLLED, 7)).toMatchObject({ button: "Table", through: false });
      expect(sent).toEqual([]);
      // As far as the reader has just turned the wheel, it is theirs, though its event is still to come.
      expect(await tapAsItHoldsItsPlace(page, options, WHEEL("view", { deltaY: 38 }))).toMatchObject({ button: "Table", through: true });
      await expect.poll(() => sent).toEqual([{ waiting_event_id: task.waiting_event_id, answer: "Table" }]);
    } finally {
      await context.close();
      await endAll(api, [task]);
    }
  });
});
