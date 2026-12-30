import { describe, expect, it } from "vitest";

import { ballPlace, type BallPlace, type ConversationBackgroundDto, type InboxRequest, type MessageDto, type TaskDto, type TaskStatus, type WakeDto } from "@pier/shared/protocol";

import { BALL_ORDER, ballOf, plainHeadline } from "./ball.ts";
import type { TaskCard } from "./board.ts";
import { arrangeDesk, deskOrder, emptyRequestNote, groupByWork, phoneStep, waitingOnYou } from "./desk.ts";
import { allCards, byWork } from "./byWork.ts";
import { arrangeBoard } from "./board.ts";
import { doingNow, type ShownTaskQueuedWake } from "../runs/activity.ts";
import { taskLine } from "./taskLine.ts";

const NOW = Date.parse("2026-12-17T08:00:00.000Z");
const agents = new Set(["ada", "bob"]);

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
  assignee: "ada",
  created_by: "alice",
  home: null,
  workroom_conversation_id: `room-${number}`,
  origin_message_id: null,
  labels: {},
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  watched_prs: [],
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  ...overrides,
});

/** A card as `cardFor` makes it, its ball read from its fields as a person with everything loaded reads it. */
const card = (t: TaskDto, overrides: Partial<Omit<TaskCard, "ball">> = {}, seen: Partial<{ seesAll: boolean; agents: boolean }> = {}): TaskCard => {
  const made = { task: t, inbox: undefined, working: false, handedOffAtWork: false, activeRun: undefined, queued: undefined, scheduledWakes: [], awaitedCommands: [], heldUpBy: [], waitsOnMe: false, asksMe: [], ...overrides };
  const place: BallPlace = ballPlace({
    status: t.status,
    waiting_on: t.waiting_on,
    waiting_for_kind: t.waiting_for_kind,
    assignee: t.assignee,
    assigneeIsAgent: t.assignee === null || seen.agents === false ? undefined : agents.has(t.assignee),
    waitsOnReader: made.waitsOnMe,
    handedOffAtWork: made.handedOffAtWork,
    working: made.working,
    queued: made.queued !== undefined,
    openPrs: t.watched_prs?.length ?? 0,
    heldUp: made.heldUpBy.length,
    awaitedCommands: made.awaitedCommands.length,
    wakes: made.scheduledWakes.length,
    quietSince: t.quiet_since,
    seesAll: seen.seesAll ?? true,
    now: NOW,
  });
  return { ...made, ball: place };
};

describe("a Task whose agent waits for its Claude account", () => {
  it("has a cross for an account to be set right, and none while its usage is still to be read (T-2377)", () => {
    const line = (more: Partial<ShownTaskQueuedWake>) => {
      const queued: ShownTaskQueuedWake = { agent_handle: "ada", reason: "account_unavailable", since: new Date(NOW - 20_000).toISOString(), until: null, account: "team", runner_name: "mini", heldBy: [], busyTarget: null, ...more };
      const waiting = card(task(1, "in_progress"), { queued });
      const { status, tone } = taskLine(waiting, ballOf(waiting, { now: NOW, zone: "UTC" }), { now: NOW, zone: "UTC" });
      return [status, tone];
    };
    expect(line({ account_obstacle: "usage_unread" })).toEqual(["Usage check pending", "plain"]);
    expect(line({ account_obstacle: "usage_unread", until: new Date(NOW + 900_000).toISOString() })).toEqual(["Account unavailable", "quiet"]);
    expect(line({ account_obstacle: "signed_out" })).toEqual(["Account unavailable", "failed"]);
    expect(line({ reason: "usage_limit", until: new Date(NOW + 900_000).toISOString() })).toEqual(["Usage limit", "quiet"]);
  });
});

const wake = (dueMs: number, reason: string, every: string | null = null): WakeDto => ({
  number: 1,
  agent_handle: "ada",
  conversation: { id: "room-1", kind: "task", name: null, target: "T-1" },
  due_at: new Date(NOW + dueMs).toISOString(),
  reason,
  created_at: new Date(NOW - 60_000).toISOString(),
  every,
});

const command = (name: string, minutes: number): ConversationBackgroundDto => ({
  id: `${name}.1`, name, agent_handle: "ada", runner_name: "mini", conversation_id: "room-1",
  started_at: new Date(NOW - minutes * 60_000).toISOString(), end: null, online: true, awaited: true,
});

const ball = (c: TaskCard, activity?: string) => ballOf(c, { now: NOW, activity, zone: "UTC" });

describe("ballOf: next step, who, and what it waits on", () => {
  it("puts what waits on the viewer on the viewer, with its question as the next step", () => {
    const asked = task(1, "waiting", {
      waiting_on: "approval",
      waiting_for: "alice",
      waiting_for_kind: "human",
      waiting_note: "Merge **PR #531**?\n\nBackground in T-1012.",
      waiting_since: new Date(NOW - 3 * 3_600_000).toISOString(),
    });
    expect(ball(card(asked, { waitsOnMe: true }))).toEqual({ state: "you", kind: "you", next: "Merge PR #531?", who: "you", waitingOn: "you", age: "3h" });
  });

  it("names whom a question to someone else waits on, and an agent at work on its question as working", () => {
    const toPerson = task(2, "waiting", { waiting_on: "answer", waiting_for: "bob", waiting_for_kind: "human", waiting_note: "Which port?" });
    expect(ball(card(toPerson))).toMatchObject({ kind: "person", next: "Which port?", who: "bob", waitingOn: "@bob" });
    const toAgent = task(3, "waiting", { waiting_on: "answer", waiting_for: "bob", waiting_for_kind: "agent", waiting_note: "Review it" });
    expect(ball(card(toAgent))).toMatchObject({ kind: "agent", who: "bob", waitingOn: "@bob" });
    expect(ball(card(toAgent, { handedOffAtWork: true }), "Reading")).toMatchObject({ kind: "working", next: "Reading", who: "bob", waitingOn: "at work" });
  });

  it("says what an outside wait waits for, from its note", () => {
    const outside = task(4, "waiting", { waiting_on: "external", waiting_note: "Waiting for Fly to add the role." });
    expect(ball(card(outside))).toMatchObject({ kind: "outside", next: "Waiting for Fly to add the role.", who: "ada", waitingOn: "outside Pier" });
  });

  it("says what the agent at work is doing", () => {
    expect(ball(card(task(5, "in_progress"), { working: true }), "Running tests")).toMatchObject({ kind: "working", next: "Running tests", who: "ada" });
  });

  it("names the pull request, the Tasks first, or the return it waits for, in that order", () => {
    const pr = task(6, "in_progress", { watched_prs: [{ pr: "rubycatco/pier#531", last_event_at: new Date(NOW).toISOString() }] as TaskDto["watched_prs"] });
    expect(ball(card(pr, { heldUpBy: ["T-2"], scheduledWakes: [wake(3_600_000, "Check CI")] }))).toMatchObject({ kind: "pr", waitingOn: "PR #531 · CI/review", age: "<1m" });
    expect(ball(card(task(7, "in_progress"), { heldUpBy: ["T-2", "T-3"] }))).toMatchObject({ kind: "task", waitingOn: "T-2, T-3" });
    expect(ball(card(task(8, "in_progress"), { scheduledWakes: [wake(2 * 3_600_000, "  Check   CI ")] }))).toEqual({
      state: "waiting",
      kind: "time",
      next: "Check CI",
      who: "ada",
      waitingOn: "Back 10:00",
    });
  });

  it("names the command whose end brings its agent back, before a return set beside it, and for how long it runs (T-1719)", () => {
    const running = [command("check", 45), command("docs", 3)];
    expect(ball(card(task(8, "in_progress"), { awaitedCommands: running.slice(0, 1) }))).toEqual({
      state: "waiting", kind: "command", next: "Carry on when it ends", who: "ada", waitingOn: "command check", age: "45m",
    });
    expect(ball(card(task(8, "in_progress"), { awaitedCommands: running, scheduledWakes: [wake(2 * 3_600_000, "Check CI")] }))).toMatchObject({ kind: "command", waitingOn: "command check +1" });
    expect(ball(card(task(8, "in_progress"), { awaitedCommands: running, heldUpBy: ["T-2"] }))).toMatchObject({ kind: "task" });
  });

  it("calls a Task in progress that nothing brings anyone back to, or that nobody has, nobody's; an unclaimed To do waits for an owner", () => {
    expect(ball(card(task(9, "in_progress")))).toMatchObject({ state: "nobody", kind: "nobody", who: "ada", waitingOn: "nobody" });
    expect(ball(card(task(10, "in_progress", { assignee: null })))).toMatchObject({ state: "nobody", kind: "owner", who: null, waitingOn: "an owner" });
    expect(ball(card(task(11, "todo", { assignee: null })))).toMatchObject({ state: "waiting", kind: "owner", next: "Start", waitingOn: "an owner" });
  });

  it("leaves a person's own Task to them, and does not call an agent's stuck, nor say it owes anything, without proof", () => {
    expect(ball(card(task(12, "in_progress", { assignee: "alice" })))).toMatchObject({ state: "waiting", kind: "person", next: "Up to @alice", waitingOn: "@alice" });
    expect(ball(card(task(13, "in_progress"), {}, { seesAll: false }))).toMatchObject({ state: "waiting", kind: "unseen", who: "ada", waitingOn: "@ada" });
    expect(ball(card(task(13, "in_progress"), {}, { agents: false }))).toMatchObject({ state: "waiting", kind: "unseen", who: "ada" });
    expect(ball(card(task(14, "todo")))).toMatchObject({ state: "waiting", kind: "start", next: "Start", waitingOn: "@ada to start" });
  });

  it("reads a note's first line as plain text", () => {
    expect(plainHeadline("See [the PR](https://example.com/pr/1) and `pier task answer`\nmore")).toBe("See the PR and pier task answer");
    expect(plainHeadline("   ")).toBeNull();
  });
});

const of = (doc: string) => ({ labels: { outcome: doc } });

const deskOf = (open: TaskDto[], messages: InboxRequest[]) =>
  arrangeDesk(arrangeBoard({ open, closed: [], inbox: [], runs: [], queued: [], wakes: [], agents, viewerKind: "human", me: "alice", now: NOW }), (c) => ball(c), messages);

/** The desk as the owner sees it at `now`, with nothing else in sight for the Task. */
const deskAt = (now: number, open: TaskDto) => {
  const columns = arrangeBoard({ open: [open], closed: [], inbox: [], runs: [], queued: [], wakes: [], agents, viewerKind: "human", me: "alice", now });
  return arrangeDesk(columns, (c) => ballOf(c, { now, zone: "UTC" }));
};

describe("arrangeDesk", () => {
  it("puts what waits on the viewer first, then what nobody holds, then the rest whose move first", () => {
    const columns = arrangeBoard({
      open: [
        task(1, "in_progress"),
        task(2, "waiting", { waiting_on: "external", waiting_note: "Fly" }),
        task(3, "waiting", { waiting_on: "answer", waiting_for: "alice", waiting_for_kind: "human" }),
        task(4, "waiting", { waiting_on: "answer", waiting_for: "bob", waiting_for_kind: "human" }),
        task(5, "todo"),
        task(6, "backlog"),
      ],
      closed: [],
      inbox: [],
      runs: [],
      queued: [],
      wakes: [],
      agents,
      viewerKind: "human",
      me: "alice",
      now: NOW,
    });
    const desk = arrangeDesk(columns, (c) => ball(c));
    expect(desk.requests.map(({ task: t }) => t.ref)).toEqual(["T-3"]);
    expect(desk.nobody.map(({ card: c }) => c.task.ref)).toEqual(["T-1"]);
    // Waiting on a person before something outside Pier; To do and Backlog stay folded.
    expect(desk.work.map(({ card: c }) => c.task.ref)).toEqual(["T-4", "T-2"]);
    expect(deskOrder(desk, columns.filter(({ id }) => id === "todo")).map(({ task: t }) => t.ref)).toEqual(["T-3", "T-1", "T-4", "T-2", "T-5"]);
  });

  // T-1021: an agent ends its turn on a pull request it just opened; the first reading of it comes up to 2 minutes later.
  it("keeps a Task whose agent just went quiet out of Nobody on it until Pier's check-in was due", () => {
    const turnEnded = NOW - 30_000;
    const quiet = task(1, "in_progress", { quiet_since: new Date(turnEnded).toISOString() });

    // 09:00:30 the turn ends; 09:01:09 the first reading: never under Nobody on it in between.
    for (const now of [turnEnded, turnEnded + 39_000]) {
      const desk = deskAt(now, quiet);
      expect(desk.nobody).toEqual([]);
      expect(desk.work.map(({ ball: b }) => b)).toEqual([
        { state: "waiting", kind: "check_in", next: "Pier checks in if nothing comes first", who: "ada", waitingOn: "Back 08:29" },
      ]);
    }
    const read = { ...quiet, watched_prs: [{ pr: "example/app#4665", last_event_at: new Date(turnEnded + 39_000).toISOString() }] };
    expect(deskAt(turnEnded + 40_000, read).work.map(({ ball: b }) => b.kind)).toEqual(["pr"]);

    // Nothing came: once the check-in was due and the server's pass after it is over, nobody is on it.
    expect(deskAt(turnEnded + 31 * 60_000 - 1, quiet).nobody).toEqual([]);
    expect(deskAt(turnEnded + 31 * 60_000, quiet).nobody.map(({ card: c }) => c.task.ref)).toEqual(["T-1"]);
    // No check-in comes for an agent that never worked on it or was stopped in a turn; an older server does not say.
    expect(deskAt(turnEnded, { ...quiet, quiet_since: null }).nobody.map(({ card: c }) => c.task.ref)).toEqual(["T-1"]);
    const { quiet_since: _, ...older } = quiet;
    expect(deskAt(turnEnded, older).nobody.map(({ card: c }) => c.task.ref)).toEqual(["T-1"]);
  });

  it("groups the desk's lines By work, keeping what waits on the viewer above as cards (T-1028)", () => {
    const columns = arrangeBoard({
      open: [
        task(1, "waiting", { ...of("D-1"), waiting_on: "approval", waiting_for: "alice", waiting_for_kind: "human" }),
        task(2, "in_progress", of("D-1")),
        task(3, "todo", of("D-1")),
        task(4, "waiting", { ...of("D-2"), waiting_on: "external", waiting_note: "Fly" }),
        task(5, "in_progress"),
        task(6, "todo"),
      ],
      closed: [],
      inbox: [],
      runs: [],
      queued: [],
      wakes: [],
      agents,
      viewerKind: "human",
      me: "alice",
      now: NOW,
    });
    const ballFor = (c: TaskCard) => ballOf(c, { now: NOW, zone: "UTC" });
    const desk = arrangeDesk(columns, ballFor);
    const groups = groupByWork(desk, columns, byWork(allCards(columns), { now: NOW }).rows, ballFor);
    expect(desk.requests.map(({ task: t }) => t.ref)).toEqual(["T-1"]);
    // Nobody is on D-1's T-2, so D-1 comes first; its To do is a line of it; what is of no work comes last, its To do folded.
    expect(groups.map(({ row, lines }) => [row?.doc ?? null, lines.map(({ card: c }) => c.task.ref)])).toEqual([
      ["D-1", ["T-2", "T-3"]],
      ["D-2", ["T-4"]],
      [null, ["T-5"]],
    ]);
  });

  // T-1027 asks the owner in a message, with no Task: it waits on them in the same place as a Task's question.
  it("puts what is asked in a message and what a Task asks together under Decisions, never All clear while either waits", () => {
    const asked = task(1, "waiting", { waiting_on: "approval", waiting_for: "alice", waiting_for_kind: "human" });
    const inMessage = { message: { id: "message-1" } as MessageDto, target: "#general:12" } satisfies InboxRequest;
    const both = deskOf([asked], [inMessage]);
    expect([both.requests.map(({ task: t }) => t.ref), both.messages.map(({ target }) => target), waitingOnYou(both)]).toEqual([["T-1"], ["#general:12"], 2]);
    expect(waitingOnYou(deskOf([], [inMessage]))).toBe(1);
    expect(waitingOnYou(deskOf([task(2, "in_progress")], []))).toBe(0);
  });

  it("ranks every kind of move", () => {
    expect(new Set(BALL_ORDER).size).toBe(17);
  });
});

const step = (value: TaskCard) => phoneStep({ card: value, ball: ball(value) });

describe("the phone Board", () => {
  it("only gives the all-clear when all sources have loaded and the entire view is empty of requests", () => {
    const ready = { scoped: false, loading: false, incomplete: false, waitingCount: 0 };
    expect(emptyRequestNote(ready)).toBeUndefined();
    expect(emptyRequestNote({ ...ready, loading: true })).toBe("Checking requests…");
    expect(emptyRequestNote({ ...ready, loading: true, incomplete: true })).toBe("Some requests may be missing.");
    expect(emptyRequestNote({ ...ready, waitingCount: 1 })).toBe("Some requests may be missing.");
    expect(emptyRequestNote({ ...ready, scoped: true, waitingCount: 2 })).toBe("No requests in this view.");
    expect(emptyRequestNote({ ...ready, scoped: true })).toBe("No requests in this view.");
  });

  it("only replaces generic Run activity with working dots", () => {
    const running = card(task(1, "in_progress"), { working: true });
    const summary = (activity?: string) => phoneStep({ card: running, ball: ball(running, activity) });
    expect(summary(doingNow({ said: null, summary: "Running command" }, NOW) ?? undefined)).toEqual({ workingDots: true });
    expect(summary()).toEqual({ workingDots: true });
    expect(summary("Running pnpm test")).toEqual({ caption: "Running pnpm test" });
    const outside = card(task(2, "waiting", { waiting_on: "external", waiting_note: "Running command" }));
    expect(phoneStep({ card: outside, ball: ball(outside) })).toEqual({ showNext: true, caption: "Waiting outside Pier" });
  });

  it("preserves questions, dependencies, planned returns and work that nobody is on", () => {
    expect(step(card(task(1, "waiting", { waiting_on: "answer", waiting_for_kind: "agent", waiting_for: "bob" })))).toEqual({ showNext: true, waitingForReply: true });
    expect(step(card(task(2, "in_progress"), { heldUpBy: ["T-1", "T-3"] }))).toEqual({ caption: "Needs T-1, T-3" });
    expect(step(card(task(3, "in_progress"), { scheduledWakes: [wake(3_600_000, "Check PR")] }))).toEqual({ showNext: true, caption: "Back 09:00" });
    expect(step(card(task(5, "in_progress"), { awaitedCommands: [command("check", 45)] }))).toEqual({ showNext: true, caption: "command check" });
    expect(step(card(task(4, "in_progress")))).toEqual({ caption: "Nothing set to bring it back" });
  });
});
