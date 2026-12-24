import { expect } from "vitest";

import type { BackgroundOrigin, ConversationBackgroundDto, RunsResponse, SendMessageResponse, TaskResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();
const exited = (code: number, seconds: number) => ({ outcome: "exited" as const, exit_code: code, ended_at: secondsAgo(seconds), signal: null });

describeWeb("Background processes on the Board (T-1069)", () => {
  it("keeps the summary clear of the all-clear scene and opens its list below both (T-1214)", { timeout: 60_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Preview the page", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
    const process = (name: string, end: ConversationBackgroundDto["end"], online = true): ConversationBackgroundDto => ({
      id: name, name, agent_handle: workspace.agent.handle, runner_name: "harbour", conversation_id: task.workroom_conversation_id,
      origin: { target: task.ref, home_id: null, tasks: [task] }, online, started_at: secondsAgo(240), end,
    });
    // One of each state makes the longest summary.
    const background = [process("dev", null), process("watch", null, false), process("lint", exited(0, 120)), process("check", exited(1, 60))];
    // 922px leaves the desk 642px wide beside the sidebar, just above where the summary shares the scene's row. At 1600 the
    // overview has two columns (T-1336), and the left one is 865px wide.
    for (const width of [922, 1600]) {
      const context = await browser.newContext({ viewport: { width, height: 740 }, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        await page.route("**/api/runs", (route) => route.fulfill({ json: { runs: [], limits: [], queued: [], background } satisfies RunsResponse }));
        await signIn(page);
        await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
        const summary = page.locator("[data-board-background] summary");
        await expect.poll(() => summary.textContent()).toMatch(/1 failed.*1 running.*1 ended.*1 not heard from/);
        const requests = page.locator('[data-desk-section="requests"]');
        const clear = (await requests.locator("[data-all-clear]").boundingBox())!;
        const scene = (await requests.locator("[data-all-clear] > [aria-hidden=true]").boundingBox())!;
        const sentence = (await requests.getByText("Nothing waits on you.").boundingBox())!;
        const closed = (await summary.boundingBox())!;
        expect(closed.x).toBeGreaterThanOrEqual(scene.x + scene.width);
        expect(closed.y).toBeGreaterThanOrEqual(sentence.y + sentence.height);
        // With room, it stays one line on the scene's bottom line.
        if (width === 1600) expect(closed.y + closed.height).toBeCloseTo(clear.y + clear.height, 0);
        await summary.click();
        const list = page.locator("[data-board-background]").getByRole("list");
        await list.waitFor();
        const open = (await summary.boundingBox())!;
        expect(open.x).toBeCloseTo(closed.x, 0);
        expect(open.y).toBeCloseTo(closed.y, 0);
        expect((await list.boundingBox())!.y).toBeGreaterThanOrEqual(Math.max(clear.y + clear.height, open.y + open.height));
      } finally {
        await context.close();
      }
    }
  });

  it("links workrooms, threads and channels without changing the ball, requesting logs or adding requests", { timeout: 90_000 }, async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const channel = `#${workspace.channelName}`;
    const post = async (target: string, content: string) =>
      (await api<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content })).message;
    const root = await post(channel, "Check the release.");
    const thread = `${channel}:${root.conv_seq}`;
    const reply = await post(thread, "Deploying.");
    const { task: dev } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Preview the full page on the staging server and compare it with the last release", assignee: workspace.agent.handle,
    });
    const { task: ship } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Ship the page", assignee: workspace.owner.handle, from_message: { target: channel, seq: root.conv_seq },
    });
    for (const task of [dev, ship]) await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });

    const earlier = await post(channel, "Check the previous release.");
    const previous = `${channel}:${earlier.conv_seq}`;
    const check = await post(previous, "Checking.");
    const { task: closed } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Verify the release", assignee: workspace.agent.handle, from_message: { target: previous, seq: check.conv_seq },
    });
    await api("PATCH", `/api/tasks/${closed.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${closed.ref}`, { status: "done", result: "The release needs a fix." }, workspace.agent.token);

    const now = Date.now();
    const ago = (seconds: number) => new Date(now - seconds * 1_000).toISOString();
    const process = (name: string, conversation_id: string, origin: BackgroundOrigin): ConversationBackgroundDto => ({
      id: name, name, agent_handle: workspace.agent.handle, runner_name: "harbour", conversation_id, origin,
      online: true, started_at: ago(240), end: null,
    });
    const background: ConversationBackgroundDto[] = [
      process("dev", dev.workroom_conversation_id, { target: dev.ref, home_id: null, tasks: [dev] }),
      process("deploy", reply.conversation_id, { target: thread, home_id: workspace.channelId, tasks: [ship] }),
      process("watch", workspace.channelId, { target: channel, home_id: workspace.channelId, tasks: [] }),
      { ...process("check", check.conversation_id, { target: previous, home_id: workspace.channelId, tasks: [closed] }),
        end: { outcome: "exited", exit_code: 1, ended_at: ago(60), signal: null } },
    ];
    // At 1280 the overview's left column (T-1336) is too narrow for the summary beside the all-clear scene: 1600 has room.
    for (const width of [1600, 320]) {
      const mobile = width < 640;
      const context = await browser.newContext({ viewport: { width, height: 800 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: "block" });
      try {
        const page = await context.newPage();
        let runs: RunsResponse["runs"] = [];
        await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, limits: [], queued: [], background } satisfies RunsResponse }));
        let logs = 0;
        await page.route("**/api/background/**", (route) => {
          logs++;
          return route.fulfill({ json: { lines: [], truncated: false, log_path: null } });
        });
        await signIn(page);
        const board = `${server.url}/#/board`;
        await page.goto(board, { waitUntil: "networkidle" });
        const fold = page.locator("[data-board-background]");
        const summary = fold.locator("summary");
        const row = page.locator('[data-desk-section="nobody"] li').filter({ has: page.locator(`[data-task-card="${dev.ref}"]`) });
        const hint = row.locator("[data-board-process-hint]");
        await row.waitFor();
        await summary.waitFor();
        const title = (await row.locator("[data-task-card]").boundingBox())!;
        if (mobile) {
          // A phone tells what runs in the background once, under all the work (T-1774).
          expect(await hint.count()).toBe(0);
          expect((await summary.boundingBox())!.y).toBeGreaterThan(title.y + title.height);
        } else {
          await hint.waitFor();
          const processLine = (await hint.boundingBox())!;
          expect(processLine.x).toBeCloseTo(title.x, 0);
          expect(processLine.y).toBeGreaterThanOrEqual(title.y + title.height);
          // The stretched Task link must leave the process link clickable.
          await hint.getByRole("link", { name: /Background process dev/ }).click({ trial: true });
        }
        expect(await row.getAttribute("data-ball")).toBe("nobody");
        // Keep failures visible, even when the related Task is folded away: below the requests where there is room.
        expect(await page.locator('[data-desk-section="requests"] .board-folds > [data-board-background]').count()).toBe(mobile ? 0 : 1);
        expect(await page.locator(`[data-task-card="${closed.ref}"]`).count()).toBe(0);
        expect(await summary.textContent()).toMatch(/Background processes.*1 failed.*3 running/);
        const requests = page.locator('[data-desk-section="requests"]');
        const heading = requests.getByRole("heading", { name: /Decisions/ });
        expect((await heading.boundingBox())!.height).toBeLessThanOrEqual(1);
        const empty = (await requests.locator("[data-all-clear]").boundingBox())!;
        const sentence = (await requests.getByText(mobile ? "with nobody on it" : "Nothing waits on you.").boundingBox())!;
        const toggle = (await summary.boundingBox())!;
        if (mobile) {
          expect(toggle.y).toBeGreaterThanOrEqual(empty.y + empty.height);
        } else {
          // Beside the all-clear scene, the summary stands on its bottom line, clear of the sentence (T-1214).
          expect(toggle.x).toBeGreaterThan(sentence.x + sentence.width);
          expect(toggle.y).toBeGreaterThanOrEqual(sentence.y + sentence.height);
          expect(toggle.y + toggle.height).toBeCloseTo(empty.y + empty.height, 0);
        }
        expect(await fold.getAttribute("open")).toBeNull();
        await summary.click();
        const list = fold.getByRole("list");
        await list.waitFor();
        const expanded = (await summary.boundingBox())!;
        expect(expanded.x).toBeCloseTo(toggle.x, 0);
        expect(expanded.y).toBeCloseTo(toggle.y, 0);
        expect((await list.boundingBox())!.y).toBeGreaterThanOrEqual(empty.y + empty.height);
        expect(await list.getByRole("listitem").count()).toBe(4);
        expect(await list.innerText()).toMatch(/Failed after .*exit 1/);
        expect(await list.getByRole("link", { name: ship.title }).count()).toBe(1);
        const preview = list.getByRole("listitem").filter({ has: page.getByRole("link", { name: dev.title }) });
        expect(await preview.innerText()).toMatch(/Running · /);
        if (!mobile) expect(await preview.getByRole("link").getAttribute("href")).toBe(await hint.getByRole("link").getAttribute("href"));
        // Two lines at most where there is room: in the overview's left column (T-1336, under 56rem) the source goes under
        // the name. The overview's lines say who has a Task under its title, so the list's owner column no longer lines
        // up with theirs.
        if (!mobile) expect((await preview.boundingBox())!.height).toBeLessThanOrEqual(56);
        expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(logs).toBe(0);

        const focus = page.getByRole("button", { name: /^Decisions/ });
        await focus.click();
        await fold.waitFor({ state: "detached" });
        expect(await page.locator("[data-board-process-hint]").count()).toBe(0);
        await page.getByRole("button", { name: "Overview", exact: true }).click();
        await summary.waitFor();
        if (mobile) await page.getByRole("button", { name: "Filters", exact: true }).click();
        await page.getByRole("combobox", { name: "Filter Tasks by Home channel" }).click();
        await page.getByRole("option", { name: channel }).click();
        await expect.poll(() => summary.textContent()).toMatch(/Background processes.*1 failed.*2 running/);
        // A filtered Board must not suggest there are no requests elsewhere.
        await requests.getByText("No requests in this view.").waitFor();
        expect((await heading.boundingBox())!.height).toBeLessThanOrEqual(1);
        // The agent started all three in this channel, but the owner holds only the open Task.
        await page.getByRole("combobox", { name: "Filter Tasks by assignee" }).click();
        await page.getByRole("option", { name: /\(me\)/ }).click();
        await expect.poll(() => summary.textContent()).toMatch(/Background processes\W*1 running$/);
        await page.goto(`${board}?by=work`);
        await expect.poll(() => summary.textContent()).toMatch(/Background processes\W*1 running/);
        await page.getByRole("button", { name: "Reset" }).click();
        await expect.poll(() => summary.textContent()).toMatch(/Background processes.*1 failed.*3 running/);
        await page.goto(`${board}?by=work&home=${workspace.channelName}`);
        await expect.poll(() => summary.textContent()).toMatch(/Background processes.*1 failed.*2 running/);
        expect(logs).toBe(0);
        if (mobile) {
          await summary.click();
          await list.getByRole("link", { name: thread, exact: true }).click();
        } else await page.locator("[data-board-process-hint]").getByRole("link", { name: /deploy/ }).click();
        await page.locator('section[aria-label^="Thread under"] [data-background-strip]').waitFor();

        await page.goto(board);
        await summary.click();
        await list.getByRole("link", { name: dev.title }).click();
        await page.waitForURL(`**/#/t/${dev.ref}`);
        await page.locator("[data-background-strip]").waitFor();
        await page.goto(board);
        if ((await fold.getAttribute("open")) === null) await summary.click();
        await list.getByRole("link", { name: channel, exact: true }).click();
        await page.waitForURL(`**/#/c/${workspace.channelName}`);
        await page.locator("[data-background-strip]").waitFor();

        await page.goto(`${board}?by=work`);
        await summary.click();
        await list.getByRole("link", { name: closed.title }).click();
        await page.locator(`section[aria-label="Task ${closed.ref}"]`).waitFor();

        // With work under way, the processes still follow the requests, above Working (T-1069:14); on a phone they stay last.
        runs = [{
          id: "00000000-0000-4000-8000-000000000301", agent_handle: workspace.agent.handle, runner_id: workspace.runnerId,
          runner_name: "harbour", runtime: "claude", for_task: true, status: "running",
          conversation: { id: dev.workroom_conversation_id, kind: "task", name: null, target: dev.ref },
          started_at: ago(120), side_question: { available: true }, activity: "Starting the dev server", last_activity_at: ago(5),
        }];
        await page.goto(board);
        await page.reload({ waitUntil: "networkidle" });
        const working = page.locator('[data-desk-section="running"]');
        await working.locator(`[data-task-card="${dev.ref}"]`).waitFor();
        expect(await page.locator('[data-desk-section="requests"] .board-folds > [data-board-background]').count()).toBe(mobile ? 0 : 1);
        const [processes, work] = [(await summary.boundingBox())!.y, (await working.boundingBox())!.y];
        expect(mobile ? processes > work : processes < work).toBe(true);
        runs = [];
      } finally {
        await context.close();
      }
    }
  });
});
