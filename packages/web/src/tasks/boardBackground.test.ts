import { describe, expect, it } from "vitest";

import type { BackgroundEnd, ConversationBackgroundDto } from "@pier/shared/protocol";

import { boardBackground } from "./boardBackground.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 17, 12, minute)).toISOString();
const now = Date.parse(at(30));
const task = { ref: "T-1", title: "Ship it" };
const other = { ref: "T-2", title: "Check it" };
const origin = { target: task.ref, home_id: "home", tasks: [task] };
const thread = { ...origin, target: "#news:84" };
const entry = (name: string, fields: Partial<ConversationBackgroundDto> = {}): ConversationBackgroundDto => ({
  id: name, name, agent_handle: "ada", runner_name: "mini", started_at: at(0), end: null,
  online: true, conversation_id: "room", origin, ...fields,
});
const end = (minute: number, exit_code: number | null, outcome: BackgroundEnd["outcome"] = "exited"): BackgroundEnd =>
  ({ outcome, ended_at: at(minute), exit_code, signal: null });
const server = entry("dev");
const failure = entry("deploy-1", { origin: thread, conversation_id: "thread", end: end(1, 1) });

describe("background processes on the Board", () => {
  it("hides an empty list, including older servers without origins", () => {
    for (const rows of [undefined, [], [entry("old", { origin: undefined })]]) expect(boardBackground(rows, now, {})).toBeUndefined();
  });

  it("keeps the origin link, and counts a shared thread once without picking a Task, even after filtering", () => {
    const shared = entry("shared", { origin: { ...thread, tasks: [task, other] } });
    const alone = entry("channel", { origin: { ...origin, target: "#news", tasks: [] } });
    const everyone = entry("no-home", { origin: { ...origin, home_id: null, target: other.ref, tasks: [other] } });
    const rows = [shared, alone, everyone];
    expect(boardBackground(rows, now, {})?.running).toBe(3);
    expect(boardBackground(rows, now, { homeId: null })?.processes.map((row) => row.name)).toEqual(["no-home"]);
    expect(boardBackground(rows, now, { homeId: "home" })?.running).toBe(2);
    const filtered = boardBackground(rows, now, { taskRefs: new Set(["T-1"]) });
    expect(filtered?.processes.map((row) => row.origin)).toEqual([shared.origin]);
    expect(filtered?.byTask.size).toBe(0);
    expect(boardBackground(rows, now, { homeId: null, taskRefs: new Set(["T-1"]) })).toBeUndefined();
  });

  it("shows the latest failure first, then a live process, counting only other unfinished ones", () => {
    const processes = [server, failure, entry("old", { end: end(0, 0) }), entry("offline", { online: false })];
    const list = boardBackground(processes, now, {});
    expect(list).toMatchObject({ running: 1, failed: 1, ended: 1, offline: 1 });
    expect(list?.byTask.get(task.ref)).toMatchObject({
      shown: [{ name: "deploy-1", origin: thread }, { name: "dev", origin }], more: 1,
    });
    const away = boardBackground([entry("offline", { online: false })], now, {});
    expect(away?.running).toBe(0);
    expect(away?.byTask.get(task.ref)?.shown[0]?.standing.text).toBe("mini is offline · running when last seen");
  });

  it("keeps completed retries in the list without reviving a superseded failure on a Task row", () => {
    for (const result of [end(2, 0), end(2, null, "stopped"), end(2, null, "unknown")]) {
      const retry = entry("deploy-2", { end: result });
      const rows = [failure, retry];
      expect(boardBackground(rows, now, {})?.byTask.size).toBe(0);
      const list = boardBackground([...rows, server], now, {});
      expect(list?.processes).toHaveLength(3);
      // The list and the count say how each one ended (T-1069:11 A2).
      expect(list).toMatchObject({ running: 1, failed: 1, ended: 1, offline: 0 });
      expect(list?.byTask.get(task.ref)).toMatchObject({ shown: [{ name: "dev" }], more: 0 });
    }
    expect(boardBackground([failure, entry("new", { started_at: at(3) })], now, {})?.byTask.get(task.ref)?.shown.map((p) => p.name)).toEqual(["new"]);
  });

  it("counts a failure however the Task's later processes, under other names, went", () => {
    const tests = entry("pnpm-test", { end: end(5, 1) });
    for (const later of [entry("vite-dev", { started_at: at(6) }), entry("lint", { started_at: at(1), end: end(7, 0) })]) {
      expect(boardBackground([tests, later], now, {})).toMatchObject({ failed: 1 });
    }
  });
});
