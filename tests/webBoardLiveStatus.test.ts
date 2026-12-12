/**
 * End-to-end WebKit verification for live Task states on the Board (`#/board`, T-201):
 * - Fetches `GET /api/wakes` once (no `?conversation=`), grouping strictly by `workroom_conversation_id`
 *   so a wake on one Task or channel never leaks onto another Task of the same agent.
 * - Walks one Task card through: scheduled wake (`Back in …` + reason + `+N`) -> `Due now` ->
 *   queued on full task slots (`Waiting for a slot`) -> active Run (`Working` + activity).
 * - Flags only agent-assigned `in_progress` Tasks with `No active Run or wake` when all live signals
 *   are confirmed empty; never flags `Asking @agent` (`waiting` projected into In progress), human-assigned
 *   Tasks, older-server payloads omitting queue state, or stale cached empty arrays after a query failure.
 * - Puts a Task nobody works on until its wake in the Back later column, and back in In progress once due (T-254).
 */

import { expect } from "vitest";

import type { RunsResponse, TaskResponse, WakesResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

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
        // Idle process on taskB: must NOT count as active work, so taskB still shows `No active Run or wake`.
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
        if (taskQueuedWakeMode === "server") {
          await route.fulfill({ response });
          return;
        }
        const json = (await response.json()) as { tasks: Record<string, unknown>[]; truncated: boolean };
        for (const row of json.tasks) {
          if (taskQueuedWakeMode === "omit") delete row.queued_wake;
          else row.queued_wake = null;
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
      await expect.poll(async () => (await liveSlot(taskA.ref).textContent()) ?? "").toContain("Back in 3h");
      expect(wakesRequests.length).toBeGreaterThanOrEqual(1);
      expect(new Set(wakesRequests.map((url) => new URL(url).pathname + new URL(url).search))).toEqual(new Set(["/api/wakes"]));

      // taskA shows soonest wake countdown, extra count, and reason; taskB (same agent) does NOT inherit taskA's or channel's wake.
      await expect.poll(async () => (await liveSlot(taskA.ref).getAttribute("data-task-live-state")) ?? "").toBe("scheduled");
      const cardAText = (await card(taskA.ref).textContent()) ?? "";
      expect(cardAText).toContain("Back in 3h");
      expect(cardAText).toContain("+1");
      expect(cardAText).toContain("Check PR CI and Codex review");
      expect(cardAText).not.toContain("No active Run or wake");
      // Nobody works on taskA until its wake: it sits in Back later (T-254); taskB stays In progress.
      const cardIn = (column: string, ref: string) =>
        page.locator(`section[aria-labelledby="board-column-${column}"] [data-task-card="${ref}"]`);
      await expect.poll(async () => cardIn("back_later", taskA.ref).count()).toBe(1);
      expect(await cardIn("in_progress", taskB.ref).count()).toBe(1);

      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("unattended");
      expect((await card(taskB.ref).textContent()) ?? "").toContain("No active Run or wake");
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("Back in");

      // Asking @agent is projected into In progress column, but never triggers the rose unattended alert.
      const inProgressColumn = page.locator('section[aria-labelledby="board-column-in_progress"]');
      await expect.poll(async () => (await inProgressColumn.textContent()) ?? "").toContain(taskAsking.ref);
      expect(await liveSlot(taskAsking.ref).count()).toBe(0);
      expect((await card(taskAsking.ref).textContent()) ?? "").not.toContain("No active Run or wake");

      // Human-assigned in_progress Task never triggers the unattended alert.
      expect(await liveSlot(taskHuman.ref).count()).toBe(0);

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
      // A due wake moves the card back to In progress without a reload.
      expect(await cardIn("in_progress", taskA.ref).count()).toBe(1);
      expect(await cardIn("back_later", taskA.ref).count()).toBe(0);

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
      expect((await card(taskA.ref).textContent()) ?? "").not.toContain("No active Run or wake");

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

      // Step 5a: Query failure on /api/wakes while stale empty `{ wakes: [] }` is cached must suppress `No active Run or wake`.
      wakesMode = "fail";
      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
        content: "trigger wakes refetch failure",
        idempotency_key: "t201-refresh-2",
      });
      await expect.poll(async () => await liveSlot(taskB.ref).count(), { timeout: 10_000 }).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("No active Run or wake");

      // Recover wakes -> unattended returns.
      wakesMode = "ok";
      await api("POST", `/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
        content: "trigger wakes recovery",
        idempotency_key: "t201-refresh-3",
      });
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "", { timeout: 10_000 }).toBe(
        "unattended",
      );

      // Step 5b: Query failure on /api/runs while stale empty `{ runs: [], queued: [] }` is cached must also suppress `No active Run or wake`
      // even when TaskDto itself says `queued_wake: null`.
      taskQueuedWakeMode = "null";
      runsPayload = { runs: [], limits: [], queued: [] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("unattended");
      runsMode = "fail";
      // Trigger live invalidation of ["runs"] via a real runner update (run:status WebSocket frame).
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { task_slots: 4 });
      await expect.poll(async () => await liveSlot(taskB.ref).count(), { timeout: 10_000 }).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("No active Run or wake");

      // Step 5c: Older server omitting both `RunsResponse.queued` and `TaskDto.queued_wake` must not raise `No active Run or wake`.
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
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("No active Run or wake");
    } finally {
      await context.close();
    }
  }, 35_000);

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
