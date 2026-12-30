/**
 * End-to-end WebKit verification for the prioritized Runs page (`#/runs`, T-167):
 * - Mixed scenario on 375x812 phone and 1280x800 desktop (12 healthy working Runs + hard-blocked wakes + limits +
 *   slot/busy queue + idle + background): zero clicks to read the first blocked target and reason above all 12 Runs
 * - Limit headline distinguishes runtime-reported reset vs Pier retry estimate; `Details` reveals raw reason and `Computers` link
 * - Run rows show handle, Task title or conversation, and live activity (with quiet / slow-starting Runs sorted first),
 *   folding machine, process `started_at`, short ID, and 2-step `Stop` confirmation inside `Details`
 * - `Idle` and `Background processes` collapse to name + count only (and `Background processes` is omitted when 0)
 * - Loading/error never shows a fake `0 at work`; queue-only, idle-only, empty, and hidden-conversation states match spec
 * - Activity re-sorting over time preserves an open `Ask` draft attached to its original Run
 */

import type { Page } from "playwright";
import { expect } from "vitest";

import type { BackgroundProcessesResponse, QueuedWakeDto, RunsResponse } from "../packages/shared/src/protocol/index.ts";

import { expectReadable } from "./web/contrast.ts";
import { explainPage } from "./web/explain.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const INSPECT_HORIZONTAL_OVERFLOW = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const overflowing = [];
  for (const el of document.querySelectorAll("*")) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (style.textOverflow === "ellipsis" && style.overflowX === "hidden") continue;
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll" || el.tagName === "MAIN") &&
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 1
    ) {
      overflowing.push(el.tagName.toLowerCase() + "." + el.className + " (" + el.scrollWidth + " > " + el.clientWidth + ")");
    }
  }
  return {
    clientWidth,
    docScrollWidth: docEl.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    overflowing,
  };
})()`;

/** Trigger the live refetch as the server would when its queue changes. */
async function captureRunUpdates(page: Page) {
  await page.addInitScript(`(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets = [];
    window.__pierRunsTestSockets = sockets;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        sockets.push(this);
      }
    };
  })()`);

  return async (runId: string) => {
    await page.evaluate(`(() => {
      for (const ws of window.__pierRunsTestSockets ?? []) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "run:status", run_id: ${JSON.stringify(runId)}, status: "running" }) }));
        }
      }
    })()`);
  };
}

describeWeb("Prioritized Runs first screen, folded details, and edge states in WebKit (T-167)", () => {
  it("surfaces blocked items above 12 healthy Runs with zero clicks on 375x812 phone and 1280x800 desktop, in light and dark", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const nowMs = Date.now();
    const isoAgo = (minutes: number): string => new Date(nowMs - minutes * 60_000).toISOString();
    const isoAhead = (minutes: number): string => new Date(nowMs + minutes * 60_000).toISOString();

    const runnerMini = workspace.runnerId;
    const runnerLocal = "22222222-2222-4222-8222-222222222222";
    const quietRunId = "ca510165-3f2a-4c12-9001-000000000165";
    const busyHolderId = "91b00188-4c11-4f20-9001-000000000188";

    const healthyRuns: RunsResponse["runs"] = Array.from({ length: 12 }, (_, index) => ({
      id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      agent_handle: `worker${index + 1}`,
      runner_id: runnerMini,
      runner_name: "studio-mini",
      runtime: "claude",
      for_task: true,
      status: "running" as const,
      conversation: {
        id: `cccc1000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        kind: "task" as const,
        name: null,
        target: `T-${201 + index}`,
      },
      started_at: isoAgo(30 - index),
      side_question: { available: true as const },
      activity: `Running vitest shard ${index + 1}/12`,
      last_activity_at: isoAgo(0.2),
    }));

    const mixedRunsPayload: RunsResponse = {
      runs: [
        // 3 older idle processes (started hours ago)
        ...[1, 2, 3].map((n) => ({
          id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          agent_handle: `idle${n}`,
          runner_id: runnerMini,
          runner_name: "studio-mini",
          runtime: "claude",
          for_task: false,
          status: "idle" as const,
          conversation: {
            id: workspace.channelId,
            kind: "channel" as const,
            name: workspace.channelName,
            target: `#${workspace.channelName}`,
          },
          started_at: isoAgo(120 + n * 15),
          side_question: { available: true as const },
          activity: null,
          last_activity_at: null,
        })),
        ...healthyRuns,
        {
          id: quietRunId,
          agent_handle: "sam",
          runner_id: runnerMini,
          runner_name: "studio-mini",
          runtime: "claude",
          for_task: true,
          status: "running",
          conversation: {
            id: "cccc0165-0000-4000-8000-000000000165",
            kind: "task",
            name: null,
            target: "T-165",
          },
          started_at: isoAgo(180),
          side_question: { available: true },
          activity: "Running pnpm test:pg",
          last_activity_at: isoAgo(9),
        },
        {
          id: busyHolderId,
          agent_handle: "bighead",
          runner_id: runnerMini,
          runner_name: "studio-mini",
          runtime: "claude",
          for_task: false,
          status: "starting",
          conversation: {
            id: "dddd0188-0000-4000-8000-000000000188",
            kind: "thread",
            name: null,
            target: `#${workspace.channelName}:18`,
          },
          started_at: isoAgo(4),
          side_question: { available: false, allowed: true, reason: "The Run has not begun its session yet." },
          activity: null,
          last_activity_at: null,
        },
      ],
      limits: [
        {
          runner_id: runnerLocal,
          runner_name: "local",
          runtime: "codex",
          failure: "quota",
          limit_type: "five_hour",
          reason: "Reached usage limit on codex_account_with_very_long_unbroken_token_0123456789abcdef.",
          reset_reported: false,
          until: isoAhead(40),
          since: isoAgo(20),
        },
      ],
      queued: [
        {
          agent_handle: "unconfigured",
          runner_id: null,
          runner_name: null,
          runtime: null,
          for_task: true,
          conversation: {
            id: "cccc0170-0000-4000-8000-000000000170",
            kind: "task",
            name: null,
            target: "T-170",
          },
          reason: "no_runner",
          since: isoAgo(22),
          until: null,
          held_by: [],
        },
        {
          agent_handle: "linus",
          runner_id: runnerMini,
          runner_name: "studio-mini",
          runtime: "claude",
          for_task: true,
          conversation: {
            id: "cccc0169-0000-4000-8000-000000000169",
            kind: "task",
            name: null,
            target: "T-169",
          },
          reason: "no_task_slot",
          since: isoAgo(6),
          until: null,
          held_by: [quietRunId],
        },
        {
          agent_handle: "bighead",
          runner_id: runnerMini,
          runner_name: "studio-mini",
          runtime: "claude",
          for_task: false,
          conversation: null,
          reason: "busy",
          since: isoAgo(2),
          until: null,
          held_by: [busyHolderId],
        },
      ],
    };

    const bgPayload: BackgroundProcessesResponse = {
      processes: [
        {
          id: "bg-preview-165",
          name: "web-preview",
          agent_handle: "sam",
          command: ["pnpm", "--filter", "docs-site", "preview", "--port", "4173"],
          cwd: "/Users/marlow/.pier/worktrees/T-165/pier",
          pid: 48210,
          started_at: isoAgo(16),
          log_path: "/Users/marlow/.pier/bg/bg-preview-165.log",
          runner_id: runnerMini,
          runner_name: "studio-mini",
        },
      ],
    };

    const mockTasks = [
      {
        id: "aaaa0170-0000-4000-8000-000000000170",
        ref: "T-170",
        title: "Assign machine for staging webhook bot",
        status: "todo",
        assignee: "unconfigured",
        workroom_conversation_id: "cccc0170-0000-4000-8000-000000000170",
        home: null,
        origin_message_id: null,
        depends_on: [],
        blocked: false,
        waiting_on: null,
        waiting_for: null,
        waiting_for_kind: null,
        waiting_note: null,
        waiting_event_id: null,
        waiting_since: null,
        result: null,
        created_by: workspace.owner.handle,
        created_at: isoAgo(25),
        updated_at: isoAgo(22),
      },
      {
        id: "aaaa0165-0000-4000-8000-000000000165",
        ref: "T-165",
        title: "Polish Doc comment anchor highlights",
        status: "in_progress",
        assignee: "sam",
        workroom_conversation_id: "cccc0165-0000-4000-8000-000000000165",
        home: null,
        origin_message_id: null,
        depends_on: [],
        blocked: false,
        waiting_on: null,
        waiting_for: null,
        waiting_for_kind: null,
        waiting_note: null,
        waiting_event_id: null,
        waiting_since: null,
        result: null,
        created_by: workspace.owner.handle,
        created_at: isoAgo(40),
        updated_at: isoAgo(9),
      },
    ];

    for (const [viewport, isMobile, scheme] of [
      [{ width: 375, height: 812 }, true, "light"],
      [{ width: 375, height: 812 }, true, "dark"],
      [{ width: 1280, height: 800 }, false, "light"],
    ] as const) {
      let stoppedRunId: string | null = null;
      const context = await browser.newContext({
        serviceWorkers: "block",
        viewport,
        isMobile,
        hasTouch: isMobile,
        colorScheme: scheme,
      });
      const page = await context.newPage();
      const explained = explainPage(page);

      await page.route("**/api/runs", async (route) => {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mixedRunsPayload) });
      });
      await page.route("**/api/runs/*/stop", async (route) => {
        const match = /\/api\/runs\/([^/]+)\/stop$/.exec(route.request().url());
        stoppedRunId = match?.[1] ?? null;
        await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      });
      await page.route("**/api/background", async (route) => {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(bgPayload) });
      });
      await page.route("**/api/tasks**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ tasks: mockTasks, truncated: false }),
        });
      });

      try {
        await signIn(page);
        await page.goto(`${server.url}/#/runs`, { waitUntil: "networkidle" });
        await explained.waitFor('h1:has-text("Runs")');

        // Header shows exact `14 at work` (12 healthy + sam + bighead), never counting the 3 idle Runs.
        const headerText = (await page.locator("main header").textContent()) ?? "";
        expect(headerText).toContain("14 at work");
        expect(headerText).not.toContain("alive");

        // On the desktop rail the count hangs off the icon's corner: the icons stay in one line and the count inside the rail (T-1751).
        if (!isMobile) {
          const tools = page.getByRole("navigation", { name: "Workspace tools" });
          const runs = tools.getByRole("link", { name: "Runs, 14 at work" });
          const boxes = await Promise.all((await tools.locator("svg").all()).map((icon) => icon.boundingBox()));
          expect(new Set(boxes.map((box) => box!.x + box!.width / 2)).size).toBe(1);
          const [count, rail] = await Promise.all([runs.getByText("14", { exact: true }).boundingBox(), tools.boundingBox()]);
          expect(count!.x).toBeGreaterThanOrEqual(boxes[0]!.x + boxes[0]!.width);
          expect(count!.x + count!.width).toBeLessThanOrEqual(rail!.x + rail!.width);
          await expectReadable(page, 'nav[aria-label="Workspace tools"]', 1);
          await page.emulateMedia({ colorScheme: scheme });
        }

        // Limit banner distinguishes Pier retry estimate and links to `Computers`.
        const limitBanner = page.locator('main [role="status"]').first();
        const limitText = (await limitBanner.textContent()) ?? "";
        expect(limitText).toContain("Codex on local · Usage limit (five_hour) · Pier tries again after");
        expect(await limitBanner.getByRole("link", { name: "Computers", exact: true }).getAttribute("href")).toBe(
          "#/computers",
        );

        // Zero clicks on 375x812 and 1280x800 to read the blocked target (`T-170` + title) and reason above all 12 Runs!
        const blockedSection = page.locator('section[aria-label="Blocked"]');
        await blockedSection.waitFor();
        const blockedBox = await blockedSection.boundingBox();
        expect(blockedBox).not.toBeNull();
        expect((blockedBox?.y ?? 9999) + (blockedBox?.height ?? 9999)).toBeLessThan(viewport.height - 60);
        const blockedText = (await blockedSection.textContent()) ?? "";
        expect(blockedText).toContain("@unconfigured");
        expect(blockedText).toContain("No computer set");
        expect(blockedText).toContain("in T-170 · Assign machine for staging webhook bot");
        expect(blockedText).toContain("the agent has no runtime or computer set, so it cannot be woken");

        // `At work` floats quiet `@sam` (`no activity for 9 min`) and slow-starting `@bighead` (`starting for 4 min`) ahead of `@worker1`..`@worker12`.
        const atWorkItems = page.locator('section[aria-label="At work"] > ul > li');
        expect(await atWorkItems.count()).toBe(14);
        const firstAtWorkText = (await atWorkItems.nth(0).textContent()) ?? "";
        const secondAtWorkText = (await atWorkItems.nth(1).textContent()) ?? "";
        expect(firstAtWorkText).toContain("@sam");
        expect(firstAtWorkText).toContain("in T-165 · Polish Doc comment anchor highlights");
        expect(firstAtWorkText).toContain("no activity for 9 min");
        // Reused Run `started_at` (3h ago) and short ID are folded out of the main row.
        expect(firstAtWorkText).not.toContain("3 h");
        expect(firstAtWorkText).not.toContain("ca510165");

        expect(secondAtWorkText).toContain("@bighead");
        expect(secondAtWorkText).toContain("starting for 4 min");

        // Normal slot/busy waits sit after `At work`, each item appearing once, with linked slot holder and hidden-conversation placeholder.
        const waitingSection = page.locator('section[aria-label="Waiting for a Run"]');
        const waitingText = (await waitingSection.textContent()) ?? "";
        expect(waitingText).not.toContain("@unconfigured");
        expect(waitingText).toContain("@linus");
        expect(waitingText).toContain("at work: @sam in T-165");
        expect(await waitingSection.locator('a[href="#/t/T-165"]').count()).toBe(1);
        expect(waitingText).toContain("in a conversation you cannot see");

        // Folded `Idle` and `Background processes` bars show ONLY name and count until expanded.
        const idleButton = page.locator('section[aria-label="Idle"] > button[aria-controls="runs-idle-body"]');
        expect(((await idleButton.textContent()) ?? "").replace(/\s+/g, " ").trim()).toBe("Idle3");
        const bgButton = page.locator(
          'section[aria-label="Background processes"] > button[aria-controls="runs-background-body"]',
        );
        expect(((await bgButton.textContent()) ?? "").replace(/\s+/g, " ").trim()).toBe("Background processes1");

        // Expanding `Details` on `@sam` reveals machine, started time, short ID, and 2-step `Stop` confirmation note.
        await atWorkItems.nth(0).getByRole("button", { name: "Details of @sam Run" }).click();
        const expandedSamText = (await atWorkItems.nth(0).textContent()) ?? "";
        expect(expandedSamText).toContain("on studio-mini");
        expect(expandedSamText).toContain("ca510165");
        await atWorkItems.nth(0).getByRole("button", { name: "Stop the Run of @sam" }).click();
        expect((await atWorkItems.nth(0).textContent()) ?? "").toContain(
          "Stopping a Run ends its processes at once; the agent wakes again only for what is said next.",
        );
        await atWorkItems.nth(0).getByRole("button", { name: "Stop @sam now" }).click();
        await expect.poll(() => stoppedRunId).toBe(quietRunId);

        // Expand limit details, idle list, and background processes and verify zero horizontal overflow.
        await limitBanner.getByRole("button", { name: /Details of Codex limit/ }).click();
        await idleButton.click();
        expect((await page.locator("#runs-idle-body").textContent()) ?? "").not.toContain("waiting");
        await bgButton.click();

        const overflow = (await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW)) as {
          clientWidth: number;
          docScrollWidth: number;
          bodyScrollWidth: number;
          overflowing: string[];
        };
        expect(overflow.docScrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
        expect(overflow.bodyScrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
        expect(overflow.overflowing).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 45_000);

  it("shows the working Run before 11 waits and follows offline machines through live queue changes (T-1382)", async ({
    web: { browser, signIn, workspace },
  }) => {
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const activity = "Checking the phone layout in WebKit";
    const runs: RunsResponse["runs"] = [{
      id: "30000000-0000-4000-8000-000000000001",
      agent_handle: "marlow",
      runner_id: workspace.runnerId,
      runner_name: "studio-mini",
      runtime: "codex",
      for_task: false,
      status: "running",
      conversation: { id: workspace.channelId, kind: "channel", name: workspace.channelName, target: `#${workspace.channelName}` },
      started_at: ago(3),
      side_question: { available: true },
      activity,
      last_activity_at: ago(0),
    }];
    const offline: QueuedWakeDto[] = Array.from({ length: 11 }, (_, i) => ({
      agent_handle: "keel",
      runner_id: "laptop",
      runner_name: "laptop-ada",
      runtime: "claude",
      for_task: true,
      conversation: i === 10 ? null : { id: `conv-${i}`, kind: "task", name: null, target: `T-${101 + i}` },
      reason: "runner_offline",
      since: ago(12 - i),
      until: null,
      held_by: [],
    }));

    for (const mobile of [true, false]) {
      const viewport = mobile ? { width: 375, height: 812 } : { width: 1280, height: 800 };
      const context = await browser.newContext({ serviceWorkers: "block", viewport, isMobile: mobile, hasTouch: mobile });
      try {
        const page = await context.newPage();
        const refresh = await captureRunUpdates(page);
        let queued = offline;
        await page.route("**/api/runs", (route) => route.fulfill({ json: { runs, queued } }));
        await signIn(page);
        if (mobile) {
          await page.locator("[data-mobile-bottom-nav]").getByRole("button", { name: "More, 1 Run at work" }).click();
          await page.getByRole("menuitem", { name: /^Runs\b/ }).click();
        } else {
          await page.getByRole("link", { name: "Runs, 1 at work" }).click();
        }

        const group = page.getByRole("button", { name: /laptop-ada Offline/ });
        await group.waitFor();
        const summary = await page.getByText(activity).boundingBox();
        expect(summary!.y).toBeGreaterThan(0);
        expect(summary!.y + summary!.height).toBeLessThan(viewport.height - 60);
        expect(summary!.y + summary!.height).toBeLessThan((await group.boundingBox())!.y);
        expect(await group.innerText()).toContain("11 wakes waiting");
        expect(await group.getAttribute("aria-expanded")).toBe("false");
        const blocked = page.getByRole("region", { name: "Blocked" });
        expect(await blocked.getByText("11", { exact: true }).count()).toBe(1);
        expect(await blocked.getByRole("link").count()).toBe(0);
        await group.press("Enter");
        const rows = blocked.locator("ul ul > li");
        expect(await rows.count()).toBe(11);
        expect(await rows.first().getByRole("link", { name: "T-101" }).getAttribute("href")).toBe("#/t/T-101");
        expect(await rows.last().innerText()).toContain("in a conversation you cannot see");

        // A new machine moves ahead of the open group. Its waits stay folded, and a pause is visible on its own.
        const other = offline.slice(3, 5).map((wake) => ({
          ...wake, runner_id: "other", runner_name: "workstation-" + "x".repeat(60), since: ago(30),
        }));
        queued = [...other, ...offline.slice(0, 2), { ...offline[2]!, reason: "runner_paused", paused_by: "owner" }];
        await refresh(runs[0]!.id);
        await blocked.getByText(/is paused by an owner/).waitFor();
        expect(await blocked.getByText("1", { exact: true }).count()).toBe(1);
        const offlineSection = page.getByRole("region", { name: "Waiting for a computer" });
        expect(await offlineSection.getByText("4", { exact: true }).count()).toBe(1);
        expect(await group.getAttribute("aria-expanded")).toBe("true");
        expect(await group.innerText()).toContain("2 wakes waiting");
        const second = page.getByRole("button", { name: /workstation-/ });
        expect(await second.getAttribute("aria-expanded")).toBe("false");
        expect(await offlineSection.locator("ul ul > li").count()).toBe(2);
        await second.click();
        expect(await offlineSection.locator("ul ul > li").count()).toBe(4);
        await group.press("Space");
        expect(await offlineSection.locator("ul ul > li").count()).toBe(2);
        expect(await second.getAttribute("aria-expanded")).toBe("true");
        expect(await page.evaluate(INSPECT_HORIZONTAL_OVERFLOW)).toMatchObject({ overflowing: [] });

        // The other machine returns. A sole remaining wait needs no click, then the section disappears.
        queued = [offline[1]!];
        await refresh(runs[0]!.id);
        await blocked.getByRole("link", { name: "T-102" }).waitFor();
        expect(await blocked.getByText("1", { exact: true }).count()).toBe(1);
        expect(await blocked.getByRole("button").count()).toBe(0);
        expect(await blocked.innerText()).toContain("the computer laptop-ada is not connected");
        queued = [];
        await refresh(runs[0]!.id);
        await blocked.waitFor({ state: "detached" });
        expect(await page.getByText(activity).isVisible()).toBe(true);
      } finally {
        await context.close();
      }
    }
  }, 45_000);

  it("handles loading/error without fake zeros, queue-only, idle-only, empty state, and preserves open Ask drafts across re-sorting", async ({
    web: { browser, server, signIn, workspace },
  }) => {
    const context = await browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const pushRunStatusUpdate = await captureRunUpdates(page);

    let runsStatus = 500;
    let runsBody: unknown = { error: { code: "INTERNAL", message: "Runs temporarily unavailable." } };

    await page.route("**/api/runs", async (route) => {
      await route.fulfill({
        status: runsStatus,
        contentType: "application/json",
        body: JSON.stringify(runsBody),
      });
    });
    await page.route("**/api/background", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ processes: [] }),
      });
    });

    try {
      await signIn(page);

      // 1. Fetch failure: shows error alert and NEVER shows a fake `0 at work` or `Background processes / None.`.
      await page.goto(`${server.url}/#/runs`, { waitUntil: "networkidle" });
      await page.waitForSelector('[role="alert"]');
      expect((await page.locator("main header").textContent()) ?? "").toBe("Runs");
      expect((await page.locator("main").textContent()) ?? "").toContain("Runs temporarily unavailable.");
      expect((await page.locator("main").textContent()) ?? "").not.toContain("Background processes");

      // 2. Completely empty: shows `0 at work` in header and only `"No agent is at work."` in body.
      runsStatus = 200;
      runsBody = { runs: [], limits: [], queued: [] };
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector('h1:has-text("Runs")');
      expect((await page.locator("main header").textContent()) ?? "").toContain("0 at work");
      expect((await page.locator("main > div:not([data-notices])").textContent()) ?? "").toBe("No agent is at work.");

      // 3. Queue-only: directly shows reason without `"No agent is at work."`.
      const nowMs = Date.now();
      runsBody = {
        runs: [],
        limits: [],
        queued: [
          {
            agent_handle: "scout",
            runner_id: workspace.runnerId,
            runner_name: "studio-mini",
            runtime: "codex",
            for_task: false,
            conversation: null,
            reason: "runner_offline",
            since: new Date(nowMs - 180_000).toISOString(),
            until: null,
            held_by: [],
          },
        ],
      };
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector('section[aria-label="Blocked"]');
      const queueOnlyText = (await page.locator("main > div:not([data-notices])").textContent()) ?? "";
      expect(queueOnlyText).not.toContain("No agent is at work.");
      expect(queueOnlyText).toContain("in a conversation you cannot see");
      expect(queueOnlyText).toContain("the computer studio-mini is not connected");

      // 4. Idle-only: shows only the folded `Idle` count bar, no `"No agent is at work."`.
      runsBody = {
        runs: [
          {
            id: "00000000-0000-4000-8000-000000000099",
            agent_handle: "pick",
            runner_id: workspace.runnerId,
            runner_name: "studio-mini",
            runtime: "claude",
            for_task: false,
            status: "idle",
            conversation: {
              id: workspace.channelId,
              kind: "channel",
              name: workspace.channelName,
              target: `#${workspace.channelName}`,
            },
            started_at: new Date(nowMs - 600_000).toISOString(),
            side_question: { available: true },
          },
        ],
        limits: [],
        queued: [],
      };
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector('section[aria-label="Idle"]');
      expect(((await page.locator("main > div:not([data-notices])").textContent()) ?? "").replace(/\s+/g, " ").trim()).toBe("Idle1");

      // 5. Activity re-sorting preserves an open `Ask` panel and its draft on the original Run.
      const runAlphaId = "aaaa1111-0000-4000-8000-000000000001";
      const runBetaId = "bbbb2222-0000-4000-8000-000000000002";
      runsBody = {
        runs: [
          {
            id: runAlphaId,
            agent_handle: "alpha",
            runner_id: workspace.runnerId,
            runner_name: "studio-mini",
            runtime: "claude",
            for_task: false,
            status: "running",
            conversation: {
              id: workspace.channelId,
              kind: "channel",
              name: workspace.channelName,
              target: `#${workspace.channelName}`,
            },
            started_at: new Date(nowMs - 600_000).toISOString(),
            side_question: { available: true },
            activity: "Reading docs/DESIGN.md",
            last_activity_at: new Date(nowMs - 10_000).toISOString(),
          },
          {
            id: runBetaId,
            agent_handle: "beta",
            runner_id: workspace.runnerId,
            runner_name: "studio-mini",
            runtime: "claude",
            for_task: false,
            status: "running",
            conversation: {
              id: workspace.channelId,
              kind: "channel",
              name: workspace.channelName,
              target: `#${workspace.channelName}`,
            },
            started_at: new Date(nowMs - 120_000).toISOString(),
            side_question: { available: true },
            activity: "Running migration check",
            last_activity_at: new Date(nowMs - 15_000).toISOString(),
          },
        ],
        limits: [],
        queued: [],
      };
      await page.reload({ waitUntil: "networkidle" });
      const rows = page.locator('section[aria-label="At work"] > ul > li');
      await expect.poll(async () => await rows.count()).toBe(2);
      expect((await rows.nth(0).textContent()) ?? "").toContain("@alpha");
      expect((await rows.nth(1).textContent()) ?? "").toContain("@beta");

      // Open `Ask` on `@beta` (currently 2nd row) and enter an unsent question draft.
      await rows.nth(1).getByRole("button", { name: /Ask a side question of @beta/ }).click();
      const betaTextarea = page.getByRole("textbox", { name: "Question for @beta" });
      await betaTextarea.fill("Why is migration check quiet?");

      // Now `@beta` goes quiet for 7 minutes and re-sorts in-place above `@alpha` upon live `run:status` invalidation.
      runsBody = {
        ...(runsBody as RunsResponse),
        runs: [
          (runsBody as RunsResponse).runs[0]!,
          {
            ...(runsBody as RunsResponse).runs[1]!,
            last_activity_at: new Date(Date.now() - 7 * 60_000).toISOString(),
          },
        ],
      };
      await pushRunStatusUpdate(runBetaId);
      await expect.poll(async () => (await rows.nth(0).textContent()) ?? "").toContain("@beta");
      // `@beta` moved in-place from index 1 to index 0 with its `Ask` panel still open and draft intact, while `@alpha` (now index 1) has no open `Ask` panel!
      expect(await rows.nth(0).getByRole("textbox", { name: "Question for @beta" }).inputValue()).toBe(
        "Why is migration check quiet?",
      );
      expect(await rows.nth(1).locator("textarea").count()).toBe(0);

      // Now `@alpha` goes quiet for 12 minutes and re-sorts in-place back above `@beta` while `@beta`'s Ask panel remains open!
      runsBody = {
        ...(runsBody as RunsResponse),
        runs: [
          {
            ...(runsBody as RunsResponse).runs[0]!,
            last_activity_at: new Date(Date.now() - 12 * 60_000).toISOString(),
          },
          (runsBody as RunsResponse).runs[1]!,
        ],
      };
      await pushRunStatusUpdate(runAlphaId);
      await expect.poll(async () => (await rows.nth(0).textContent()) ?? "").toContain("@alpha");
      expect(await rows.nth(0).locator("textarea").count()).toBe(0);
      expect(await rows.nth(1).getByRole("textbox", { name: "Question for @beta" }).inputValue()).toBe(
        "Why is migration check quiet?",
      );

      // 6. Transitioning `running -> idle -> running` on `@beta` preserves open `Ask` + `Details` panels (auto-expanding `Idle` on transition).
      await rows.nth(1).getByRole("button", { name: "Details of @beta Run" }).click();
      expect((await rows.nth(1).textContent()) ?? "").toContain("bbbb2222");

      runsBody = {
        ...(runsBody as RunsResponse),
        runs: [
          (runsBody as RunsResponse).runs[0]!,
          {
            ...(runsBody as RunsResponse).runs[1]!,
            status: "idle",
            activity: null,
            last_activity_at: null,
          },
        ],
      };
      await pushRunStatusUpdate(runBetaId);
      const idleRows = page.locator("#runs-idle-body > li");
      await expect.poll(async () => await idleRows.count()).toBe(1);
      expect((await idleRows.nth(0).textContent()) ?? "").toContain("bbbb2222");
      expect(await idleRows.nth(0).getByRole("textbox", { name: "Question for @beta" }).inputValue()).toBe(
        "Why is migration check quiet?",
      );

      // Next turn begins on the same Run (`idle -> running`): open `Ask` draft and `Details` remain open in `At work`.
      runsBody = {
        ...(runsBody as RunsResponse),
        runs: [
          (runsBody as RunsResponse).runs[0]!,
          {
            ...(runsBody as RunsResponse).runs[1]!,
            status: "running",
            activity: "Resuming follow-up turn",
            last_activity_at: new Date().toISOString(),
          },
        ],
      };
      await pushRunStatusUpdate(runBetaId);
      await expect.poll(async () => await rows.count()).toBe(2);
      expect((await rows.nth(1).textContent()) ?? "").toContain("bbbb2222");
      expect(await rows.nth(1).getByRole("textbox", { name: "Question for @beta" }).inputValue()).toBe(
        "Why is migration check quiet?",
      );
    } finally {
      await context.close();
    }
  }, 35_000);
});
