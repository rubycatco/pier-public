import { describe, expect, it } from "vitest";

import type { TaskDayEntryDto, TaskDayKind, TaskDto, TaskMergedPrDto, TaskStatus } from "@pier/shared/protocol";

import { daySpan, formatDateKeyDay, shiftDateKey, shortZoneLabel } from "../time.ts";
import { EMPTY_SUMMARY } from "../usage/workspaceUsage.ts";
import { agentRows, completionHours, reportWeek, usageFigures, waitText } from "./todayReport.ts";
import type { BoardColumn, TaskCard } from "./board.ts";
import { arrangeDay, dayProjects, needsAttention, STUCK_WAIT_MS, stuckLabel, uniquePrs } from "./today.ts";

const task = (number: number, status: TaskStatus, overrides: Partial<TaskDto> = {}): TaskDto => ({
  id: `task-${number}`,
  ref: `T-${number}`,
  title: `Task ${number}`,
  status,
  waiting_on: null,
  waiting_note: null,
  waiting_for: null,
  waiting_for_kind: null,
  waiting_event_id: null,
  waiting_since: null,
  decisions: [],
  assignee: "scout",
  created_by: "tao",
  home: null,
  workroom_conversation_id: `room-${number}`,
  origin_message_id: null,
  labels: {},
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  ...overrides,
});
const home = (name: string): TaskDto["home"] => ({ id: `home-${name}`, kind: "channel", name, target: `#${name}` });
const pr = (repo: string, number: number, deployed?: boolean): TaskMergedPrDto => ({
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  merge_commit: "a".repeat(40),
  ...(deployed === undefined ? {} : { deployed }),
});
const entry = (kind: TaskDayKind, number: number, at: string, overrides: Partial<TaskDto> = {}, prs: TaskMergedPrDto[] = []): TaskDayEntryDto => ({
  task: task(number, kind === "moving" ? "in_progress" : kind, overrides),
  kind,
  at,
  messages: 0,
  merged_prs: prs,
});

describe("arrangeDay", () => {
  const entries = [
    entry("done", 1, "2026-12-12T09:00:00Z", { home: home("pier") }, [pr("o/pier", 7, false)]),
    entry("done", 2, "2026-12-12T11:00:00Z", { home: home("pier") }, [pr("o/pier", 8, true), pr("O/Pier", 7, false)]),
    entry("done", 3, "2026-12-12T10:00:00Z", { home: home("money") }, [pr("o/voyager", 1)]),
    entry("done", 4, "2026-12-12T08:00:00Z"),
    entry("canceled", 5, "2026-12-12T07:00:00Z", { home: home("pier") }),
    entry("moving", 6, "2026-12-12T12:00:00Z", { home: home("money") }),
  ];

  it("groups what was done by project, the biggest first and each the latest first, and counts each pull request once", () => {
    const day = arrangeDay(entries, "all");
    expect(day.done.map((group) => [group.name, group.entries.map((each) => each.task.ref)])).toEqual([
      ["#pier", ["T-2", "T-1"]],
      ["#money", ["T-3"]],
      ["No Home", ["T-4"]],
    ]);
    expect(day.doneCount).toBe(4);
    expect(day.mergedPrs.map((each) => `${each.repo}#${each.number}`)).toEqual(["o/pier#7", "o/pier#8", "o/voyager#1"]);
    expect(day.notInBuild).toBe(1);
    // Canceled is listed apart and not counted as done.
    expect(day.canceled.map((each) => each.task.ref)).toEqual(["T-5"]);
    expect(day.moving.map((group) => group.name)).toEqual(["#money"]);
    expect(day.movingCount).toBe(1);
  });

  it("keeps only the project asked for, or the Tasks without a Home", () => {
    expect(arrangeDay(entries, "#money").done.map((group) => group.name)).toEqual(["#money"]);
    expect(arrangeDay(entries, "#money").mergedPrs).toHaveLength(1);
    expect(arrangeDay(entries, "none").done.map((group) => group.name)).toEqual(["No Home"]);
  });

  it("names the day's projects for the filter", () => {
    expect(dayProjects(entries)).toEqual([
      { value: "#money", label: "#money" },
      { value: "#pier", label: "#pier" },
      { value: "none", label: "No Home" },
    ]);
  });

  it("counts a pull request on two Tasks once", () => {
    expect(uniquePrs([entry("done", 1, "2026-12-12T09:00:00Z", {}, [pr("o/r", 1)]), entry("done", 2, "2026-12-12T09:00:00Z", {}, [pr("o/r", 1)])])).toHaveLength(1);
  });
});

const card = (t: TaskDto, waitsOnMe = false, ball: TaskCard["ball"] = { state: waitsOnMe ? "you" : "waiting", on: waitsOnMe ? "you" : "person" }): TaskCard => ({
  task: t,
  inbox: undefined,
  working: false,
  handedOffAtWork: false,
  activeRun: undefined,
  queued: undefined,
  scheduledWakes: [],
  ball,
  heldUpBy: [],
  waitsOnMe,
});

describe("needsAttention", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  const ago = (ms: number): string => new Date(now - ms).toISOString();
  const waiting = (number: number, on: "answer" | "external", whom: string | null, since: string, extra: Partial<TaskDto> = {}): TaskDto =>
    task(number, "waiting", { waiting_on: on, waiting_for: whom, waiting_for_kind: whom === null ? null : "agent", waiting_since: since, ...extra });
  const columns: BoardColumn[] = [
    { id: "requests", title: "Waiting on you", cards: [card(task(1, "waiting", { waiting_on: "approval", waiting_for: "tao" }), true)] },
    { id: "running", title: "Running", cards: [] },
    {
      id: "waiting",
      title: "Waiting",
      cards: [
        card(waiting(2, "answer", "tibo", ago(STUCK_WAIT_MS + 1))),
        card(waiting(3, "answer", "tibo", ago(STUCK_WAIT_MS - 60_000))),
        card(waiting(4, "external", null, ago(2 * STUCK_WAIT_MS), { home: home("money") })),
        // Waiting on a pull request or a return: not waiting on anyone.
        card(task(5, "in_progress", { watched_prs: [{ pr: "o/r#1", last_event_at: ago(3 * STUCK_WAIT_MS) }] })),
      ],
    },
    { id: "nobody", title: "Nobody on it", cards: [card(task(6, "in_progress"), false, { state: "nobody", on: "nobody" })] },
  ];

  it("lists what you put off apart, never as stuck, however long it has waited (T-687)", () => {
    const putOff = { ...card(task(7, "waiting", { waiting_on: "approval", waiting_for: "tao", waiting_since: ago(3 * STUCK_WAIT_MS) }), true), later: ago(-60_000) };
    const withLater = columns.map((column) => column.id === "requests" ? { ...column, later: [putOff] } : column);
    const attention = needsAttention(withLater, now, "all");
    expect([attention?.waitingOnYou.map((each) => each.task.ref), attention?.later.map((each) => each.task.ref)]).toEqual([["T-1"], ["T-7"]]);
    expect(attention?.stuck.map((each) => each.card.task.ref)).not.toContain("T-7");
  });

  it("lists what waits on you, and as stuck what nobody is on and what waited on another or outside Pier a day or more", () => {
    const attention = needsAttention(columns, now, "all");
    expect(attention?.waitingOnYou.map((each) => each.task.ref)).toEqual(["T-1"]);
    expect(attention?.stuck.map((each) => [each.card.task.ref, stuckLabel(each.reason)])).toEqual([
      ["T-6", "Nobody on it"],
      ["T-2", "Waiting on @tibo"],
      ["T-4", "Waiting outside Pier"],
    ]);
  });

  it("keeps to the project asked for, and waits for the board", () => {
    expect(needsAttention(columns, now, "#money")?.stuck.map((each) => each.card.task.ref)).toEqual(["T-4"]);
    expect(needsAttention(undefined, now, "all")).toBeUndefined();
  });
});

describe("days", () => {
  it("steps calendar days across months and years", () => {
    expect(shiftDateKey("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDateKey("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("spans a day from its midnight to the next, in the zone the page shows", () => {
    const span = daySpan("2026-12-12", "Asia/Shanghai");
    expect([span.since.toISOString(), span.until.toISOString()]).toEqual(["2026-12-11T16:00:00.000Z", "2026-12-12T16:00:00.000Z"]);
    const far = daySpan("2026-12-12", "Pacific/Kiritimati");
    expect([far.since.toISOString(), far.until.toISOString()]).toEqual(["2026-12-11T10:00:00.000Z", "2026-12-12T10:00:00.000Z"]);
    const west = daySpan("2026-12-12", "Etc/GMT+12");
    expect(west.since.toISOString()).toBe("2026-12-12T12:00:00.000Z");
  });

  it("is 25 hours on the day the clocks go back, and 23 on the day they go forward", () => {
    const back = daySpan("2026-11-01", "America/New_York");
    expect(back.until.getTime() - back.since.getTime()).toBe(25 * 60 * 60 * 1000);
    const forward = daySpan("2026-03-08", "America/New_York");
    expect(forward.until.getTime() - forward.since.getTime()).toBe(23 * 60 * 60 * 1000);
  });

  it("names a day by its weekday and date", () => {
    expect(formatDateKeyDay("2026-12-12")).toBe("Sat, Dec 12");
  });
});

describe("Today reports", () => {
  it("keeps both repeated hours and no invented hour in the spring", () => {
    const zone = "America/Los_Angeles";
    const hours = (date: string, rows: TaskDayEntryDto[]) => {
      const { since, until } = daySpan(date, zone);
      return completionHours(rows, { since: since.toISOString(), until: until.toISOString() }, zone);
    };
    const fall = hours("2026-11-01", [
      entry("done", 1, "2026-11-01T08:45:00Z"),
      entry("done", 2, "2026-11-01T09:15:00Z"),
      entry("moving", 3, "2026-11-01T09:15:00Z"),
      entry("done", 4, "2026-11-02T08:00:00Z"),
    ]);
    expect(fall).toHaveLength(25);
    expect(shortZoneLabel(fall[1]!.start, zone)).not.toBe(shortZoneLabel(fall[2]!.start, zone));
    expect(fall[2]?.label).toBe(fall[1]?.label + " (second)");
    expect(fall.filter((hour) => hour.entries.length).map((h) => h.entries.map((e) => e.task.ref))).toEqual([["T-1"], ["T-2"]]);
    expect(hours("2026-03-08", [])).toHaveLength(23);
  });

  const summary = {
    runs: 2,
    tokens: {
      ...EMPTY_SUMMARY.tokens,
      input: { value: 100, status: "complete" },
      cache_read: { value: 80, status: "complete" },
      output: { value: 5, status: "partial" },
    },
    cost: { usd: 2, status: "partial" },
  } as const;
  const date = "2026-12-01";
  const daily = {
    date, total: summary, by_computer: [], by_model: [], by_runtime: [],
    by_agent: [{ key: "agent:keel", summary, elapsed_ms: 2500 }],
  };
  const trends = {
    days: [{ date, done: 1, merged: 0, asks: 3, waited_ms: 9000, truncated: false }],
    by_agent: [{ handle: "scout", asks: 3, waited_ms: 9000 }],
  };
  const view = arrangeDay([
    entry("done", 1, date, {}, [pr("a/b", 4)]),
    entry("done", 2, date, {}, [pr("A/B", 4)]),
  ], "all");

  it("uses the visible list for the selected day and keeps unknown values distinct from zero", () => {
    const week = reportWeek(date, view, true, trends);
    expect(week).toHaveLength(7);
    expect(week[0]).toMatchObject({ date: "2026-11-25", done: null, asks: null, wait: null });
    expect(week[6]).toMatchObject({ done: 2, merged: 1, asks: 3, wait: 3000, truncated: true });
    expect(waitText(week[6]!.wait)).toBe("3s");
    expect(waitText(reportWeek(date, undefined, false)[6]!.wait)).toBe("—");
    expect(usageFigures(undefined)).toMatchObject({ usd: null, tokens: null });
    expect(usageFigures(summary)).toMatchObject({ tokens: 105, tokenText: "105+", usd: 2, partial: true });
  });

  it("includes agents with no starts and agents with no completions and leaves missing reads blank", () => {
    const actors = new Set(["scout", "keel"]);
    const rows = agentRows(view, actors, daily, trends);
    expect(rows).toMatchObject([
      { handle: "keel", done: 0, merged: 0, requests: 0, elapsed: 2500 },
      { handle: "scout", done: 2, merged: 1, requests: 3, elapsed: 0, usage: EMPTY_SUMMARY },
    ]);
    expect(agentRows(undefined, undefined, daily)[0]).toMatchObject({ done: null, requests: null, usage: summary });
    expect(agentRows(view, actors)[0]).toMatchObject({ usage: undefined, elapsed: undefined });
  });
});
