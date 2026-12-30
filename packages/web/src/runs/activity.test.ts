import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { formatWakeWait, type QueuedWakeDto, type RunDto, type TaskDto } from "@pier/shared/protocol";

import { BusyWaitNote } from "../ui/BusyWaitNote.tsx";
import {
  activeRunForTask,
  busyTargetForWake,
  describeRunActivity,
  describeTaskActivity,
  doingBriefly,
  doingNow,
  heldByForWake,
  awaitsUsageCheck,
  queuedWakeForTask,
  WAKE_WAIT_LABEL,
  wakeWaitLabel,
} from "./activity.ts";

const NOW = Date.parse("2026-12-06T17:10:00.000Z");

const run = (overrides: Partial<RunDto> = {}): RunDto => ({
  id: "run-1",
  agent_handle: "max",
  runner_id: "runner-macbook",
  runner_name: "macbook",
  runtime: "claude",
  for_task: true,
  status: "running",
  conversation: { id: "room-27", kind: "task", name: null, target: "T-27" },
  started_at: "2026-12-06T17:00:00.000Z",
  side_question: { available: true },
  activity: "Running pnpm test",
  last_activity_at: "2026-12-06T17:09:45.000Z",
  ...overrides,
});

describe("describeRunActivity", () => {
  it("shows just now under 1 min, no activity from 1 min, and amber stale from 3 min", () => {
    expect(describeRunActivity(run({ last_activity_at: "2026-12-06T17:09:05.000Z" }), NOW)).toEqual({
      summary: "Running pnpm test",
      age: "just now",
      stale: false,
    });
    expect(describeRunActivity(run({ last_activity_at: "2026-12-06T17:09:00.000Z" }), NOW)).toEqual({
      summary: "Running pnpm test",
      age: "no activity for 1 min",
      stale: false,
    });
    expect(describeRunActivity(run({ last_activity_at: "2026-12-06T17:07:00.000Z" }), NOW)).toEqual({
      summary: "Running pnpm test",
      age: "no activity for 3 min",
      stale: true,
    });
  });

  it("hides idle Runs, unseen conversations, and legacy Runs with neither summary nor timestamp", () => {
    expect(describeRunActivity(run({ status: "idle" }), NOW)).toBeNull();
    expect(describeRunActivity(run({ conversation: null }), NOW)).toBeNull();
    expect(describeRunActivity(run({ activity: null, last_activity_at: null }), NOW)).toBeNull();
  });
});

describe("describeTaskActivity", () => {
  const baseTask: Pick<TaskDto, "workroom_conversation_id" | "assignee" | "active_run"> = {
    workroom_conversation_id: "room-27",
    assignee: "max",
    active_run: null,
  };

  it("prefers the assignee's working Run and flags when another agent is working in the workroom", () => {
    const peerRun = run({ id: "run-peer", agent_handle: "tibo", activity: "Reading packages/daemon/src/daemon.ts" });
    const ownRun = run({ id: "run-own", agent_handle: "max", activity: "Editing packages/web/src/ui/Runs.tsx" });

    expect(activeRunForTask(baseTask, [peerRun, ownRun])?.id).toBe("run-own");
    expect(describeTaskActivity(baseTask, [peerRun], NOW)).toMatchObject({
      agentHandle: "tibo",
      byOtherAgent: true,
      summary: "Reading packages/daemon/src/daemon.ts",
      age: "just now",
      stale: false,
    });
  });

  it("falls back to task.active_run before live Runs load, and clears as soon as live Runs show idle", () => {
    const withSnapshot = {
      ...baseTask,
      active_run: {
        id: "run-own",
        agent_handle: "max",
        status: "running" as const,
        activity: "Thinking…",
        last_activity_at: "2026-12-06T17:06:00.000Z",
        started_at: "2026-12-06T17:05:00.000Z",
      },
    };
    expect(describeTaskActivity(withSnapshot, undefined, NOW)).toMatchObject({
      summary: "Thinking…",
      age: "no activity for 4 min",
      stale: true,
    });
    // Live `/api/runs` overrides the older Task snapshot once the Run goes idle.
    expect(describeTaskActivity(withSnapshot, [run({ status: "idle" })], NOW)).toBeNull();
  });
});

const said = (at: string, text = "The server part is done.") => ({ text, at });

describe("doingNow", () => {
  it("quotes what the agent last said, the time first, without its label", () => {
    expect(doingNow({ said: said("2026-12-06T16:20:00.000Z", "TL;DR: The server part is done."), summary: "Running command" }, NOW)).toBe("50m ago “The server part is done.”");
    expect(doingNow({ said: said("2026-12-06T17:09:30.000Z"), summary: null }, NOW)).toBe("just now “The server part is done.”");
  });

  it("before a word is said, tells what a tool works on, and nothing for what every Run reports", () => {
    expect(doingNow({ said: null, summary: "Editing src/app.ts" }, NOW)).toBe("Editing src/app.ts");
    for (const summary of ["Running command", "Using a tool", "Thinking…", "Writing reply…", "Waiting…", null]) expect(doingNow({ said: null, summary }, NOW)).toBeNull();
  });

  it("keeps the words alone for a short line, without the web addresses in them", () => {
    const words = (text: string) => doingBriefly({ said: said("2026-12-06T16:20:00.000Z", text), summary: "Running command" }, NOW);
    expect(words("TL;DR: The server part is done.")).toBe("The server part is done.");
    expect(words("网页改名做好了，draft PR #807（https://github.com/acme/app/pull/807），等评审。")).toBe("网页改名做好了，draft PR #807，等评审。");
    expect(words("Opened the PR (https://github.com/acme/app/pull/…")).toBe("Opened the PR");
    expect(words("https://github.com/acme/app/pull/807/files，请看")).toBe("PR #807，请看");
    expect(words("See https://docs.example.com/a/b?c=1. Then merge.")).toBe("See docs.example.com. Then merge.");
    expect(doingBriefly({ said: null, summary: "Editing src/app.ts" }, NOW)).toBe("Editing src/app.ts");
    expect(doingBriefly({ said: null, summary: "Thinking…" }, NOW)).toBeNull();
  });

  it("takes the words of the agent asked, not of the one who asks, when both are at work", () => {
    const asked = { workroom_conversation_id: "room-27", assignee: "max", active_run: null, status: "waiting", waiting_for: "tibo", waiting_for_kind: "agent" } as const;
    const runs = [run({ last_said: said("2026-12-06T17:00:00.000Z", "Asked tibo.") }), run({ id: "run-2", agent_handle: "tibo", last_said: null })];
    expect(describeTaskActivity(asked, runs, NOW)).toMatchObject({ agentHandle: "tibo", said: null });
    expect(describeTaskActivity({ ...asked, status: "in_progress" }, runs, NOW)).toMatchObject({ agentHandle: "max", said: { text: "Asked tibo." } });
  });
});

const busyWake = (heldBy: readonly string[]): QueuedWakeDto => ({
  agent_handle: "max",
  runner_id: "runner-macbook",
  runner_name: "macbook",
  runtime: "claude",
  for_task: false,
  conversation: { id: "room-80", kind: "task", name: null, target: "T-80" },
  reason: "busy",
  since: "2026-12-06T17:08:00.000Z",
  until: null,
  held_by: heldBy,
});

const stripTags = (html: string): string => html.replaceAll(/<[^>]+>/g, "");

describe("busyTargetForWake, queuedWakeForTask, and BusyWaitNote (T-78)", () => {
  const threadRun = run({
    id: "run-thread",
    agent_handle: "max",
    conversation: { id: "thread-130", kind: "thread", name: null, target: "#dev:130" },
  });
  const hiddenRun = run({ id: "run-hidden", agent_handle: "max", conversation: null });

  it("resolves the visible target conversation of a busy Run and falls back to null when hidden or gone", () => {
    expect(WAKE_WAIT_LABEL.busy).toBe("Busy");
    expect(busyTargetForWake(busyWake(["run-thread"]), [threadRun])).toBe("#dev:130");
    expect(heldByForWake(busyWake(["run-thread"]), [threadRun])).toEqual([{ agent_handle: "max", target: "#dev:130" }]);

    expect(busyTargetForWake(busyWake(["run-hidden"]), [hiddenRun])).toBeNull();
    expect(heldByForWake(busyWake(["run-hidden"]), [hiddenRun])).toEqual([{ agent_handle: "max", target: null }]);

    expect(busyTargetForWake(busyWake(["run-vanished"]), [threadRun])).toBeNull();
    expect(busyTargetForWake({ ...busyWake(["run-thread"]), reason: "no_slot" }, [threadRun])).toBeNull();
  });

  it("carries busyTarget into unassigned Task queued wakes and falls back to elsewhere on snapshots", () => {
    const unassignedTask: Pick<TaskDto, "workroom_conversation_id" | "queued_wake"> = {
      workroom_conversation_id: "room-80",
      queued_wake: { agent_handle: "max", reason: "busy", since: "2026-12-06T17:08:00.000Z", until: null },
    };

    // Before `/api/runs` loads, only the Task snapshot is available: busyTarget is null -> plain "elsewhere".
    expect(queuedWakeForTask(unassignedTask, undefined, undefined)).toEqual({
      agent_handle: "max",
      reason: "busy",
      since: "2026-12-06T17:08:00.000Z",
      until: null,
      runner_name: null,
      heldBy: [],
      busyTarget: null,
    });

    // Once `/api/runs` loads, the busy Run's thread target is resolved.
    expect(queuedWakeForTask(unassignedTask, [threadRun], [busyWake(["run-thread"])])).toEqual({
      agent_handle: "max",
      reason: "busy",
      since: "2026-12-06T17:08:00.000Z",
      until: null,
      runner_name: "macbook",
      heldBy: [{ agent_handle: "max", target: "#dev:130" }],
      busyTarget: "#dev:130",
    });

    // Live `/api/runs` clears stale snapshots once nothing waits.
    expect(queuedWakeForTask(unassignedTask, [threadRun], [])).toBeUndefined();
  });

  it("tells an account whose usage is still to be read from one that cannot be used, live and from a snapshot (T-2377)", () => {
    const waits = { reason: "account_unavailable", account: "team", account_obstacle: "usage_unread", until: null } as const;
    const live = queuedWakeForTask({ workroom_conversation_id: "room-80", queued_wake: null }, [], [{ ...busyWake([]), ...waits }])!;
    const snapshot = queuedWakeForTask({ workroom_conversation_id: "room-80", queued_wake: { agent_handle: "max", since: "2026-12-06T17:08:00.000Z", ...waits } }, undefined, undefined)!;
    expect([live, snapshot].map((wake) => [wakeWaitLabel(wake), awaitsUsageCheck(wake), wake.account])).toEqual([["Usage check pending", true, "team"], ["Usage check pending", true, "team"]]);
    // With a time it could not be read, and an older server gives no obstacle.
    for (const other of [{ ...waits, until: "2026-12-06T17:25:00.000Z" }, { ...waits, account_obstacle: "signed_out" as const }, { reason: waits.reason }]) {
      expect([wakeWaitLabel(other), awaitsUsageCheck(other)]).toEqual(["Account unavailable", false]);
    }
  });

  it("renders BusyWaitNote with a clickable link for visible targets and matches CLI formatWakeWait word for word", () => {
    const wake = busyWake(["run-thread"]);

    const linkedHtml = renderToStaticMarkup(createElement(BusyWaitNote, { target: "#dev:130" }));
    expect(linkedHtml).toContain('href="#/c/dev%3A130"');
    expect(stripTags(linkedHtml)).toBe(formatWakeWait(wake, [{ agent_handle: "max", target: "#dev:130" }], (iso) => iso));

    const docHtml = renderToStaticMarkup(createElement(BusyWaitNote, { target: "D-12" }));
    expect(docHtml).toContain('href="#/d/D-12"');
    expect(stripTags(docHtml)).toBe(formatWakeWait(wake, [{ agent_handle: "max", target: "D-12" }], (iso) => iso));

    const plainHtml = renderToStaticMarkup(createElement(BusyWaitNote, { target: null }));
    expect(plainHtml).not.toContain("<a");
    expect(stripTags(plainHtml)).toBe(formatWakeWait(wake, [], (iso) => iso));
  });
});
