/**
 * End-to-end WebKit verification for live Task states on the Board (`#/board`, T-201):
 * - Fetches `GET /api/wakes` once (no `?conversation=`), grouping strictly by `workroom_conversation_id`
 *   so a wake on one Task or channel never leaks onto another Task of the same agent.
 * - Walks one Task card through: scheduled wake (`Back HH:mm` + reason + `+N`) -> `Due now` ->
 *   queued on full task slots (`Waiting for a slot`) -> active Run (`Working` + activity).
 * - Flags only agent-assigned `in_progress` Tasks with `Nothing set to bring it back` when all live signals
 *   are confirmed empty; never flags `Asking @agent` (`waiting`), human-assigned
 *   Tasks, older-server payloads omitting queue state, or stale cached empty arrays after a query failure.
 * - Follows work between Waiting, Working and Upcoming without changing who has the next move.
 */

import { expect } from "vitest";

import { runs as runRows } from "../packages/server/src/db/schema.ts";
import { startRun } from "../packages/server/src/db/testing.ts";
import { RUN_ID_HEADER, type RunsResponse, type TaskResponse, type WakesResponse } from "../packages/shared/src/protocol/index.ts";

import { describeWeb, webTest as it } from "./web/harness.ts";

/** The vertical middle of a bounding box, to tell which line of a wrapped header something sits on. */
function centerY(box: { y: number; height: number } | null): number {
  return (box?.y ?? 0) + (box?.height ?? 0) / 2;
}

describeWeb("Board live Task status in WebKit (T-201)", () => {
  it("distinguishes scheduled wake, due, queued slot wait, active Run, Asking @agent, and nobody-on-it cards without false alarms on query failures", async ({
    web: { api, browser, database, server, signIn, workspace },
  }) => {
    const reviewerHandle = "reviewer201";
    await api("POST", "/api/agents", {
      handle: reviewerHandle,
      runtime: "claude",
    });

    const { task: taskA } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Check the staging server and compare the latest preview to the previous release",
      assignee: workspace.agent.handle,
    });
    await api("PATCH", `/api/tasks/${taskA.ref}`, { status: "in_progress" });

    const { task: taskB } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "T-201 same agent without wake",
      assignee: workspace.agent.handle,
    });
    await api("PATCH", `/api/tasks/${taskB.ref}`, { status: "in_progress" });

    const { task: dependent } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "Record the results of comparing the two previews in the release summary",
      assignee: workspace.agent.handle,
      depends_on: [taskA.ref],
    });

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
        // Idle process on taskB: must NOT count as active work, so taskB still shows `Nothing set to bring it back`.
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

    const setter = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: workspace.channelId }));
    /** Has the page read the wakes again: one is set. A message alone says that none changed (T-2122). */
    const wakesChange = async (reason: string): Promise<void> => {
      const response = await fetch(`${server.url}/api/wakes`, {
        method: "POST",
        headers: { authorization: `Bearer ${workspace.runnerToken}`, [RUN_ID_HEADER]: setter.id, "content-type": "application/json" },
        body: JSON.stringify({ in_seconds: 86_400, reason }),
      });
      expect(response.status, await response.text()).toBeLessThan(300);
    };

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
      expect(cardAText).not.toContain("Nothing set to bring it back");
      // Only the Task with a scheduled return is under way; the other is nobody's.
      const cardIn = (column: string, ref: string) =>
        page.locator(`section[aria-labelledby="board-column-${column}"] [data-task-card="${ref}"]`);
      const ball = (ref: string) => card(ref).getAttribute("data-ball");
      await expect.poll(async () => cardIn("upcoming", taskA.ref).count()).toBe(1);
      expect(await ball(taskA.ref)).toBe("time");
      expect(await cardIn("nobody", taskB.ref).count()).toBe(1);

      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("nobody");
      expect((await card(taskB.ref).textContent()) ?? "").toContain("Nothing set to bring it back");
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("Back ");

      // A question is under way and never says nobody is on it.
      const waitingColumn = page.locator('section[aria-labelledby="board-column-waiting"]');
      await expect.poll(async () => (await waitingColumn.textContent()) ?? "").toContain(taskAsking.ref);
      expect(await liveSlot(taskAsking.ref).count()).toBe(0);
      expect((await card(taskAsking.ref).textContent()) ?? "").not.toContain("Nothing set to bring it back");

      // Human-assigned in_progress Task never says nobody is on it.
      expect(await liveSlot(taskHuman.ref).count()).toBe(0);

      // The Task's row changes while the Board is open, with its status as it was. The server names the Task, as it does
      // for news of its pull request (web/changeEvents.test.ts).
      hasPr = true;
      await api("PATCH", `/api/tasks/${taskB.ref}`, { labels: { area: "previews" } });
      await expect.poll(() => cardIn("upcoming", taskB.ref).count()).toBe(1);
      expect(await card(taskB.ref).textContent()).toContain("PR #274 · CI/review");
      expect(await ball(taskB.ref)).toBe("pr");
      hasPr = false;
      await api("PATCH", `/api/tasks/${taskB.ref}`, { labels: { area: null } });
      await expect.poll(() => cardIn("nobody", taskB.ref).count()).toBe(1);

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
      await wakesChange("refresh wakes");
      await expect.poll(async () => (await liveSlot(taskA.ref).textContent()) ?? "").toContain("Due now");
      // Due is still coming back until a Run starts.
      expect(await ball(taskA.ref)).toBe("time");
      expect(await cardIn("upcoming", taskA.ref).count()).toBe(1);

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
      expect((await card(taskA.ref).textContent()) ?? "").not.toContain("Nothing set to bring it back");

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
      // One line a Task (T-1536): who, the title, then how it stands. A title too long for it is whole on a hover.
      for (const task of [taskA, dependent]) {
        const line = card(task.ref);
        const title = line.locator("[data-task-card]");
        expect(await title.getAttribute("title")).toBe(task.title);
        const [who, named, status] = await Promise.all([".overview-who", "[data-task-card]", ".overview-status"].map(async (cell) => (await line.locator(cell).boundingBox())!));
        expect(named!.height).toBeLessThanOrEqual(20);
        expect(who!.x + who!.width).toBeLessThanOrEqual(named!.x);
        expect(named!.x + named!.width).toBeLessThanOrEqual(status!.x);
      }
      // nobody is still on taskB (even with an idle Run).
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("nobody");

      // What nobody is on comes above the rest, and the keys step through the desk as one list, top to bottom.
      const nobodyBox = await page.locator("#board-column-nobody-list").boundingBox();
      const workBox = await page.locator("#board-column-running-list").boundingBox();
      expect((nobodyBox?.y ?? 0) + (nobodyBox?.height ?? 0)).toBeLessThanOrEqual(workBox?.y ?? 0);
      const order = await page.locator("[data-board-desk] [data-task-card]").evaluateAll((links) => links.map((link) => link.getAttribute("data-task-card")));
      expect(order[0]).toBe(taskB.ref);
      expect(order[1]).toBe(taskA.ref);
      const focused = () => page.evaluate('document.activeElement?.getAttribute("data-task-card")');
      await cardIn("running", taskA.ref).focus();
      await page.keyboard.press("k");
      await expect.poll(focused).toBe(order[0]);
      await page.keyboard.press("ArrowDown");
      await expect.poll(focused).toBe(taskA.ref);

      // With less space, a short status shares the second line with the owner and the Task number.
      await page.setViewportSize({ width: 390, height: 844 });
      const active = card(taskA.ref);
      const status = (await active.locator(".overview-status").boundingBox())!;
      const who = (await active.locator(".overview-who").boundingBox())!;
      const ref = (await active.locator(".overview-ref").boundingBox())!;
      // The words stand on one line, whatever the height of the portrait beside the name (T-1774).
      const foot = (cell: string) => active.locator(cell).evaluate((element) => {
        const range = element.ownerDocument.createRange();
        range.selectNode(element.ownerDocument.createTreeWalker(element, 4).lastChild() ?? element);
        return range.getBoundingClientRect().bottom;
      });
      expect(await foot(".overview-status")).toBeCloseTo(await foot(".overview-who [data-who]"), 0);
      expect(status.x).toBeGreaterThanOrEqual(who.x + who.width);
      expect(status.x + status.width).toBeLessThanOrEqual(ref.x);
      await page.setViewportSize({ width: 1280, height: 800 });

      // Step 5a: Query failure on /api/wakes while stale empty `{ wakes: [] }` is cached must suppress `Nothing set to bring it back`.
      wakesMode = "fail";
      await wakesChange("trigger wakes refetch failure");
      await expect.poll(async () => await liveSlot(taskB.ref).count(), { timeout: 10_000 }).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("Nothing set to bring it back");

      // Recover wakes -> nobody on it returns.
      wakesMode = "ok";
      await wakesChange("trigger wakes recovery");
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "", { timeout: 10_000 }).toBe(
        "nobody",
      );

      // Step 5b: Query failure on /api/runs while stale empty `{ runs: [], queued: [] }` is cached must also suppress `Nothing set to bring it back`
      // even when TaskDto itself says `queued_wake: null`.
      taskQueuedWakeMode = "null";
      runsPayload = { runs: [], limits: [], queued: [] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(async () => (await liveSlot(taskB.ref).getAttribute("data-task-live-state")) ?? "").toBe("nobody");
      runsMode = "fail";
      // Trigger live invalidation of ["runs"] via a real runner update (run:status WebSocket frame).
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { task_slots: 4 });
      await expect.poll(async () => await liveSlot(taskB.ref).count(), { timeout: 10_000 }).toBe(0);
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("Nothing set to bring it back");

      // Step 5c: Older server omitting both `RunsResponse.queued` and `TaskDto.queued_wake` must not raise `Nothing set to bring it back`.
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
      expect((await card(taskB.ref).textContent()) ?? "").not.toContain("Nothing set to bring it back");
    } finally {
      await context.close();
      await database.db.update(runRows).set({ status: "stopped", endedAt: new Date() });
    }
  }, 35_000);

  it("says a question to an agent is worked on while that agent works on it, and lists routine work under Upcoming", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const helper = "helper891";
    await api("POST", "/api/agents", { handle: helper, runtime: "claude" });
    const { task: handed } = await api<TaskResponse>("POST", "/api/tasks", { title: "T-891 handed to another agent", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${handed.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${handed.ref}`, { status: "waiting", waiting_on: "answer", waiting_for: helper, waiting_note: "Can you check the numbers?" });
    const { task: routine } = await api<TaskResponse>("POST", "/api/tasks", { title: "T-891 routine with a daily wake", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${routine.ref}`, { status: "in_progress" });
    const { task: weekdays } = await api<TaskResponse>("POST", "/api/tasks", { title: "T-891 routine on weekdays", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${weekdays.ref}`, { status: "in_progress" });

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
      }, {
        number: 892,
        agent_handle: workspace.agent.handle,
        conversation: { id: weekdays.workroom_conversation_id, kind: "task", name: null, target: weekdays.ref },
        due_at: isoOffset(5 * 60 * 60_000),
        reason: "",
        created_at: isoOffset(-60_000),
        every: "mon,tue,wed,thu,fri@09:00",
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

    // In UTC a weekday rule reads longest (`… at 09:00 UTC`), as on CI.
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, timezoneId: "UTC" });
    const page = await context.newPage();
    try {
      await page.route("**/api/wakes*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(wakes) }));
      await page.route("**/api/runs", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runs) }));
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const cardIn = (column: string, ref: string) => page.locator(`section[aria-labelledby="board-column-${column}"] [data-task-card="${ref}"]`);
      const card = (ref: string) => page.locator("li").filter({ has: page.locator(`[data-task-card="${ref}"]`) });

      const ball = (ref: string) => card(ref).getAttribute("data-ball");

      // Nobody works on the question: it waits on the agent it asks, saying what was asked.
      await expect.poll(() => cardIn("waiting", handed.ref).count()).toBe(1);
      expect(await ball(handed.ref)).toBe("agent");
      expect(await card(handed.ref).textContent()).toContain("Can you check the numbers?");
      expect(await card(handed.ref).textContent()).toContain(`@${helper}`);

      // A repeating return is visible in Upcoming, with its next time and cadence.
      await cardIn("upcoming", routine.ref).waitFor();
      const row = card(routine.ref);
      expect(await row.textContent()).toContain("Back ");
      expect(await row.textContent()).toContain("every day");
      // A long rule keeps its time in sight without a hover (on 2026-12-18 it read `Every Mon, Tue, Wed, Thu, Fri a…`, T-1170).
      for (const width of [1280, 1470]) {
        await page.setViewportSize({ width, height: 800 });
        const rule = card(weekdays.ref).locator(".overview-status");
        expect(await rule.innerText()).toBe("Every Mon, Tue, Wed, Thu, Fri at 09:00 UTC");
        expect(await rule.evaluate((cell) => cell.scrollWidth <= cell.clientWidth && cell.scrollHeight <= cell.clientHeight)).toBe(true);
      }
      await page.setViewportSize({ width: 1280, height: 800 });

      // Its owner and status sit in the same columns waiting as at work, its age at the same right edge (on 2026-12-18 such
      // a line took a layout of its own, T-1170).
      const columns = async (ref: string) => Promise.all([".overview-who", ".overview-status", ".overview-since"].map(async (cell, index) => {
        const box = (await card(ref).locator(cell).boundingBox())!;
        return Math.round(index === 2 ? box.x + box.width : box.x);
      }));
      const waitingColumns = await columns(handed.ref);

      // The agent it asks starts work in the workroom: the line says it is at work, and on what.
      runs = { ...runs, runs: [helperRun] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => ball(handed.ref)).toBe("working");
      const text = (await card(handed.ref).textContent()) ?? "";
      expect(text).toContain("Reading the numbers");
      expect(text).toContain(`@${helper}`);
      expect(await cardIn("running", handed.ref).count()).toBe(1);
      expect(await columns(handed.ref)).toEqual(waitingColumns);
      // Its cells sit above the title's link, so a hover shows their own full text and what the age means (T-1170).
      const titleAt = (cell: string) => card(handed.ref).locator(cell).evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.ownerDocument.elementFromPoint(box.x + 2, box.y + box.height / 2)?.closest("[title]")?.getAttribute("title");
      });
      expect(await titleAt(".overview-who")).toBe(`@${helper}`);
      expect(await titleAt(".overview-status")).toContain("Reading the numbers");
      expect(await titleAt(".overview-since [title]")).toMatch(/^At work for /);

      // Its Run ends: it waits on that agent again.
      runs = { ...runs, runs: [{ ...helperRun, status: "idle" }] };
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => ball(handed.ref)).toBe("agent");
      // A click on those cells still opens the Task, as anywhere on the line.
      await card(handed.ref).locator(".overview-status").click();
      await page.waitForURL(`**/#/board?task=${handed.ref}`);
    } finally {
      await context.close();
    }
  }, 35_000);

  it("keeps the phone toolbar on one line until Filters opens and the rarer actions behind More (T-355, T-1079)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    // A Task the agent wrote in is unread, so More offers Mark all read.
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Unread for the phone toolbar", assignee: workspace.agent.handle });
    await api("POST", `/api/conversations/${task.ref}/messages`, { content: "Started on it.", force: true }, workspace.agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const header = page.locator("main header").first();
      const title = header.getByRole("heading", { name: "Board" });
      const more = header.getByRole("button", { name: "More Board actions" });
      await more.waitFor();
      const filters = header.getByRole("button", { name: "Filters", exact: true });
      // Today is gone from the header with its page (T-1192).
      expect(await header.getByRole("link", { name: "Today" }).count()).toBe(0);
      const titleY = centerY(await title.boundingBox());
      for (const control of [filters, header.getByRole("button", { name: /^Decisions/ }), header.getByRole("button", { name: "New Task" }), more]) {
        expect(Math.abs((centerY(await control.boundingBox())) - titleY)).toBeLessThanOrEqual(2);
      }
      expect((await header.boundingBox())?.height ?? 999).toBeLessThanOrEqual(46);
      expect(await header.getByRole("combobox").count()).toBe(0);
      expect(await filters.getAttribute("aria-expanded")).toBe("false");
      await filters.tap();
      expect(await filters.getAttribute("aria-expanded")).toBe("true");
      const filterY = centerY(await header.getByRole("combobox", { name: "Filter Tasks by assignee" }).boundingBox());
      expect(filterY - titleY).toBeGreaterThan(20);
      expect(Math.abs((centerY(await header.getByRole("combobox", { name: "Filter Tasks by Home channel" }).boundingBox())) - filterY)).toBeLessThanOrEqual(2);
      expect((await header.boundingBox())?.height ?? 999).toBeLessThanOrEqual(84);

      await filters.tap();
      expect(await header.getByRole("combobox").count()).toBe(0);
      await more.click();
      // The narrow toolbar keeps Review under More, even once everything has been read.
      const markRead = page.getByRole("menuitem", { name: "Mark all read" });
      await markRead.waitFor();
      expect(await page.getByRole("menuitem").allTextContents()).toEqual(["Mark all read", "Review"]);
      await markRead.click();
      await more.click();
      await expect.poll(() => page.getByRole("menuitem").allTextContents()).toEqual(["Review"]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("gives a phone the desk at full width, each Task a line saying who has it and what it waits on (T-328, T-1013)", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", {
      title: "A long title that needs the width of the phone and room for a second line",
      assignee: workspace.agent.handle,
    });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "waiting", waiting_on: "external", waiting_note: "Waiting for the host." });
    await api("POST", `/api/conversations/${task.ref}/messages`, { content: "The host will check tomorrow." }, workspace.agent.token);
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const line = page.locator("li").filter({ has: page.locator(`[data-task-card="${task.ref}"]`) });
      await line.waitFor();
      for (const section of await page.locator("[data-board-desk] section").all()) {
        expect((await section.boundingBox())?.width ?? 0).toBeGreaterThan(330);
      }
      expect(await line.textContent()).toContain("Waiting for the host.");
      expect(await line.textContent()).toContain("Waiting outside Pier");
      const title = line.locator("[data-task-card]");
      // In Upcoming a card takes the width (T-1336): when it comes back, the title, the reason, then the Task, owner and
      // unread count on its last line.
      expect((await line.locator(".overview-line").boundingBox())?.width).toBeGreaterThan(330);
      expect((await title.boundingBox())?.width).toBeGreaterThan(280);
      expect((await title.boundingBox())?.height).toBeGreaterThan(30);
      expect(await title.evaluate((a) => a.scrollHeight <= a.clientHeight + 1)).toBe(true);
      // Nothing scrolls sideways.
      expect(await page.locator("[data-board-desk]").evaluate((desk) => desk.scrollWidth <= desk.clientWidth)).toBe(true);
      // The unread count is part of the same touch target.
      await line.scrollIntoViewIfNeeded();
      const badge = await line.locator('[aria-label*="unread"]').boundingBox();
      if (badge === null) throw new Error("The unread count should be visible.");
      await page.touchscreen.tap(badge.x + badge.width / 2, badge.y + badge.height / 2);
      await page.waitForURL(`**/#/board?task=${task.ref}`);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("keeps the full count and active filters visible when no requests match on a phone", async ({
    web: { api, browser, server, signIn, workspace },
  }) => {
    const { task } = await api<TaskResponse>("POST", "/api/tasks", { title: "Which day?", assignee: workspace.agent.handle });
    await api("PATCH", `/api/tasks/${task.ref}`, { status: "in_progress" }, workspace.agent.token);
    await api("PATCH", `/api/tasks/${task.ref}`, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: workspace.owner.handle,
      waiting_note: "Which day should we start?",
      waiting_options: [{ text: "Monday" }, { text: "Tuesday" }],
    }, workspace.agent.token);

    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 320, height: 750 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
    try {
      const page = await context.newPage();
      await signIn(page);
      await page.goto(`${server.url}/#/board`, { waitUntil: "networkidle" });
      const requests = page.locator('[data-desk-section="requests"]');
      const filters = page.getByRole("button", { name: "Filters", exact: true });
      const assignee = page.getByRole("combobox", { name: "Filter Tasks by assignee" });
      const count = page.getByRole("button", { name: "Decisions 1" });
      await count.waitFor();
      expect((await page.locator("main header").first().boundingBox())?.height).toBeLessThanOrEqual(46);
      await filters.tap();
      await assignee.tap();
      await page.getByRole("option", { name: "Nobody's" }).tap();
      await requests.getByText("No requests in this view.").waitFor();
      expect(await count.isVisible()).toBe(true);
      expect(await requests.innerText()).not.toMatch(/All clear|Nothing waits on you/);
      await count.tap();
      await requests.getByText("No requests in this view.").waitFor();
      await page.getByRole("button", { name: "Reset" }).tap();
      await expect.poll(() => filters.evaluate((button) => button.matches(":focus"))).toBe(true);
      await requests.getByRole("button", { name: "Answer: Monday" }).tap();
      const clear = requests.getByRole("status").filter({ hasText: "All clear. Nothing waits on you." });
      await clear.waitFor();
      // The scene is decoration: only the sentence is read out.
      const spoken = await clear.ariaSnapshot();
      expect(spoken).toContain("All clear.");
      expect(spoken).toContain("Nothing waits on you.");
      expect(spoken).not.toContain("- img");

      // A failed waiting list cannot confirm an empty Board, even when the open list loaded.
      await page.route("**/api/tasks?waiting_for=me*", (route) => route.fulfill({ status: 500, json: { error: "unavailable" } }));
      await page.reload();
      await requests.getByText("Some requests may be missing.").waitFor();
      expect(await requests.innerText()).not.toMatch(/All clear|Nothing waits on you/);
    } finally {
      await context.close();
    }
  }, 60_000);
});
