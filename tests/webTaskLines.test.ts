/**
 * WebKit: how a Task stands, on a line under the message it was made from (T-1525). The words of each state are told in
 * `packages/web/src/tasks/shortLine.test.ts`; here, that the line follows on its own what is said and set in the Task,
 * that the Threads page says the same, and that it stays one line on a phone.
 */

import type { Locator, Page } from "playwright";
import { expect } from "vitest";

import { createActor, joinConversation, sayPrResult, startRun } from "../packages/server/src/db/testing.ts";
import * as schema from "../packages/server/src/db/schema.ts";
import type { MessageDto, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";

import { expectReadable } from "./web/contrast.ts";
import { describeWeb, webTests } from "./web/harness.ts";

// It makes an agent and a channel under fixed names.
const it = webTests({ ownPier: true });

const look = (of: Locator) => of.evaluate((el) => {
  const { borderTopWidth, backgroundColor, fontSize } = el.ownerDocument.defaultView!.getComputedStyle(el);
  return { border: borderTopWidth, filled: backgroundColor !== "rgba(0, 0, 0, 0)", size: parseFloat(fontSize) };
});

/** Where a click goes at the right end of a message's text, level with `at`: a bubble or a line may end long before it. */
const opensBeside = async (page: Page, at: Locator, seq: number) => {
  // `elementFromPoint` finds nothing below the edge of the list.
  await at.scrollIntoViewIfNeeded();
  const text = (await page.locator(`li[data-conv-seq="${seq}"] [data-reply-bar-row]`).boundingBox())!;
  const box = (await at.boundingBox())!;
  return page.evaluate(`document.elementFromPoint(${text.x + text.width - 8}, ${box.y + box.height / 2})?.closest("a")?.getAttribute("href") ?? null`);
};

describeWeb("A Task's line under the message it was made from in WebKit", () => {
  it("follows what its agent says and the pull request it waits on, here and in Threads, with no reload", async ({
    web: { api, browser, database, server, signIn, workspace },
  }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const say = async (target: string, content: string, token?: string) => {
      const path = `/api/conversations/${encodeURIComponent(target)}/messages`;
      await api("GET", `${path}?limit=50`, undefined, token).catch(() => undefined);
      return (await api<{ message: MessageDto }>("POST", path, { content }, token)).message;
    };
    const asked = await say(channel, "Could an export hold 5,000 rows?");
    const { task } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Larger exports", home: channel, assignee: agent.handle, from_message: { target: channel, seq: asked.conv_seq },
    });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    const number = Number(task.ref.slice(2));
    await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: task.workroom_conversation_id, leaseExpiresAt: new Date(Date.now() + 600_000) }));
    await say(`${channel}:${asked.conv_seq}`, "I would like it this week.");

    const desktop = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const phone = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const [page, threads] = [await desktop.newPage(), await phone.newPage()];
      await Promise.all([signIn(page), signIn(threads)]);
      await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
      await threads.goto(`${server.url}/#/threads?view=all`, { waitUntil: "networkidle" });
      const lines = [page.locator(`a[data-origin-task="${task.ref}"]`), threads.locator(`[data-thread-task="${task.ref}"]`)];
      const reads = async (words: string | RegExp, channelWords = words) => {
        await Promise.all(lines.map((line, index) => expect.poll(async () => (await line.textContent()) ?? "", { timeout: 10_000 }).toMatch(index === 0 ? channelWords : words)));
      };
      await reads(/working on it/);
      // The reply and the Task have the same source and their own destinations. Each has a shape of its own (T-1694):
      // a filled bubble as wide as its words, and an outlined stub with the mark and the number.
      const source = page.locator(`li[data-conv-seq="${asked.conv_seq}"]`);
      const reply = source.locator("a[data-reply-bar]");
      const body = (await source.locator(".message-prose").boundingBox())!;
      const frame = (await reply.boundingBox())!;
      const progress = (await lines[0]!.boundingBox())!;
      expect(frame.x).toBeGreaterThan(body.x);
      expect(frame.x + frame.width).toBeLessThan(body.x + body.width - 200);
      expect(progress.x).toBe(frame.x);
      expect(progress.y).toBeGreaterThanOrEqual(frame.y + frame.height);
      const stub = lines[0]!.locator(":scope > :first-child");
      const [said, bubble, ticket] = [await look(source.locator(".message-prose")), await look(reply), await look(stub)];
      expect([said.border, bubble.border, ticket.border]).toEqual(["0px", "0px", "1px"]);
      expect([said.filled, bubble.filled]).toEqual([false, true]);
      expect(said.size).toBeGreaterThan(bubble.size);
      expect(bubble.size).toBeGreaterThan(ticket.size);
      expect(await stub.innerText()).toBe(task.ref);
      expect(await stub.locator('[data-pier-icon="working"]').count()).toBe(1);
      expect(await lines[1]!.locator(":scope > :first-child").textContent()).toBe(task.ref);

      // A message says how far it is, though the Run's state has not changed; the next one takes its place.
      await say(task.ref, "TL;DR: The server part is done.", agent.token);
      await reads(/just now “The server part is done\.”/, /“The server part is done\.” just now/);
      await say(task.ref, `The page is next: ${"a progress bar, a way to stop it, and what to say when it fails; ".repeat(3)}`, agent.token);
      await reads(/just now “The page is next/, /“The page is next.*” just now/);

      // One line with room above and below the words, within the phone's width.
      for (const [width, line] of [[1280, lines[0]!], [375, lines[1]!]] as const) {
        const box = (await line.boundingBox())!;
        expect(box.height).toBeLessThanOrEqual(25);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }

      // The Run ends with a pull request open: from its first event on, the line says so. It is written here behind the
      // server's back, which else names the Task itself (web/changeEvents.test.ts); a label has it do so.
      const named = (pr: string) => api("PATCH", `/api/tasks/${task.ref}`, { labels: { pr } });
      await database.db.insert(schema.taskWorkspaces).values({
        taskId: task.id, runnerId: workspace.runnerId, repoPath: "/repo", path: "/repo/export", branch: "export", madeBy: agent.id,
      });
      await database.db.update(schema.runs).set({ status: "stopped", leaseExpiresAt: null, endedAt: new Date() });
      await sayPrResult(database.db, number, "example/app#42", "watching", "a".repeat(40), "watches example/app#42");
      await named("opened");
      await reads(/PR #42 · CI\/review/);
      await sayPrResult(database.db, number, "example/app#42", `merged:${"b".repeat(40)}`, "a".repeat(40), "sees example/app#42 merged");
      await named("merged");
      await expect.poll(async () => (await lines[0]!.textContent()) ?? "").not.toContain("PR #42");

      // Folding the other branches by keyboard never follows the thread or the Task.
      for (let n = 1; n <= 5; n++) {
        await api("POST", "/api/tasks", { title: `Export part ${n}`, home: channel, from_message: { target: channel, seq: asked.conv_seq } });
      }
      const toggle = source.getByRole("button", { name: "+3", exact: true });
      await toggle.waitFor();
      const branches = source.locator("a[data-origin-task]");
      expect(await branches.count()).toBe(3);
      await toggle.press("Enter");
      await expect.poll(() => branches.count()).toBe(6);
      await source.getByRole("button", { name: "Show less" }).press("Space");
      await expect.poll(() => branches.count()).toBe(3);
      expect(await page.evaluate("location.hash")).toBe(hashForTarget(channel));
    } finally {
      await Promise.all([desktop.close(), phone.close()]);
    }
  }, 60_000);

  it("asks once where the thread's summary beside it gives the question, and in full where it does not", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const ask = async (title: string, note: string) => {
      const { message } = await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: title });
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, home: channel, assignee: agent.handle, from_message: { target: channel, seq: message.conv_seq } });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "approval", waiting_note: note }, agent.token);
      return { ref: task.ref, thread: `${channel}:${message.conv_seq}` };
    };
    const told = await ask("Ship 1.4", "May I ship 1.4?\nSix files changed.");
    const other = await ask("Announce it", "Does this wording go out?");
    // A reply after the question: the summary then gives the reply.
    await api("GET", `/api/conversations/${encodeURIComponent(other.thread)}/messages?limit=50`, undefined, agent.token);
    await api("POST", `/api/conversations/${encodeURIComponent(other.thread)}/messages`, { content: "The draft is in the Doc." }, agent.token);

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    try {
      const page = await context.newPage();
      await signIn(page);
      for (const [hash, line, row] of [[hashForTarget(channel), "data-origin-task", "li[data-conv-seq]"], ["#/threads?view=all", "data-thread-task", "li"]] as const) {
        await page.goto(`${server.url}/${hash}`, { waitUntil: "networkidle" });
        const [once, full] = [told.ref, other.ref].map((ref) => page.locator(`[${line}="${ref}"]`));
        await expect.poll(async () => (await once!.textContent())?.replace(/\s+/g, " ")).toMatch(/asks for approval <?\d+m$/);
        await expect.poll(async () => (await full!.textContent())?.replace(/\s+/g, " ")).toContain("asks for approval: Does this wording go out?");
        // The question itself stands in the summary, which opens the thread as the line opens the Task.
        expect((await page.locator(row).filter({ has: once! }).textContent())?.split("May I ship 1.4?")).toHaveLength(2);
      }
    } finally {
      await context.close();
    }
  }, 60_000);

  it("says nobody is on a Task its agent left, and never while the wakes cannot be read", async ({ web: { api, browser, database, server, signIn, workspace } }) => {
    const { agent } = workspace;
    const channel = `#${workspace.channelName}`;
    const { message } = await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Practise a restore." });
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Restore drill", home: channel, assignee: agent.handle, from_message: { target: channel, seq: message.conv_seq } });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
    const left = new Date(Date.now() - 3 * 3_600_000);
    await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id, status: "stopped", startedAt: left, lastTurnEndedAt: left, endedAt: new Date(left.getTime() + 60_000) }));

    const shows = async (readable: boolean) => {
      const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
      try {
        const page = await context.newPage();
        // No daemon is connected here, so its call for the brief would wait for one.
        await page.route(/\/api\/runs(\?|$)/, (route) => route.fulfill({ json: { runs: [], limits: [], queued: [] } }));
        if (!readable) await page.route(/\/api\/wakes(\?|$)/, (route) => route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "No." } } }));
        await signIn(page);
        await page.goto(`${server.url}/${hashForTarget(channel)}`, { waitUntil: "networkidle" });
        const line = page.locator(`a[data-origin-task="${task.ref}"]`);
        await line.waitFor();
        if (readable) await line.locator('[data-pier-icon="warning"]').waitFor({ timeout: 5_000 });
        return (await line.textContent())?.replace(/\s+/g, " ");
      } finally {
        await context.close();
      }
    };
    expect(await Promise.all([shows(true), shows(false)])).toEqual([`${task.ref} @${agent.handle} stopped 3h ago · no return set`, `${task.ref} @${agent.handle} in progress`]);
  }, 60_000);

  it("fits progress to the content under its message and leaves the action readable beside long names", async ({ web: { api, browser, database, server, signIn, workspace } }) => {
    const channel = `#${workspace.channelName}`;
    const long = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { handle: "release-captain", defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, made.id);
      return made;
    });
    const refs: string[] = [];
    // A long name, a short one and nobody.
    for (const [title, assignee] of [["Release notes", long.handle], ["Larger exports", workspace.agent.handle], ["Restore drill", undefined]] as const) {
      const { message } = await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: title });
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, home: channel, ...(assignee && { assignee }), from_message: { target: channel, seq: message.conv_seq } });
      refs.push(task.ref);
    }
    await api("PATCH", `/api/tasks/${refs[0]}`, { status: "in_progress" }, long.token);
    await api("PATCH", `/api/tasks/${refs[0]}`, { status: "waiting", waiting_on: "approval", waiting_note: "Does this wording go out?" }, long.token);

    const looks = async (size: object, hash: string, attribute: string) => {
      const context = await browser.newContext({ serviceWorkers: "block", ...size });
      try {
        const page = await context.newPage();
        await signIn(page);
        await page.goto(`${server.url}/${hash}`, { waitUntil: "networkidle" });
        const lines = refs.map((ref) => page.locator(`[${attribute}="${ref}"]`));
        await expect.poll(async () => (await lines[0]!.textContent()) ?? "").toContain("asks for approval");
        // Threads draws the first from the request it makes, and the others once the Tasks made from these messages are in.
        await expect.poll(() => Promise.all(lines.map((line) => line.locator(":scope > span").count()))).toEqual([4, 4, 4]);
        await expectReadable(page, `[${attribute}="${refs[0]}"]`, 3);
        const cells = await Promise.all(lines.map((line) => line.locator(":scope > span").evaluateAll((spans) => spans.map((span) => {
          const { left, right } = span.getBoundingClientRect();
          return { left: Math.round(left), right: Math.round(right) };
        }))));
        for (const [i, line] of cells.entries()) {
          const label = `${refs[i]} at ${JSON.stringify(size)}: ${JSON.stringify(line)}`;
          // The mark and the number are one stub.
          expect(line, label).toHaveLength(4);
          const extent = (await lines[i]!.boundingBox())!;
          expect(line[0]!.left, label).toBe(cells[0]![0]!.left);
          expect(line.at(-1)!.right, label).toBeLessThanOrEqual(Math.round(extent.x + extent.width));
          expect(extent.x + extent.width, label).toBeLessThanOrEqual(page.viewportSize()!.width);
          for (const [j, cell] of line.slice(1).entries()) expect(cell.left, label).toBeGreaterThanOrEqual(line[j]!.right);
        }
        expect(cells[2]!.at(-1)!.right).toBeLessThan(cells[0]!.at(-1)!.right);
        // The state's own words are whole: only what follows them may be cut.
        const words = lines[0]!.locator("[data-task-status]");
        expect(await words.evaluate((cell) => {
          const range = cell.ownerDocument.createRange();
          const text = cell.ownerDocument.createTreeWalker(cell, 4).nextNode()!;
          range.setStart(text, 0);
          range.setEnd(text, "asks for approval".length);
          return range.getBoundingClientRect().right <= cell.getBoundingClientRect().right + 0.5;
        })).toBe(true);
      } finally {
        await context.close();
      }
    };
    await Promise.all([
      looks({ viewport: { width: 1280, height: 800 } }, hashForTarget(channel), "data-origin-task"),
      looks({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true }, "#/threads?view=all", "data-thread-task"),
    ]);
  }, 60_000);

  it("shares one branch but opens the thread and the Task separately", async ({
    web: { api, workspace: { agent }, browser, signIn, server },
  }) => {
    const channel = "#shared-branch";
    await api("POST", "/api/channels", { name: channel.slice(1), private: false, members: [agent.handle] });
    const post = async (target: string, content: string, token?: string) =>
      (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
    const setup = async (question: string, extra: string) => {
      const { conv_seq: seq } = await post(channel, question);
      const { task } = await api<TaskResponse>("POST", "/api/tasks", {
        title: question, home: channel, assignee: agent.handle, from_message: { target: channel, seq },
      });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      const thread = `${channel}:${seq}`;
      await post(thread, `On it in ${task.ref}.${extra}`, agent.token);
      return { thread, ref: task.ref, seq };
    };
    const ack = await setup("Check the phone layout.", "");
    const promise = " I’ll stay with it through review and deployment.";
    const full = await setup("Follow this change.", promise);
    // A short reply that does not name the Task keeps a branch of its own.
    const { conv_seq: apartSeq } = await post(channel, "Check the tablet too.");
    const { task: apart } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Tablet", home: channel, assignee: agent.handle, from_message: { target: channel, seq: apartSeq },
    });
    await api("PATCH", `/api/tasks/${apart.ref}`, { status: "in_progress" }, agent.token);
    await post(`${channel}:${apartSeq}`, "OK", agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      const url = `${server.url}/${hashForTarget(channel)}`;
      await page.goto(url, { waitUntil: "networkidle" });
      const bar = page.locator(`a[data-reply-bar="${ack.seq}"]`);
      const progress = page.locator(`a[data-origin-task="${ack.ref}"]`);
      const promiseBar = page.locator(`a[data-reply-bar="${full.seq}"]`);
      const frames = page.locator(".reply-joined");
      await expect.poll(() => frames.count()).toBe(2);
      expect(await bar.locator("[data-reply-preview-line]").count()).toBe(0);
      expect(await bar.locator("[data-reply-count]").innerText()).toContain("1 reply");
      expect(await promiseBar.locator("[data-reply-preview-line]").textContent()).toContain(promise.trim());
      for (const width of [390, 320, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        for (const frame of await frames.all()) {
          // Not `scrollWidth`: the room beside the bubble belongs to its links. The phone's layout takes a frame to arrive.
          await expect.poll(() => frame.evaluate((el) => {
            const { right } = el.getBoundingClientRect();
            return [...el.querySelectorAll("*")].filter((part) => part.getBoundingClientRect().right > right + 0.5).length;
          })).toBe(0);
          expect(await frame.locator("[data-portrait]:visible").count()).toBe(1);
          expect(await frame.locator("a").count()).toBe(2);
        }
        await bar.click({ trial: true });
        await progress.getByText(ack.ref, { exact: true }).click({ trial: true });
        expect((await bar.boundingBox())!.height).toBeGreaterThanOrEqual(24);
        expect((await page.locator(`a[data-origin-task="${full.ref}"]`).boundingBox())!.height).toBeGreaterThanOrEqual(24);
        const count = (await bar.locator("[data-reply-count]").boundingBox())!;
        const heading = (await progress.getByText(ack.ref, { exact: true }).boundingBox())!;
        expect(heading.x + heading.width).toBeLessThan(count.x);
        // The room beside a bubble or a Task's line opens the same page as the link itself (T-655).
        const replyLink = page.locator(`a[data-reply-bar="${apartSeq}"]`);
        const taskLink = page.locator(`a[data-origin-task="${apart.ref}"]`);
        for (const [link, seq] of [[replyLink, apartSeq], [taskLink, apartSeq], [bar, ack.seq], [promiseBar, full.seq], [page.locator(`a[data-origin-task="${full.ref}"]`), full.seq]] as const) {
          expect(await opensBeside(page, link, seq), `${seq} at ${width}`).toBe(await link.getAttribute("href"));
        }
      }
      await progress.click();
      await page.locator("[data-side-pane]").getByText("Check the phone layout.", { exact: true }).first().waitFor();
      await page.goto(url, { waitUntil: "networkidle" });
      await bar.click();
      const pane = page.locator(`section[aria-label^="Thread under message ${ack.seq}"]`);
      await expect.poll(() => pane.innerText()).toContain(`On it in ${ack.ref}.`);
      await post(full.thread, "It fits at 320px.", agent.token);
      await expect.poll(() => promiseBar.textContent()).toContain("It fits at 320px.");
      await expect.poll(() => frames.count()).toBe(1);
      expect(await page.locator(`a[data-origin-task="${full.ref}"]`).count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 60_000);
});
