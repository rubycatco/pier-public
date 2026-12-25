import { randomUUID } from "node:crypto";

import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import type { DocResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";
import { createActor, createConversation, startRun } from "../packages/server/src/db/testing.ts";
import { seedNewerDocs } from "../packages/server/src/docs/testing.ts";
import { sidebarSize } from "../packages/web/src/sidebarWidth.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";
import type { WebStack } from "./web/stack.ts";

describeWeb("A channel's Docs", () => {
  it("starts the first Doc in the private channel and folder in the address", async ({ web }) => {
    const { browser, database, server, signIn, workspace } = web;
    const secret = await database.db.transaction(tx =>
      createConversation(tx, { kind: "private", name: `priv-${workspace.channelName}` }, [workspace.ownerId]),
    );
    const home = `#${secret.name}`;
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/docs?home=${encodeURIComponent(home)}&folder=start`, { waitUntil: "networkidle" });
      await page.getByLabel("Title of a new Doc").fill("First steps");
      await page.getByRole("link", { name: "All channels" }).first().click();
      expect(await page.getByLabel("Home channel of the new Doc").innerText()).toContain(home);
      const sent = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === "/api/docs");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      expect((await sent).postDataJSON()).toMatchObject({ title: "First steps", home, folder: "start" });
      await page.locator("[data-doc-masthead]").waitFor();
    } finally {
      await page.context().close();
    }
  }, 30_000);

  it("finds a channel's Doc beyond the workspace window and explains a limited search", async ({ web }) => {
    const { api, browser, database, server, signIn, workspace } = web;
    const home = `#${workspace.channelName}`;
    const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Older channel notes", home, content: "Old" });
    await seedNewerDocs(database.db, workspace.ownerId, 205);
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/docs?home=${encodeURIComponent(home)}`, { waitUntil: "networkidle" });
      await page.getByLabel("Search Docs").fill(doc.ref);
      const row = page.locator(`main [data-doc-row="${doc.ref}"]`);
      expect.soft(await row.count()).toBe(1);
      await page.getByRole("link", { name: "All channels" }).first().click();
      await page.getByLabel("Search Docs").fill(doc.ref);
      expect(await page.locator("main").innerText()).toContain("newest 200 Docs");
    } finally {
      await page.context().close();
    }
  }, 60_000);
});

const VIEWS = ["Chat", "Board", "Docs"] as const;

/**
 * A channel with all its header can hold: a long name, a guide, an agent at work in the channel, a thread with another
 * at work in it, and in that thread and in a Task a message to the owner they have not read.
 */
async function busyChannel({ api, database, workspace }: Pick<WebStack, "api" | "database" | "workspace">) {
  const leaseExpiresAt = new Date(Date.now() + 3_600_000);
  const channel = `#infrastructure-incident-${randomUUID().slice(0, 8)}` as const;
  const [inChannel, inThread] = await database.db.transaction(async (tx) => {
    const agents = [await createActor(tx, "agent"), await createActor(tx, "agent")] as const;
    const { id } = await createConversation(tx, { kind: "channel", name: channel.slice(1) }, [workspace.ownerId, ...agents.map((agent) => agent.id)]);
    await startRun(tx, workspace, { agentId: agents[0].id, targetConversationId: id, leaseExpiresAt });
    return agents;
  });
  const say = async (target: string, content: string) =>
    (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content }, inThread.token)).message;
  const { doc } = await api<DocResponse>("POST", "/api/docs", { title: "Read this first", home: channel, content: "Welcome" });
  await api("POST", `/api/channels/${channel.slice(1)}/guide`, { doc: doc.ref });
  const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Look at the header", home: channel });
  await say(task.ref, `@${workspace.owner.handle} It is 52 pixels high.`);
  const { conv_seq: seq } = await say(channel, "Is the header right?");
  const mention = () => say(`${channel}:${seq}`, `@${workspace.owner.handle} It fits now.`);
  const { conversation_id: thread } = await mention();
  await database.db.transaction((tx) => startRun(tx, workspace, { agentId: inThread.id, targetConversationId: thread, leaseExpiresAt }));
  return {
    channel, seq, mention, guide: doc.ref, inThread: inThread.handle,
    working: `@${inChannel.handle} is working; @${inThread.handle} is working in ${channel}:${seq}`,
  };
}

/** Looks every 50 ms. `waitFor` leaves up to half a second between two looks, which comes to over a second in the test below. */
const shown = (part: Locator) => expect.poll(() => part.isVisible()).toBe(true);

/** Every link and button in the header lies inside its page, with nothing over its middle, where a click goes. */
async function expectControlsInReach(page: Page, where: string) {
  const outOfReach = () => page.locator("main .channel-top").evaluate((top) => {
    const column = top.getBoundingClientRect();
    const controls = [...top.querySelectorAll("a, button")].filter((control) => control.checkVisibility({ visibilityProperty: true }));
    // The three views and one control more, or there was nothing to look at yet.
    if (controls.length < 4) return [`only ${controls.length} controls`];
    return controls.filter((control) => {
      const { left, right, top: upper, height, width } = control.getBoundingClientRect();
      return left < column.left || right > column.right || !control.contains(top.ownerDocument.elementFromPoint(left + width / 2, upper + height / 2));
    }).map((control) => control.getAttribute("aria-label") ?? control.textContent);
  });
  await expect.poll(outOfReach, { message: where }).toEqual([]);
}

describeWeb("A channel's header", () => {
  // One page and one sign-in for all of it, in a file that has a Pier: the browser tests share a cap on their time. It
  // goes last: before it did, the next test waited for a quiet network past its limit.
  it("keeps its parts in place on all three views, and every control in reach at every width (T-1762)", async ({ web }) => {
    const { browser, server, signIn } = web;
    const { channel, guide: doc, seq, mention, inThread, working: label } = await busyChannel(web);
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const top = page.locator("main .channel-top");
    const strip = top.locator(".channel-strip");
    const views = top.getByRole("navigation", { name: `What to show of ${channel}` });
    const guide = strip.getByRole("link", { name: `Guide ${doc}` });
    const working = top.locator("[aria-label*=working]:visible");
    const more = top.getByRole("button", { name: "More Board actions" });
    const open = async (view: string) => {
      await views.getByRole("link", { name: view, exact: true }).click();
      await expect.poll(() => views.locator("[aria-current=page]").allInnerTexts()).toEqual([view]);
      if (view === "Chat") await shown(working);
      if (view === "Board") await shown(more);
    };
    const resize = async (width: number) => {
      await page.setViewportSize({ width, height: 800 });
      // The sidebar takes its new width a frame or more after the window. Until then the views may be on a line of their
      // own, or everything 15px off, so wait for the width the page has in the end.
      const x = sidebarSize(width).width;
      await expect.poll(() => strip.boundingBox()).toMatchObject({ x, width: width - x });
      // A narrow page drops the guide first.
      expect(await guide.isVisible()).toBe(width === 1280);
    };
    const places = async () => {
      const [bar, title, tabs] = await Promise.all([strip, strip.getByRole("heading"), views].map((part) => part.boundingBox()));
      // What is painted behind the header, and behind the sidebar where there is one. All of it is painted at once, but
      // after the page took its new width: what is painted ends with where the header's part starts.
      const behind = page.locator("main .channel-top > .sky-strip[data-sky] > canvas");
      await expect.poll(() => behind.getAttribute("data-painted")).toMatch(new RegExp(` ${bar!.x}$`));
      const sky = await page.locator(".sky-strip[data-sky] > canvas").evaluateAll((all) => all.map((canvas) => canvas.dataset["painted"]));
      return { height: bar!.height, title: Math.round(title!.x), tabs: Math.round(tabs!.x), gap: bar!.y + bar!.height - tabs!.y - tabs!.height, sky };
    };
    /** One link for the work in the channel and in its thread, however little of its words there is room for. */
    const openThreadAtWork = async (words: string | RegExp) => {
      expect(await working.count()).toBe(1);
      expect(await working.getAttribute("aria-label")).toBe(label);
      expect(await working.innerText()).toMatch(words);
      await working.click();
      await expect.poll(() => decodeURIComponent(page.url())).toContain(`${channel.slice(1)}:${seq}`);
      // The thread has the channel's sky, beside it or over all of it.
      await page.locator("[data-side-pane] .sky-strip[data-sky]").waitFor();
      await page.getByRole("button", { name: "Close the thread" }).click();
      await working.waitFor();
    };
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${channel.slice(1)}`);
      await guide.waitFor();
      expect(await guide.getAttribute("title")).toBe("Read this first");
      const at: Record<string, Awaited<ReturnType<typeof places>>[]> = {};
      const guides: number[] = [];
      // Board and Docs load when they are first opened. The sky over the sidebar stays meanwhile.
      await page.locator("nav .sky-strip[data-sky]").waitFor();
      await page.evaluate(`{
        const sky = document.querySelector("nav .sky-strip");
        new MutationObserver(() => { if (!sky.hasAttribute("data-sky")) document.body.dataset.skyLost = location.hash; }).observe(sky, { attributes: true });
      }`);
      for (const [turn, view] of VIEWS.entries()) {
        await open(view);
        // Each view starts at the width the last one ended with: waiting for a new width takes the most time here.
        for (const width of turn % 2 === 0 ? [1280, 800] : [800, 1280]) {
          await resize(width);
          if (width === 1280) guides.push((await guide.boundingBox())!.x);
          (at[width] ??= []).push(await places());
          await expectControlsInReach(page, `${view} at ${width}px`);
        }
      }
      for (const [width, seen] of Object.entries(at)) {
        // The views fill the strip down to its 1px line, which the thick line under the open one covers.
        expect.soft(seen[0], width).toMatchObject({ height: 52, gap: 1 });
        expect.soft(seen, width).toEqual(VIEWS.map(() => seen[0]));
      }
      expect.soft(Math.max(...guides) - Math.min(...guides)).toBeLessThanOrEqual(1);
      expect.soft(await page.locator("body").getAttribute("data-sky-lost")).toBeNull();

      await open("Chat");
      await openThreadAtWork(/^$/);
      await resize(1280);
      await openThreadAtWork(`@${inThread} in #${seq}`);

      // Beside a pane as wide as it goes the views take a line of their own. The thread was read, so it needs a new message.
      await mention();
      await page.evaluate(() => {
        localStorage.setItem("pier.sidePaneLayout", "docked");
        localStorage.setItem("pier.sidePaneWidth", "4000");
      });
      await page.goto(`${server.url}/#/c/${channel.slice(1)}?pane=${encodeURIComponent(`/d/${doc}`)}`);
      await page.reload();
      await page.locator('[data-side-pane="docked"]').waitFor();
      await expect.poll(async () => (await top.boundingBox())!.width).toBe(320);
      await working.waitFor();
      await top.getByRole("button", { name: /unread/i }).waitFor();
      await top.getByRole("button", { name: "Details", exact: true }).waitFor();
      expect(await views.getByRole("link").allInnerTexts()).toEqual([...VIEWS]);
      await expectControlsInReach(page, "Chat in 320px");
      await page.goto(`${server.url}/#/board?home=${encodeURIComponent(channel)}&pane=${encodeURIComponent(`/d/${doc}`)}`);
      await shown(more);
      await expect.poll(async () => (await top.boundingBox())!.width).toBe(320);
      await expectControlsInReach(page, "Board in 320px");
      await top.getByRole("button", { name: "New Task" }).click();
      await shown(page.getByRole("dialog", { name: "New Task" }));
    } finally {
      await page.context().close();
    }
  }, 60_000);
});
