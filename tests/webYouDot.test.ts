/** The red dot (T-1692): one for each thing that waits on the reader, held to the question's last letter, gone with the answer. */
import { expect } from "vitest";

import * as schema from "../packages/server/src/db/schema.ts";
import { createActor } from "../packages/server/src/db/testing.ts";
import type { TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { hashForTarget } from "../packages/web/src/routeHash.ts";
import { expectReadable } from "./web/contrast.ts";
import { describeWeb, type WebApi, webTest as it } from "./web/harness.ts";
import { buildSolidPng } from "./web/png.ts";
import { taskReportHelpers } from "./web/taskReports.ts";

/** Whether the dot sits on the line of the letter it follows: drawn with it in one box, one line tall. */
const ONE_LINE = `[...document.querySelectorAll(".asked-end")].every((end) => end.getClientRects().length === 1)`;

/**
 * For the end of a test, passed or failed: CI runs a failed test once more on the same Pier, where a second question of the
 * same name is in its way, and Activity leaves the words of a question out of its row once more than three wait.
 */
const cancel = (api: WebApi, ...refs: readonly string[]) =>
  Promise.all(refs.map((ref) => api("PATCH", `/api/tasks/${ref}`, { status: "canceled" })));

describeWeb("The red dot", () => {
  it("marks each request to the reader and leaves with its answer", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn, workspace: { owner, agent } } }) => {
    const ask = async (title: string, body: Record<string, unknown>) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_for: owner.handle, ...body }, agent.token);
      return task.ref;
    };
    const question = "Which of these three names should the next release carry, and may I use it today?";
    const answer = await ask("Name the release", {
      waiting_on: "answer", waiting_note: "All three are free.", waiting_questions: [{ text: question, options: [{ text: "Tern" }, { text: "Plover" }] }],
    });
    const approval = await ask("Ship the release", { waiting_on: "approval", waiting_note: "可以现在发布这个版本吗？检查都通过了。" });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board?view=decisions`);
      const queue = page.getByRole("navigation", { name: "Decision queue" });
      const row = (title: string) => queue.locator('button, [aria-current="true"]', { hasText: title });
      const dots = page.locator(".decision-layout .asked-end");
      for (const title of ["Name the release", "Ship the release"]) await row(title).getByRole("img", { name: "Waits on you" }).waitFor();

      await row("Ship the release").click();
      await expect.poll(() => dots.allTextContents()).toEqual(["？"]);
      await row("Name the release").click();
      await expect.poll(() => dots.allTextContents()).toEqual(["?"]);
      for (let width = 330; width <= 450; width += 8) {
        await page.setViewportSize({ width, height: 800 });
        expect(await page.evaluate(ONE_LINE), `${width}px`).toBe(true);
      }
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator(".decision-answer [data-question-option=Tern]").click();
      await expect.poll(() => dots.allTextContents()).toEqual(["？"]);
      await expect.poll(() => page.getByRole("img", { name: "Waits on you" }).count()).toBeLessThanOrEqual(1);

      // A picked line is lighter in the dark scheme, and its red words keep 4.5:1 there too.
      await page.goto(`${server.url}/#/board`);
      await page.locator(`[data-task-card="${approval}"]`).waitFor();
      await expectReadable(page, '[data-desk-section="requests"]', 5);
    } finally {
      await context.close();
      await cancel(api, answer, approval);
    }
  });

  it("is only for the person asked, and leaves with Later", { timeout: 90_000 }, async ({ web: { api, browser, database, server, signIn, workspace } }) => {
    const { owner, agent, channelId, channelName, runnerId } = workspace;
    const [member, admin] = await database.db.transaction(async (tx) => {
      const person = await createActor(tx, "human", { role: "member" });
      await tx.insert(schema.conversationMembers).values({ conversationId: channelId, actorId: person.id });
      return [person, await createActor(tx, "agent", { role: "admin", defaultRunnerId: runnerId, runtime: "claude" })] as const;
    });
    const channel = `#${channelName}`;
    const { post, update, makeTask } = taskReportHelpers(api, agent, channel);
    const root = await post(channel, "Ship it when it is ready.");
    const thread = `${channel}:${root.conv_seq}`;
    const ref = await makeTask(root.conv_seq, "Ship the release");
    await update(ref, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I ship?" });
    await api("POST", `/api/conversations/@${owner.handle}/requests`, {
      action: { kind: "create_agent", handle: "review-one", runtime: "claude", runner: `laptop-${owner.handle}` }, reason: "Review the release.",
    }, admin.token);

    const cards = [[thread, `[data-projection-waiting="${ref}"]`], [ref, `[data-task-waiting="${ref}"]`]] as const;
    const message = [`@${admin.handle}`, '[data-request="open"]'] as const;
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const others = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const dots = async (page: Awaited<ReturnType<typeof context.newPage>>, places: readonly (readonly [string, string])[], count: number) => {
        for (const [target, card] of places) {
          await page.goto(`${server.url}/${hashForTarget(target)}`);
          await page.locator(card).first().waitFor();
          await expect.poll(() => page.locator(card).first().locator("[data-you-dot]").count(), { message: target }).toBe(count);
        }
      };
      const theirs = await others.newPage();
      await signIn(theirs, member.token);
      await dots(theirs, cards, 0);

      const page = await context.newPage();
      await signIn(page);
      await dots(page, [...cards, message], 1);
      await page.goto(`${server.url}/#/activity`);
      const waiting = page.getByRole("region", { name: "Waiting on you" });
      for (const name of [ref, message[0]]) {
        await waiting.locator(`[data-later-menu="${name}"]`).click();
        await page.getByRole("menuitem", { name: "1 hour" }).click();
        await waiting.locator(`[data-request-target="${name}"]`).waitFor({ state: "detached" });
      }
      await dots(page, [...cards, message], 0);
    } finally {
      await Promise.all([context.close(), others.close()]);
      await cancel(api, ref);
    }
  });

  it("follows the question under a row of pictures, and stays off a row in red words", { timeout: 60_000 }, async ({ web: { api, browser, server, signIn, workspace: { owner, agent } } }) => {
    const start = async (title: string) => {
      const { task } = await api<TaskResponse>("POST", "/api/tasks", { title, assignee: agent.handle });
      await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, agent.token);
      return task.ref;
    };
    const wait = (ref: string, body: Record<string, unknown>) =>
      api("PATCH", `/api/tasks/${ref}`, { status: "waiting", waiting_for: owner.handle, ...body }, agent.token);
    const [pictures, quick] = [await start("Compare the pages"), await start("Pick a layout")];
    const markdown = await Promise.all(["before", "after"].map(async (name) => {
      const upload = await fetch(`${server.url}/api/attachments?to=${pictures}&name=${name}.png`, {
        method: "POST", headers: { authorization: `Bearer ${agent.token}`, "content-type": "image/png" }, body: new Uint8Array(buildSolidPng(600, 400)),
      });
      return (await upload.json() as { attachment: { markdown: string } }).attachment.markdown;
    }));
    await wait(pictures, { waiting_on: "approval", waiting_note: `${markdown.join("\n")}\n\nWhich looks better?` });
    await wait(quick, { waiting_on: "answer", waiting_note: "Which layout?", waiting_options: [{ text: "List" }, { text: "Grid" }] });
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/${hashForTarget(pictures)}`);
      const card = page.locator(`[data-task-waiting="${pictures}"]`);
      await expect.poll(() => card.locator("p:has(> [data-you-dot])").allTextContents()).toEqual(["Which looks better?"]);
      expect(await card.locator(".chat-images").count()).toBe(1);
      // Each picture is there only once it has been fetched.
      await expect.poll(() => card.locator(".chat-images img").count()).toBe(2);

      await page.goto(`${server.url}/#/activity`);
      const row = page.locator(`[data-request-target="${quick}"]`);
      await row.locator("b", { hasText: "Which layout?" }).waitFor();
      expect(await row.locator("[data-you-dot]").count()).toBe(0);
    } finally {
      await context.close();
      await cancel(api, pictures, quick);
    }
  });
});
