/**
 * End-to-end WebKit verification of what agents started with `pier bg`, in the conversation they started it in (T-1055):
 * - A thread shows a running process with the last line it wrote, read again by itself, then how it ended, without a
 *   message and without anything unread; unfolded, the end of its log in one click
 * - Output is read only while it is on screen: not for the channel beneath an open thread on a phone, nor for a
 *   conversation under a floating panel or behind a Task's Map, nor in a background tab
 * - A machine that went away does not leave it running, and nothing of its output is asked for
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { BackgroundOutputResponse, ConversationBackgroundDto, ReadMessagesResponse, RunsResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const PHONE = { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } as const;
const DESKTOP = { viewport: { width: 1280, height: 800 } } as const;
const THREAD = 'section[aria-label^="Thread under"]';
const STRIP = "[data-background-strip]";

/** Answers the page's questions about background processes from `processes`, and counts those about output by process. */
async function play(page: Page, state: { processes: ConversationBackgroundDto[]; lines: Record<string, string[]> }) {
  const asked: { id: string; lines: number }[] = [];
  await page.route("**/api/runs", (route) => route.fulfill({ json: { runs: [], limits: [], queued: [], background: state.processes } satisfies RunsResponse }));
  await page.route("**/api/background/*/output?*", (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/")[3] ?? "";
    const wanted = Number(url.searchParams.get("lines"));
    asked.push({ id, lines: wanted });
    const all = state.lines[id] ?? [];
    return route.fulfill({ json: { lines: all.slice(-wanted), truncated: all.length > wanted, log_path: `/home/ada/.pier/bg/keel/${id}.log` } satisfies BackgroundOutputResponse });
  });
  const socketOf = `(() => {
    const Native = window.WebSocket;
    window.__sockets = [];
    window.WebSocket = class extends Native { constructor(...args) { super(...args); window.__sockets.push(this); } };
  })()`;
  await page.addInitScript(socketOf);
  // Time goes on as it does, and can be moved ahead past the next reading.
  await page.clock.install();
  return {
    /** Past the time a running process's output is read again; what was asked for by then has arrived. */
    later: async () => {
      await page.clock.fastForward(6_000);
      await page.waitForTimeout(250);
    },
    asked,
    count: (id: string) => asked.filter((each) => each.id === id).length,
    /** As the server says when a process started, ended, or its machine came or went. */
    changed: () => page.evaluate(`for (const socket of window.__sockets) if (socket.readyState === 1) socket.dispatchEvent(new MessageEvent("message", { data: '{"type":"run:status"}' }))`),
  };
}

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

describeWeb("background processes where they were started, in WebKit (T-1055)", () => {
  it("shows a thread its deploy as it runs and how it ended, with the log a click away and nothing unread", async ({ web: { browser, server, signIn, workspace, api } }) => {
    const channel = `#${workspace.channelName}`;
    const messages = `/api/conversations/${encodeURIComponent(channel)}/messages`;
    const { message } = await api<SendMessageResponse>("POST", messages, { content: "Deploy it, please." });
    const thread = `${channel}:${message.conv_seq}`;
    await api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "Deploying now." }, workspace.agent.token);
    const { conversation } = await api<ReadMessagesResponse>("GET", `/api/conversations/${encodeURIComponent(thread)}/messages?peek=true`);

    for (const size of [PHONE, DESKTOP]) {
      const deploy: ConversationBackgroundDto = {
        id: "deploy",
        name: "deploy-4690",
        agent_handle: workspace.agent.handle,
        runner_name: "harbour",
        conversation_id: conversation?.id ?? "",
        started_at: minutesAgo(2),
        end: null,
        online: true,
      };
      const state = { processes: [deploy], lines: { deploy: Array.from({ length: 250 }, (_, index) => `step ${index + 1}`) } };
      const context = await browser.newContext({ ...size, serviceWorkers: "block" });
      const page = await context.newPage();
      const played = await play(page, state);
      try {
        await signIn(page);
        await page.goto(`${server.url}/#/c/${workspace.channelName}:${message.conv_seq}`);
        const strip = page.locator(`${THREAD} ${STRIP}`);
        await strip.waitFor();
        await expect.poll(() => strip.textContent()).toMatch(/deploy-4690.*2m \d+s.*step 250/);
        // One line asked for, and no more of the log, until someone opens it.
        expect(new Set(played.asked.map((each) => each.lines))).toEqual(new Set([1]));
        const unread = await page.title();

        // It wrote more: the line and the time go on by themselves.
        const before = await strip.locator("[data-background-state]").textContent();
        state.lines.deploy.push("Releasing the deploy lock...");
        await played.later();
        await expect.poll(() => strip.locator("[data-background-last]").textContent()).toBe("Releasing the deploy lock...");
        expect(await strip.locator("[data-background-state]").textContent()).not.toBe(before);

        await strip.locator("[data-background-toggle]").click();
        const log = strip.locator("[data-background-log]");
        await expect.poll(() => log.textContent()).toContain("step 200");
        expect(await log.textContent()).not.toContain("step 51\n");
        expect(await strip.textContent()).toContain("The last 200 lines.");
        expect(await page.evaluate(`(() => { const box = document.querySelector("[data-background-log]"); return box.scrollTop > 0 && box.scrollTop + box.clientHeight >= box.scrollHeight - 8; })()`)).toBe(true);

        // Its end: the last of the log is read once more, and then not again.
        state.lines.deploy.push("rollback: health check failed");
        state.processes = [{ ...deploy, end: { outcome: "exited", exit_code: 1, signal: null, ended_at: new Date(Date.parse(deploy.started_at) + 241_000).toISOString() } }];
        await played.changed();
        await expect.poll(() => strip.textContent()).toContain("Failed after 4m 1s · exit 1");
        await expect.poll(() => log.textContent()).toContain("rollback: health check failed");
        await strip.locator("[data-background-toggle]").click();
        await log.waitFor({ state: "detached" });
        const asked = played.count("deploy");
        await played.later();
        expect(played.count("deploy")).toBe(asked);
        expect(await strip.locator("[data-background-last]").count()).toBe(0);

        expect(await page.title()).toBe(unread);
        expect(await page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1")).toBe(true);
      } finally {
        await context.close();
      }
    }
    // Nothing was said in the thread for any of it.
    expect((await api<ReadMessagesResponse>("GET", `/api/conversations/${encodeURIComponent(thread)}/messages?peek=true`)).messages).toHaveLength(1);
  }, 60_000);

  it("reads no output for what cannot be seen: a covered channel, a hidden one, or a background tab", async ({ web: { browser, server, signIn, workspace, api } }) => {
    const channel = `#${workspace.channelName}`;
    const messages = `/api/conversations/${encodeURIComponent(channel)}/messages`;
    const { message } = await api<SendMessageResponse>("POST", messages, { content: "Run the site here." });
    const thread = `${channel}:${message.conv_seq}`;
    await api("POST", `/api/conversations/${encodeURIComponent(thread)}/messages`, { content: "Running." }, workspace.agent.token);
    const { conversation } = await api<ReadMessagesResponse>("GET", `/api/conversations/${encodeURIComponent(thread)}/messages?peek=true`);
    const running = (id: string, conversationId: string): ConversationBackgroundDto => ({
      id,
      name: id,
      agent_handle: workspace.agent.handle,
      runner_name: "laptop-ada.local",
      conversation_id: conversationId,
      started_at: minutesAgo(90),
      end: null,
      online: true,
    });
    // A wide, maximum-length handle must leave room for the process name and the log control on a phone.
    const processes = [{ ...running("site", workspace.channelId), agent_handle: "w".repeat(32) }, running("build", conversation?.id ?? "")];
    const lines = { site: ["GET / 200"], build: ["compiling"] };

    for (const [what, size] of [["hidden beneath the thread", PHONE], ["covered by the floating thread", DESKTOP]] as const) {
      const state = { processes, lines };
      const context = await browser.newContext({ ...size, serviceWorkers: "block" });
      const page = await context.newPage();
      const played = await play(page, state);
      const hide = (hidden: boolean) =>
        page.evaluate(
          hidden
            ? 'Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }); document.dispatchEvent(new Event("visibilitychange"))'
            : 'delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"))',
        );
      try {
        await signIn(page);
        await page.goto(`${server.url}/#/c/${workspace.channelName}:${message.conv_seq}`);
        await page.locator(`${THREAD} ${STRIP}`).waitFor();
        if (size === DESKTOP) await page.locator(THREAD).getByRole("button", { name: "Maximize thread" }).click();
        await expect.poll(() => played.count("build")).toBeGreaterThan(0);
        // From here on: the thread's is read again, the channel's is not.
        const [site, build] = [played.count("site"), played.count("build")];
        await played.later();
        await expect.poll(() => played.count("build")).toBeGreaterThan(build);
        expect(played.count("site"), what).toBe(site);

        // In a background tab neither is; back in view, the thread's is read at once.
        await hide(true);
        await page.waitForTimeout(300);
        const hidden = played.asked.length;
        await played.later();
        expect(played.asked.length, what).toBe(hidden);
        await hide(false);
        await expect.poll(() => played.asked.length, { timeout: 2_000 }).toBeGreaterThan(hidden);

        // The channel by itself shows its own again.
        await page.goto(`${server.url}/#/c/${workspace.channelName}`);
        await expect.poll(() => page.locator(`main ${STRIP}`).first().textContent()).toMatch(/site.*1h 30m.*GET \/ 200/);
        expect(played.count("site")).toBeGreaterThan(site);

        // Its machine goes away: not running any more, and its output is not asked for.
        state.processes = processes.map((process) => ({ ...process, online: false }));
        await played.changed();
        await expect.poll(() => page.locator(`main ${STRIP}`).first().textContent()).toContain("laptop-ada.local is offline · running when last seen");
        // The long state takes a line of its own instead of the name's room.
        expect(await page.evaluate(`[...document.querySelectorAll("main ${STRIP} [title=site]")].filter((name) => name.clientHeight > 0).every((name) => name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1)`), what).toBe(true);
        expect(await page.evaluate(`[...document.querySelectorAll("main ${STRIP} [data-background-toggle]")].every((line) => line.scrollWidth <= line.clientWidth + 1)`), what).toBe(true);
        const away = played.asked.length;
        await page.locator(`main ${STRIP} [data-background-toggle]`).first().click();
        await expect.poll(() => page.locator(`main ${STRIP}`).first().textContent()).toContain("Its log is on laptop-ada.local, which is not connected.");
        const process = page.locator('main [data-background-process="site"]:visible').first();
        expect(await process.evaluate((row) => row.scrollWidth <= row.clientWidth + 1), what).toBe(true);
        await played.later();
        expect(played.asked.length).toBe(away);
      } finally {
        await context.close();
      }
    }
  }, 60_000);

  it("asks once for a strip whose code cannot be loaded, though a channel and its thread both want it, and again when back", async ({ web: { browser, server, signIn, workspace, api } }) => {
    const channel = `#${workspace.channelName}`;
    const { message } = await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(channel)}/messages`, { content: "Run the docs here." });
    const thread = `/api/conversations/${encodeURIComponent(`${channel}:${message.conv_seq}`)}/messages`;
    await api("POST", thread, { content: "Running." }, workspace.agent.token);
    const { conversation } = await api<ReadMessagesResponse>("GET", `${thread}?peek=true`);
    const processes = [workspace.channelId, conversation?.id ?? ""].map(
      (conversationId): ConversationBackgroundDto => ({
        id: conversationId,
        name: "docs",
        agent_handle: workspace.agent.handle,
        runner_name: "harbour",
        conversation_id: conversationId,
        started_at: minutesAgo(1),
        end: null,
        online: true,
      }),
    );
    const context = await browser.newContext({ ...PHONE, serviceWorkers: "block" });
    const page = await context.newPage();
    await play(page, { processes, lines: {} });
    let broken = true;
    let loads = 0;
    let failures = 0;
    page.on("console", (line) => {
      if (line.text().startsWith("Failed to load lazy view")) failures += 1;
    });
    await page.route("**/assets/BackgroundStrip-*.js", async (route) => {
      loads += 1;
      if (!broken) return route.continue();
      // It fails once both wait for it.
      await page.locator(`${THREAD} textarea`).waitFor();
      await page.waitForTimeout(300);
      return route.abort();
    });
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/c/${workspace.channelName}:${message.conv_seq}`);
      await page.locator(`${THREAD} textarea`).waitFor();
      // Each is told that it failed, and neither asks again by itself.
      await expect.poll(() => failures, { timeout: 5_000 }).toBe(2);
      await page.waitForTimeout(1_000);
      expect(loads).toBeLessThanOrEqual(2);
      expect(await page.locator(STRIP).count()).toBe(0);

      broken = false;
      await page.evaluate('document.dispatchEvent(new Event("visibilitychange"))');
      await expect.poll(() => page.locator(STRIP).count()).toBe(2);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("reads no output while a Task shows its Map, nor for a page opened in a background tab", async ({ web: { browser, server, signIn, workspace, api } }) => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Deploy it" });
    const { conversation } = await api<ReadMessagesResponse>("GET", `/api/conversations/${task.ref}/messages?peek=true`);
    const state = {
      processes: [
        {
          id: "deploy",
          name: "deploy",
          agent_handle: workspace.agent.handle,
          runner_name: "harbour",
          conversation_id: conversation?.id ?? "",
          started_at: minutesAgo(1),
          end: null,
          online: true,
        },
      ],
      lines: { deploy: ["uploading"] },
    };
    const context = await browser.newContext({ ...DESKTOP, serviceWorkers: "block" });
    const page = await context.newPage();
    const played = await play(page, state);
    try {
      await signIn(page);
      const strip = page.locator(`main ${STRIP}`);
      await page.goto(`${server.url}/#/t/${task.ref}?v=links`);
      await strip.waitFor({ state: "attached" });
      await played.later();
      expect(played.asked).toEqual([]);
      await page.goto(`${server.url}/#/t/${task.ref}`);
      await expect.poll(() => strip.textContent()).toContain("uploading");

      await page.addInitScript('Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })');
      await page.reload();
      await strip.waitFor();
      const before = played.asked.length;
      await played.later();
      expect(played.asked.length).toBe(before);
      expect(await strip.locator("[data-background-last]").count()).toBe(0);
      await page.evaluate('delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"))');
      await expect.poll(() => strip.textContent()).toContain("uploading");
    } finally {
      await context.close();
    }
  }, 60_000);
});
