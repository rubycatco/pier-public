/**
 * Whom a draft is for, said above the box to write in before it is sent (T-1137), in WebKit on a desktop (1280x800)
 * and a phone (390x844, touch):
 *
 * 1. In a channel nobody watches, a draft that names nobody says, in amber, that no agent will be woken; naming the
 *    agent turns the line into `Goes to @agent`; an empty box says nothing.
 * 2. In the thread where a Task reports, a reply that names nobody says it goes to whoever has the Task, in that Task
 *    (T-1097); once sent, the receipt under it names the same agent.
 * 3. On a phone the line fits the width.
 * 4. tibo's review (T-1137:27): a Task that reports in the thread while the reply is written takes the line over without
 *    another key pressed; a mention taken out stops showing at once, not after the next answer; an archived agent is
 *    left out, and its own notice says only that it will not be woken.
 * 5. tibo's review (T-1137:57), with nothing typed: a thread's one follower taken out of a private channel leaves the
 *    reply for nobody; an agent named in a private channel and then taken out of it is said to be added back; one who
 *    joins the channel is among `@all` in a thread.
 * 6. Codex on 5573944: asked again while newer names wait to settle, the page asks about the draft its answer is for, so
 *    going back to those names shows whom that draft goes to, not the newer one.
 *
 * `PIER_SHOTS=<dir>` saves screenshots there.
 */

import { join } from "node:path";

import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { expect } from "vitest";

import type { SendMessageResponse, TaskDto } from "../packages/shared/src/protocol/index.ts";
import { createActor, joinConversation, type TestActor } from "../packages/server/src/db/testing.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const shots = process.env.PIER_SHOTS;
const shoot = async (page: Page, name: string): Promise<void> => {
  if (shots !== undefined) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
};

const line = (page: Page): Locator => page.locator("[data-send-preview]");
const box = (page: Page): Locator => page.locator("[data-composer-box] textarea").last();
const notice = (page: Page): Locator => page.locator("[data-mention-notice]");

/** A desktop page, signed in. */
async function desktop(browser: Browser, signIn: (page: Page) => Promise<void>): Promise<{ readonly context: BrowserContext; readonly page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  const page = await context.newPage();
  await signIn(page);
  return { context, page };
}

/** Opens a thread and gives the box to reply in, once it is there. */
async function openThread(page: Page, url: string): Promise<Locator> {
  await page.goto(url, { waitUntil: "networkidle" });
  const reply = box(page);
  await expect.poll(() => reply.getAttribute("placeholder")).toContain("Reply");
  return reply;
}

describeWeb("whom a draft is for, before it is sent (T-1137)", () => {
  let channel = "";
  let topicSeq = 0;
  let task: TaskDto;
  let other: TestActor;
  let archived: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    channel = `#${workspace.channelName}`;
    ({ other, archived } = await database.db.transaction(async (tx) => {
      const made = {
        other: await createActor(tx, "agent", { runtime: "codex" }),
        archived: await createActor(tx, "agent", { runtime: "claude", archivedAt: new Date() }),
      };
      await joinConversation(tx, workspace.channelId, made.other.id);
      await joinConversation(tx, workspace.channelId, made.archived.id);
      return made;
    }));
    const topic = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Deploy it if no issues" });
    topicSeq = topic.message.conv_seq;
    ({ task } = await api<{ readonly task: TaskDto }>("POST", "/api/tasks", {
      title: "Deploy #4691",
      assignee: workspace.agent.handle,
      from_message: { target: channel, seq: topicSeq },
    }));
  });

  it("says no agent will be woken by a draft that names nobody, and whom it goes to once it names someone, on a desktop", async ({ web: { browser, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    try {
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      expect(await line(page).count()).toBe(0);

      await box(page).fill("since CI budget is over, let's move all to selfhost aws runner");
      await expect.poll(() => line(page).getAttribute("data-send-preview")).toBe("amber");
      expect(await line(page).textContent()).toBe("No agent will be woken. Mention one with @.");
      await shoot(page, "desktop-nobody");

      await box(page).fill(`@${workspace.agent.handle} since CI budget is over, let's move all to selfhost aws runner`);
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);
      expect(await line(page).getAttribute("data-send-preview")).toBe("quiet");
      await shoot(page, "desktop-named");

      await box(page).fill("");
      await expect.poll(() => line(page).count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("says a reply where a Task reports goes to that Task, and the receipt says the same once it is sent", async ({ web: { browser, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    try {
      // The thread opens beside the channel: its box is the last one.
      const reply = await openThread(page, `${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${topicSeq}`)}`);
      await reply.fill("Hold on");
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle} in ${task.ref}`);
      await shoot(page, "desktop-thread");
      await reply.press("Enter");
      await expect.poll(() => line(page).count()).toBe(0);
      await expect
        .poll(() => page.locator('[aria-label^="Receipts:"]').last().getAttribute("aria-label"))
        .toContain(`@${workspace.agent.handle}`);
    } finally {
      await context.close();
    }
  });

  it("fits the line on a phone", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      await box(page).fill("anyone around?");
      await expect.poll(() => line(page).getAttribute("data-send-preview")).toBe("amber");
      await shoot(page, "phone-nobody");
      await box(page).fill(`@${workspace.agent.handle} anyone around?`);
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);
      await shoot(page, "phone-named");
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(true);
    } finally {
      await context.close();
    }
  });

  it("follows a Task that reports in the thread while the reply waits (T-1137:27)", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    try {
      // A topic of its own, with one Task reporting in its thread.
      const topic = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Plan the import" });
      const made = (title: string, assignee: string) =>
        api<{ readonly task: TaskDto }>("POST", "/api/tasks", { title, assignee, from_message: { target: channel, seq: topic.message.conv_seq } });
      const first = (await made("Plan the import", workspace.agent.handle)).task;
      const reply = await openThread(page, `${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${topic.message.conv_seq}`)}`);
      await reply.fill("Hold on");
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle} in ${first.ref}`);

      // Another Task reports there while the reply waits: the line follows, with nothing typed.
      const second = (await made("Plan the export", other.handle)).task;
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${other.handle} in ${second.ref}`);
    } finally {
      await context.close();
    }
  });

  it("stops showing a mention taken out at once, not after the next answer (T-1137:27)", async ({ web: { browser, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    try {
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      await box(page).fill(`@${workspace.agent.handle} anyone around?`);
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);
      await box(page).fill("anyone around?");
      expect(await line(page).count()).toBe(0);
      await expect.poll(() => line(page).textContent()).toBe("No agent will be woken. Mention one with @.");
    } finally {
      await context.close();
    }
  });

  it("leaves out an archived agent, whose own notice says only that it will not be woken (T-1137:27)", async ({ web: { browser, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    try {
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      await box(page).fill(`@${archived.handle} are you there?`);
      await expect.poll(() => notice(page).textContent()).toBe(`@${archived.handle} is archived: it will not be woken.`);
      await expect.poll(() => line(page).textContent()).toBe("No agent will be woken. Mention one with @.");
      await box(page).fill(`@${archived.handle} @${workspace.agent.handle} are you there?`);
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);
      expect(await notice(page).textContent()).toBe(`@${archived.handle} is archived: it will not be woken.`);
      await shoot(page, "desktop-archived-mixed");
    } finally {
      await context.close();
    }
  });

  it("follows who is in a private channel while a reply in its thread, or a mention in it, waits (T-1137:57)", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    try {
      const name = "sealed";
      const sealed = `#${name}`;
      const members = `/api/channels/${name}/members`;
      await api("POST", "/api/channels", { name, private: true, members: [workspace.agent.handle] });
      const topic = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(sealed)}/messages`, { content: "Rotate the keys" });
      const thread = `${sealed}:${topic.message.conv_seq}`;
      await api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "Starting now" });
      await api("POST", `/api/conversations/${encodeURIComponent(thread)}/watch`, { handle: workspace.agent.handle, on: true });

      // Its one follower leaves the channel: the reply goes to nobody, with nothing typed.
      const reply = await openThread(page, `${server.url}/#/c/${encodeURIComponent(`${name}:${topic.message.conv_seq}`)}`);
      await reply.fill("Go ahead");
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);
      await api("DELETE", `${members}/${workspace.agent.handle}`);
      await expect.poll(() => line(page).textContent()).toBe("No agent will be woken. Mention one with @.");
      await reply.fill("");

      // Named in the channel and then taken out of it: sending now adds it back, with the full history.
      await api("POST", members, { handles: [workspace.agent.handle] });
      await page.goto(`${server.url}/#/c/${encodeURIComponent(name)}`, { waitUntil: "networkidle" });
      await box(page).fill(`@${workspace.agent.handle} Go ahead`);
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);
      expect(await notice(page).count()).toBe(0);
      await api("DELETE", `${members}/${workspace.agent.handle}`);
      await expect.poll(() => notice(page).textContent()).toBe(`Sending this adds @${workspace.agent.handle} to ${sealed}, where they can read its full history.`);
    } finally {
      await context.close();
    }
  });

  it("names whoever joins the channel for @all in a thread, with nothing typed (T-1137:57)", async ({ web: { api, browser, database, server, signIn, workspace } }) => {
    const { context, page } = await desktop(browser, signIn);
    const newcomer = await database.db.transaction((tx) => createActor(tx, "agent", { runtime: "codex" }));
    const members = `/api/channels/${encodeURIComponent(workspace.channelName)}/members`;
    try {
      const topic = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Release notes are up" });
      // A thread that exists already: one that does not yet is asked again on anything said anywhere.
      await api("POST", `/api/conversations/${encodeURIComponent(`${channel}:${topic.message.conv_seq}`)}/messages`, { content: "Typos fixed" });
      const reply = await openThread(page, `${server.url}/#/c/${encodeURIComponent(`${workspace.channelName}:${topic.message.conv_seq}`)}`);
      await reply.fill("@all review please");
      await expect.poll(() => line(page).textContent()).toContain(`@${workspace.agent.handle}`);
      expect(await line(page).textContent()).not.toContain(`@${newcomer.handle}`);
      await api("POST", members, { handles: [newcomer.handle] });
      await expect.poll(() => line(page).textContent()).toContain(`@${newcomer.handle}`);
    } finally {
      await api("DELETE", `${members}/${newcomer.handle}`);
      await context.close();
    }
  });

  it("asks again about the draft its answer is for while newer names wait to settle (Codex on 5573944)", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const asked: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/messages/preview")) asked.push((request.postDataJSON() as { readonly content: string }).content);
    });
    try {
      await page.clock.install();
      await signIn(page);
      await page.goto(`${server.url}/#/c/${encodeURIComponent(workspace.channelName)}`, { waitUntil: "networkidle" });
      const agentDraft = `@${workspace.agent.handle} who has the runner?`;
      await box(page).fill(agentDraft);
      await expect.poll(() => line(page).textContent()).toBe(`Goes to @${workspace.agent.handle}`);

      // Time stands still, so the newer names never settle; what is said in the channel meanwhile asks again.
      await page.clock.pauseAt(Date.now() + 1000);
      asked.length = 0;
      await box(page).fill(`@${other.handle} who has the runner?`);
      await api("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "The runner moved" });
      // A few milliseconds at a time, well short of the 300 the names wait, for the page to take the news in.
      const after = async <T>(read: () => Promise<T> | T): Promise<T> => {
        await page.clock.runFor(5);
        return read();
      };
      await expect.poll(() => after(() => asked.length)).toBeGreaterThan(0);
      expect(asked.every((content) => content === agentDraft)).toBe(true);

      await box(page).fill(agentDraft);
      await expect.poll(() => after(() => line(page).textContent())).toBe(`Goes to @${workspace.agent.handle}`);
    } finally {
      await context.close();
    }
  });
});
