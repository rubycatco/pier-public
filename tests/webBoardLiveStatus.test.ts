/**
 * End-to-end WebKit verification for live Task states on the Board (`#/board`, T-201):
 * - Fetches `GET /api/wakes` once (no `?conversation=`), grouping strictly by `workroom_conversation_id`
 *   so a wake on one Task or channel never leaks onto another Task of the same agent.
 * - Walks one Task card through: scheduled wake (`Back HH:mm` + reason + `+N`) -> `Due now` ->
 *   queued on full task slots (`Waiting for a slot`) -> active Run (`Working` + activity).
 * - Flags only agent-assigned `in_progress` Tasks with `No follow-up scheduled` when all live signals
 *   are confirmed empty; never flags `Asking @agent` (`waiting`), human-assigned
 *   Tasks, older-server payloads omitting queue state, or stale cached empty arrays after a query failure.
 * - Puts a Task nobody works on until its wake in Waiting, including when the wake is due.
 * - Puts a question to an agent under Running while that agent has a Run in the workroom, and folds a Task that only
 *   waits for a repeating wake under Waiting's Back later (D-166).
 */

import { expect } from "vitest";

import type { RunsResponse, TaskResponse, WakesResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

/** The vertical middle of a bounding box, to tell which line of a wrapped header something sits on. */
function centerY(box: { y: number; height: number } | null): number {
  return (box?.y ?? 0) + (box?.height ?? 0) / 2;
}

describeWeb("Board live Task status in WebKit (T-201)", () => {
  it("distinguishes scheduled wake, due, queued slot wait, active Run, Asking @agent, and unattended cards without false alarms on query failures", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const reviewerHandle = "reviewer201";
    await api("POST", "/api/agents", {
      handle: reviewerHandle,
      runtime: "claude",
    });

    const { task: taskA } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "T-201 lifecycle card with wake",
      assignee: workspace.agent.handle,
    });
    await api("PATCH", `/api/tasks/${taskA.ref}`, { status: "in_progress" });

    const { task: taskB } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "T-201 same agent without wake",
      assignee: workspace.agent.handle,
    });
    await api("PATCH", `/api/tasks/${taskB.ref}`, { status: "in_progress" });

    const { task: taskAsking } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "T-201 waiting on another agent",
      assignee: workspace.agent.handle,
    });
    await api("PATCH", `/api/tasks/${taskAsking.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${taskAsking.ref}`, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: reviewerHandle,
      waiting_note: "Please confirm the board status wording.",
    });

    const { task: taskHuman } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "T-201 human owner task in progress",
      assignee: workspace.owner.handle,
    });
    await api("PATCH", `/api/tasks/${taskHuman.ref}`, { status: "in_progress" });

    const nowMs = Date.now();
    const isoOffset = (ms: number): string => new Date(nowMs + ms).toISOString();

    let wakesRequests: string[] = [];
    let wakesMode: "ok" | "fail" = "ok";
    let wakesPayload: WakesResponse = {
      wakes: [
        // Two wakes on taskA (out of order to verify soonest-first sorting + extra count), plus a channel wake by the same agent.
        {
          number: 202,
          agent_handle: workspace.agent.handle,
          conversation: { id: taskA.workroom_conversation_id, kind: "task", name: null, target: taskA.ref },
          due_at: isoOffset(5 * 60 * 60_000),
          reason: "Second follow-up check",
          created_at: isoOffset(-5 * 60_000),
        },
        {
          number: 201,
          agent_handle: workspace.agent.handle,
          conversation: { id: taskA.workroom_conversation_id, kind: "task", name: null, target: taskA.ref },
          due_at: isoOffset(3 * 60 * 60_000),
          reason: "Check PR CI and Codex review",
          created_at: isoOffset(-5 * 60_000),
        },
        {
          number: 203,
          agent_handle: workspace.agent.handle,
          conversation: { id: workspace.channelId, kind: "channel", name: workspace.channelName, target: `#${workspace.channelName}` },
          due_at: isoOffset(20 * 60_000),
          reason: "Channel wake must not leak to taskB",
          created_at: isoOffset(-5 * 60_000),
        },
      ],
    };

    let runsMode: "ok" | "fail" | "omit-queued" = "ok";
    let runsPayload: RunsResponse = {
      runs: [
        // Idle process on taskB: must NOT count as active work, so taskB still shows `No follow-up scheduled`.
        {
          id: "00000000-0000-4000-8000-000000000202",
          agent_handle: workspace.agent.handle,
          runner_id: workspace.runnerId,
          runner_name: "mini",
          runtime: "claude",
          for_task: true,
          status: "idle",
          conversation: { id: taskB.workroom_conversation_id, kind: "task", name: null, target: taskB.ref },
          started_at: isoOffset(-15 * 60_000),
          side_question: { available: true },
          activity: null,
          last_activity_at: null,
        },
      ],
      limits: [],
      queued: [],
    };
    let hasPr = false;
    let taskQueuedWakeMode: "server" | "null" | "omit" = "server";

    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      isMobile: false,
      hasTouch: false,
    });
    const page = await context.newPage();
    try {
      await page.route("**/api/wakes*", async (route) => {
        wakesRequests.push(route.request().url());
        if (wakesMode === "fail") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "INTERNAL", message: "Simulated wakes outage" } }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(wakesPayload),
        });
      });

      await page.route("**/api/runs", async (route) => {
        if (runsMode === "fail") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "INTERNAL", message: "Simulated runs outage" } }),
          });
          return;
        }
        const body =
          runsMode === "omit-queued"
            ? { runs: runsPayload.runs, limits: runsPayload.limits }
            : runsPayload;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      });

      await page.route("**/api/tasks?*", async (route) => {
        const response = await route.fetch();
        if (taskQueuedWakeMode === "server" && !hasPr) {
          await route.fulfill({ response });
          return;
        }
        const json = (await response.json()) as { tasks: Record<string, unknown>[]; truncated: boolean };
        for (const row of json.tasks) {
          if (taskQueuedWakeMode === "omit") delete row.queued_wake;
          else if (taskQueuedWakeMode === "null") row.queued_wake = null;
          if (hasPr && row.ref === taskB.ref) row.watched_prs = [{ pr: "org/pier#274", last_event_at: isoOffset(-2 * 60 * 60_000) }];
        }
        await route.fulfill({
          status: response.status(),
          contentType: "application/json",
          body: JSON.stringify(json),
        });
      });

      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      wakesRequests = [];
      await page.reload({ waitUntil: "networkidle" });

      const card = (ref: string) => page.locator("li").filter({ has: page.locator(`[data-task-card="${ref}"]`) });
      const liveSlot = (ref: string) => card(ref).locator("[data-task-live-state]");

      // Step 1: A clean Board load only requests /api/wakes with no conversation filter (never per-card queries).
      await expect.poll(async () => (await liveSlot(taskA.ref).textContent()) ?? "").toContain("Back ");
      expect(wakesRequests.length).toBeGreaterThanOrEqual(1);
      expect(new Set(wakesRequests.map((url) => new URL(url).pathname + new URL(url).search))).toEqual(new Set(["/api/wakes"]));

      // taskA shows soonest wake countdown, extra count, and reason; taskB (same agent) does NOT inherit taskA's or channel's wake.
      await expect.poll(async () => (await liveSlot(taskA.ref).getAttribute("data-task-live-state")) ?? "").toBe("scheduled");
      const cardAText = (await card(taskA.ref).textContent()) ?? "";
      expect(cardAText).toContain("Back ");
      expect(cardAText).toContain("+1");
      expect(cardAText).toContain("Check PR CI and Codex review");
      expect(cardAText).not.toContain("No follow-up scheduled");
      // Only the Task with a scheduled return goes to Waiting.
      const cardIn = (column: string, ref: string) =>
        page.locator(`section[aria-labelledby="board-column-${column}"] [data-task-card="${ref}"]`);
      await expect.poll(async () => cardIn("waiting", taskA.ref).count()).toBe(1);
      expect(await cardIn("unattended", taskB.ref).count()).toBe(1);

      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("unattended");
      expect((await card(taskB.ref).textContent()) ?? "").toContain("No follow-up scheduled");
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("Back ");

      // A question belongs to Waiting and never triggers the unattended alert.
      const waitingColumn = page.locator('section[aria-labelledby="board-column-waiting"]');
      await expect.poll(async () => (await waitingColumn.textContent()) ?? "").toContain(taskAsking.ref);
      expect(await liveSlot(taskAsking.ref).count()).toBe(0);
      expect((await card(taskAsking.ref).textContent()) ?? "").not.toContain("No follow-up scheduled");

      // Human-assigned in_progress Task never triggers the unattended alert.
      expect(await liveSlot(taskHuman.ref).count()).toBe(0);

      // The workroom changes while the Board is open. A PR event has no corresponding Task status change.
      hasPr = true;
      await api("POST", `/api/conversations/${taskB.ref}/messages`, { content: "Refresh PR evidence." });
      await expect.poll(() => cardIn("waiting", taskB.ref).count()).toBe(1);
      expect(await card(taskB.ref).textContent()).toContain("PR #274 · CI/review · last event 2h ago");
      hasPr = false;
      await api("POST", `/api/conversations/${taskB.ref}/messages`, { content: "Refresh after closing." });
      await expect.poll(() => cardIn("unattended", taskB.ref).count()).toBe(1);

      // Step 2: taskA's wake becomes due -> shows `Due now`.
      wakesPayload = {
        wakes: [
          {
            number: 201,
            agent_handle: workspace.agent.handle,
            conversation: { id: taskA.workroom_conversation_id, kind: "task", name: null, target: taskA.ref },
            due_at: isoOffset(-5_000),
            reason: "Check PR CI and Codex review",
            created_at: isoOffset(-3 * 60 * 60_000),
          },
        ],
      };
      // Trigger live invalidation of ["wakes"] via a real message event (conv:updated).
      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
        content: "refresh wakes",
        idempotency_key: "t201-refresh-1",
      });
      await expect.poll(async () => (await liveSlot(taskA.ref).textContent()) ?? "").toContain("Due now");
      // Due is still waiting until a Run starts.
      expect(await cardIn("running", taskA.ref).count()).toBe(0);
      expect(await cardIn("waiting", taskA.ref).count()).toBe(1);

      // Step 3: Wake fired and queued because task slots are full -> shows `Waiting for a slot`.
      wakesPayload = { wakes: [] };
      runsPayload = {
        ...runsPayload,
        queued: [
          {
            agent_handle: workspace.agent.handle,
            runner_id: workspace.runnerId,
            runner_name: "mini",
            runtime: "claude",
            for_task: true,
            conversation: { id: taskA.workroom_conversation_id, kind: "task", name: null, target: taskA.ref },
            reason: "no_task_slot",
            since: isoOffset(-2_000),
            until: null,
            held_by: [],
          },
        ],
      };
      // Reload board cleanly to pull both updated wakes + runs payloads.
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => (await liveSlot(taskA.ref).getAttribute("data-task-live-state")) ?? "").toBe("queued");
      expect((await card(taskA.ref).textContent()) ?? "").toContain("Waiting for a slot");
      expect((await card(taskA.ref).textContent()) ?? "").not.toContain("No follow-up scheduled");

      // Step 4: taskA gets an active running Run -> shows pulsing Working beacon + activity text.
      runsPayload = {
        ...runsPayload,
        runs: [
          ...runsPayload.runs,
          {
            id: "00000000-0000-4000-8000-000000000201",
            agent_handle: workspace.agent.handle,
            runner_id: workspace.runnerId,
            runner_name: "mini",
            runtime: "claude",
            for_task: true,
            status: "running",
            conversation: { id: taskA.workroom_conversation_id, kind: "task", name: null, target: taskA.ref },
            started_at: isoOffset(-1_000),
            side_question: { available: true },
            activity: "Running pnpm test",
            last_activity_at: isoOffset(-500),
          },
        ],
        queued: [],
      };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => (await liveSlot(taskA.ref).getAttribute("data-task-live-state")) ?? "").toBe("working");
      expect((await card(taskA.ref).textContent()) ?? "").toContain("Running pnpm test");
      expect(await card(taskA.ref).locator('[role="status"]').count()).toBeGreaterThanOrEqual(1);
      // taskB is still unattended (even with an idle Run).
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("unattended");

      // The stacked groups are one keyboard column. The next column is Waiting.
      const runningBox = await page.locator("#board-column-running-list").boundingBox();
      const unattendedBox = await page.locator("#board-column-unattended-list").boundingBox();
      expect(unattendedBox?.x).toBe(runningBox?.x);
      expect(unattendedBox?.y).toBeGreaterThan((runningBox?.y ?? 0) + (runningBox?.height ?? 0));
      const focused = () => page.evaluate('document.activeElement?.getAttribute("data-task-card")');
      await cardIn("running", taskA.ref).focus();
      await page.keyboard.press("j");
      await expect.poll(focused).toBe(taskB.ref);
      await page.keyboard.press("ArrowUp");
      await expect.poll(focused).toBe(taskA.ref);
      await page.keyboard.press("ArrowRight");
      await expect.poll(focused).toBe(taskAsking.ref);

      // Short landscape windows need a full-height list for each group.
      await page.setViewportSize({ width: 1280, height: 360 });
      await expect.poll(async () => (await page.locator("#board-column-unattended-list").boundingBox())?.y).toBe(runningBox?.y);
      await cardIn("waiting", taskAsking.ref).focus();
      await page.keyboard.press("ArrowRight");
      await expect.poll(focused).toBe(taskB.ref);
      await page.setViewportSize({ width: 1280, height: 800 });

      // Step 5a: Query failure on /api/wakes while stale empty `{ wakes: [] }` is cached must suppress `No follow-up scheduled`.
      wakesMode = "fail";
      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
        content: "trigger wakes refetch failure",
        idempotency_key: "t201-refresh-2",
      });
      await expect.poll(async () => await liveSlot(taskB.ref).count(), { timeout: 10_000 }).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("No follow-up scheduled");

      // Recover wakes -> unattended returns.
      wakesMode = "ok";
      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
        content: "trigger wakes recovery",
        idempotency_key: "t201-refresh-3",
      });
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "", { timeout: 10_000 }).toBe(
        "unattended",
      );

      // Step 5b: Query failure on /api/runs while stale empty `{ runs: [], queued: [] }` is cached must also suppress `No follow-up scheduled`
      // even when TaskDto itself says `queued_wake: null`.
      taskQueuedWakeMode = "null";
      runsPayload = { runs: [], limits: [], queued: [] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("unattended");
      runsMode = "fail";
      // Trigger live invalidation of ["runs"] via a real runner update (run:status WebSocket frame).
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { task_slots: 4 });
      await expect.poll(async () => await liveSlot(taskB.ref).count(), { timeout: 10_000 }).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("No follow-up scheduled");

      // Step 5c: Older server omitting both `RunsResponse.queued` and `TaskDto.queued_wake` must not raise `No follow-up scheduled`.
      runsMode = "omit-queued";
      runsPayload = {
        runs: [
          {
            id: "00000000-0000-4000-8000-000000000201",
            agent_handle: workspace.agent.handle,
            runner_id: workspace.runnerId,
            runner_name: "mini",
            runtime: "claude",
            for_task: true,
            status: "running",
            conversation: { id: taskA.workroom_conversation_id, kind: "task", name: null, target: taskA.ref },
            started_at: isoOffset(-1_000),
            side_question: { available: true },
            activity: "Running pnpm test",
            last_activity_at: isoOffset(-500),
          },
        ],
        limits: [],
        queued: [],
      };
      taskQueuedWakeMode = "omit";
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => (await liveSlot(taskA.ref).getAttribute("data-task-live-state")) ?? "").toBe("working");
      expect(await liveSlot(taskB.ref).count()).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("No follow-up scheduled");
    } finally {
      // A poll may still be inside a `route.fetch()` handler: closing the context under it is an unhandled error (T-372).
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }, 35_000);

  it("puts a question to an agent under Running while that agent works on it, and folds routine work under Back later (D-166)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const helper = "helper891";
    await api("POST", "/api/agents", { handle: helper, runtime: "claude" });
    const { task: handed } = await api<TaskResponse>("POST", "/api/tasks", { title: "T-891 handed to another agent", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${handed.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${handed.ref}`, { status: "waiting", waiting_on: "answer", waiting_for: helper, waiting_note: "Can you check the numbers?" });
    const { task: routine } = await api<TaskResponse>("POST", "/api/tasks", { title: "T-891 routine with a daily wake", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${routine.ref}`, { status: "in_progress" });

    const nowMs = Date.now();
    const isoOffset = (ms: number): string => new Date(nowMs + ms).toISOString();
    const wakes: WakesResponse = {
      wakes: [{
        number: 891,
        agent_handle: workspace.agent.handle,
        conversation: { id: routine.workroom_conversation_id, kind: "task", name: null, target: routine.ref },
        due_at: isoOffset(3 * 60 * 60_000),
        reason: "Daily merge list",
        created_at: isoOffset(-60_000),
        every: "1d",
      }],
    };
    const helperRun: RunsResponse["runs"][number] = {
      id: "00000000-0000-4000-8000-000000000891",
      agent_handle: helper,
      runner_id: workspace.runnerId,
      runner_name: "mini",
      runtime: "claude",
      for_task: true,
      status: "running",
      conversation: { id: handed.workroom_conversation_id, kind: "task", name: null, target: handed.ref },
      started_at: isoOffset(-60_000),
      side_question: { available: true },
      activity: "Reading the numbers",
      last_activity_at: isoOffset(-1_000),
    };
    let runs: RunsResponse = { runs: [], limits: [], queued: [] };

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });
    const page = await context.newPage();
    try {
      await page.route("**/api/wakes*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(wakes) }));
      await page.route("**/api/runs", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runs) }));
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const cardIn = (column: string, ref: string) => page.locator(`section[aria-labelledby="board-column-${column}"] [data-task-card="${ref}"]`);
      const card = (ref: string) => page.locator("li").filter({ has: page.locator(`[data-task-card="${ref}"]`) });

      // Nobody works on the question: it waits, handed to the agent it asks.
      await expect.poll(() => cardIn("waiting", handed.ref).count()).toBe(1);
      expect(await card(handed.ref).textContent()).toContain(`Handed to @${helper} · not working on it now`);

      // The routine Task folds under Waiting, out of its cards, and says when it comes back.
      const fold = page.locator('section[aria-labelledby="board-column-waiting"] details[data-later-fold]');
      await expect.poll(() => fold.locator("summary").textContent()).toContain("Back later1");
      expect(await cardIn("waiting", routine.ref).count()).toBe(0);
      await fold.locator("summary").click();
      const row = fold.locator(`[data-back-later-target="${routine.ref}"]`);
      expect(await row.textContent()).toContain("Back ");
      expect(await row.textContent()).toContain("every day");

      // The agent it asks starts work in the workroom: the card moves to Running, still saying whose it is and for how long.
      runs = { ...runs, runs: [helperRun] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => cardIn("running", handed.ref).count()).toBe(1);
      const text = (await card(handed.ref).textContent()) ?? "";
      expect(text).toContain(`Handed to @${helper} · working on it`);
      expect(text).toContain(`@${helper}: Reading the numbers`);
      expect(text).toContain(`@${workspace.agent.handle}`);

      // Its Run ends: back in Waiting.
      runs = { ...runs, runs: [{ ...helperRun, status: "idle" }] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => cardIn("waiting", handed.ref).count()).toBe(1);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }, 35_000);

  it("keeps a phone's Board header to a title line and a filter line, with the rarer actions behind More (T-355)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const header = page.locator("main header").first();
      const title = header.getByRole("heading", { name: "Board" });
      const more = header.getByRole("button", { name: "More Board actions" });
      await more.waitFor();
      const titleY = centerY(await title.boundingBox());
      for (const control of [header.getByRole("button", { name: /^Waiting on me/ }), header.getByRole("button", { name: "New Task" }), more]) {
        expect(Math.abs((centerY(await control.boundingBox())) - titleY)).toBeLessThanOrEqual(2);
      }
      const filterY = centerY(await header.getByRole("combobox", { name: "Filter Tasks by assignee" }).boundingBox());
      expect(filterY - titleY).toBeGreaterThan(20);
      expect(Math.abs((centerY(await header.getByRole("combobox", { name: "Filter Tasks by Home channel" }).boundingBox())) - filterY)).toBeLessThanOrEqual(2);
      expect((await header.boundingBox())?.height ?? 999).toBeLessThanOrEqual(84);
      expect(await header.getByRole("link", { name: "Collab" }).isVisible()).toBe(false);

      await more.click();
      await page.getByRole("menuitem", { name: "Collab" }).click();
      await expect.poll(() => page.evaluate("location.hash")).toBe("#/collab");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("gives a phone one nearly screen-wide column of cards at a time and shrinks empty ones to a rail (T-328)", async ({ web: { browser, server, signIn } }) => {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const columns = page.locator('section[aria-labelledby^="board-column-"]');
      await columns.first().waitFor();
      let full = 0;
      for (const column of await columns.all()) {
        const width = (await column.boundingBox())?.width ?? 0;
        if ((await column.locator("[data-task-card]").count()) === 0) {
          expect(width).toBeLessThanOrEqual(48);
        } else {
          full += 1;
          expect(width).toBeGreaterThan(280);
          expect(width).toBeLessThanOrEqual(320);
        }
      }
      expect(full).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
