import { describe, expect, it } from "vitest";

import type { ConversationBackgroundDto, QueuedWakeDto, RunDto, TaskDto, TaskReportDto, WakeDto } from "@pier/shared/protocol";

import { describeTaskActivity, doingNow } from "../runs/activity.ts";
import { ballOf } from "./ball.ts";
import { arrangeBoard, type TaskCard } from "./board.ts";
import { boardOverview } from "./boardOverview.ts";
import { arrangeDesk } from "./desk.ts";
import { shortLine, shortLines, type ShortLineOptions } from "./shortLine.ts";

const now = Date.parse("2026-12-01T10:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const task = (n: number, overrides: Partial<TaskDto> = {}): TaskDto => ({
  id: String(n), ref: `T-${n}`, title: `Task ${n}`, status: "in_progress", waiting_on: null, waiting_note: null,
  waiting_for: null, waiting_for_kind: null, waiting_event_id: null, waiting_since: null, decisions: [], assignee: "scout",
  created_by: "alice", home: null, workroom_conversation_id: `room-${n}`, origin_message_id: null, labels: {}, result: null,
  depends_on: [], blocked: false, workspaces: [], watched_prs: [], queued_wake: null, quiet_since: null,
  created_at: ago(180), updated_at: ago(5), ...overrides,
});
const room = (n: number) => ({ id: `room-${n}`, kind: "task", name: null, target: `T-${n}` }) as const;
const run = (n: number, agent = "scout", overrides: Partial<RunDto> = {}): RunDto => ({
  id: `run-${n}-${agent}`, agent_handle: agent, runner_id: "r", runner_name: "mini", runtime: "claude", for_task: true, status: "running",
  conversation: room(n), started_at: ago(120), side_question: { available: true }, activity: "Running command", last_activity_at: ago(0), ...overrides,
});
const wake = (n: number, dueMinutes: number, reason: string, every: string | null = null): WakeDto => ({
  number: 1, agent_handle: "scout", conversation: room(n), due_at: ago(-dueMinutes), reason, created_at: ago(10), every,
});
const queued = (n: number, reason: QueuedWakeDto["reason"], held_by: string[] = []): QueuedWakeDto => ({
  agent_handle: "scout", runner_id: "r", runner_name: "mini", runtime: "claude", for_task: true, conversation: room(n), reason, since: ago(4), until: null, held_by,
});
const command = (n: number, name = "check"): ConversationBackgroundDto => ({
  id: `${name}.${n}`, name, agent_handle: "scout", runner_name: "mini", conversation_id: `room-${n}`, started_at: ago(45), end: null, online: true, awaited: true,
});
const seen = (overrides: Partial<ShortLineOptions> = {}): ShortLineOptions => ({
  me: "alice", viewerKind: "human", agents: new Set(["scout", "linus"]), runs: [], queued: [], wakes: [], background: [], tasksFresh: true, now, zone: "UTC", ...overrides,
});
const asks = (whom: string, kind: "human" | "agent", overrides: Partial<TaskDto> = {}): Partial<TaskDto> => ({
  status: "waiting", waiting_on: "answer", waiting_note: "Which release?\nMore detail.", waiting_for: whom, waiting_for_kind: kind, waiting_by: "scout", waiting_since: ago(12), ...overrides,
});
/** What a person reads along the line. */
const read = (value: TaskDto, sources = seen()) => {
  const { who, text, since } = shortLine(value, sources);
  return [who, text, since].filter(Boolean).join(" | ");
};
const said = (minutes: number, text: string) => ({ text, at: ago(minutes) });
const codex = { runtime: "codex", name: "codex-gpt-6.3-astra-xhigh", effort: "xhigh" };
const opus = { runtime: "claude", name: "claude-opus-5.6", effort: null };

describe("a Task's line under the message it was made from", () => {
  it("has words for every state, and says since when", () => {
    const pr = { watched_prs: [{ pr: "example/repo#42", last_event_at: ago(8) }] };
    expect({
      working: read(task(1), seen({ runs: [run(1, "scout", { last_said: said(50, "The server part is done.") })] })),
      "at work, not a word yet": read(task(1), seen({ runs: [run(1)] })),
      "on you": read(task(1, asks("alice", "human"))),
      "on you to approve": read(task(1, asks("alice", "human", { waiting_on: "approval", waiting_note: "Merge PR #42?" }))),
      "on you, put off": read(task(1, asks("alice", "human", { waiting_later_until: ago(-45) }))),
      "on another person": read(task(1, asks("bob", "human"))),
      "on an agent": read(task(1, asks("linus", "agent"))),
      outside: read(task(1, { status: "waiting", waiting_on: "external", waiting_note: "The bank replies.", waiting_since: ago(60) })),
      "on a pull request": read(task(1, pr)),
      "on a pull request, with a return": read(task(1, pr), seen({ wakes: [wake(1, 90, "T-1: read the review")] })),
      "on another Task": read(task(1, { depends_on: [{ ref: "T-9", title: "First", status: "in_progress" }] as unknown as TaskDto["depends_on"], blocked: true })),
      return: read(task(1), seen({ wakes: [wake(1, 325, "Look at the numbers")] })),
      "on its own command": read(task(1, { quiet_since: ago(44) }), seen({ background: [command(1)] })),
      "on its own command, with a return": read(task(1), seen({ background: [command(1)], wakes: [wake(1, 90, "T-1: read the log")] })),
      "check-in": read(task(1, { quiet_since: ago(5) })),
      queued: read(task(1), seen({ runs: [run(7)], queued: [queued(1, "busy", ["run-7-scout"])] })),
      "queued behind work the reader cannot see": read(task(1), seen({ queued: [queued(1, "busy")] })),
      "computer offline": read(task(1), seen({ queued: [queued(1, "runner_offline")] })),
      nobody: read(task(1, { quiet_since: ago(200) })),
      "nobody, and not known since when": read(task(1)),
      "nobody has it": read(task(1, { assignee: null })),
      "no owner": read(task(1, { status: "todo", assignee: null })),
      "not started": read(task(1, { status: "todo" })),
      backlog: read(task(1, { status: "backlog" })),
      "a person's own": read(task(1, { assignee: "bob" })),
      done: read(task(1, { status: "done" })),
      canceled: read(task(1, { status: "canceled" })),
    }).toMatchInlineSnapshot(`
      {
        "a person's own": "bob | has it",
        "at work, not a word yet": "scout | working on it | 2h",
        "backlog": "Backlog",
        "canceled": "Canceled",
        "check-in": "scout | back 10:25 · Pier checks in if nothing comes first",
        "computer offline": "scout | computer offline | 4m",
        "done": "Done ✓",
        "no owner": "No owner yet | 3h",
        "nobody": "scout | stopped 3h ago · no return set",
        "nobody has it": "Nobody on it",
        "nobody, and not known since when": "scout | not at work · no return set",
        "not started": "scout | not started | 3h",
        "on a pull request": "scout | PR #42 · CI/review | 8m",
        "on a pull request, with a return": "scout | back 11:30 · PR #42 · CI/review · read the review",
        "on an agent": "linus | to answer: Which release? | 12m",
        "on another Task": "scout | needs T-9",
        "on another person": "bob | to answer: Which release? | 12m",
        "on its own command": "scout | waiting for command check | 45m",
        "on its own command, with a return": "scout | waiting for command check · Back 11:30 · read the log | 45m",
        "on you": "scout | asks you: Which release? | 12m",
        "on you to approve": "scout | asks for approval: Merge PR #42? | 12m",
        "on you, put off": "scout | asks you, back 10:45: Which release?",
        "outside": "scout | waiting outside Pier · The bank replies. | 1h",
        "queued": "scout | busy in T-7, then here | 4m",
        "queued behind work the reader cannot see": "scout | busy elsewhere, then here | 4m",
        "return": "scout | back 15:25 · Look at the numbers",
        "working": "scout | 50m ago “The server part is done.”",
      }
    `);
  });

  it("distinguishes a finished Task from a canceled one on a closed line", () => {
    for (const status of ["done", "canceled"] as const) {
      expect(shortLine(task(1, { status }), seen())).toMatchObject({ tone: "closed", mark: status });
    }
  });

  it("calls a done Task live only when the build says so", () => {
    const pr = { repo: "org/app", number: 1, merge_commit: "abcdef", url: "https://example.com/1" };
    expect(read(task(1, { status: "done", merged_prs: [{ ...pr, deployed: true }] }))).toBe("Done · Live");
  });

  // T-1493 on 2026-12-21: a review was sent back and its author was at it again, which the page told only in the Task.
  it("shows both that the agent is at work now and what it said 50 minutes ago", () => {
    const line = shortLine(task(1), seen({ runs: [run(1, "scout", { last_said: said(50, "TL;DR: Please review the server part.") })] }));
    expect(line).toMatchObject({ mark: "working", tone: "plain", who: "scout", text: "50m ago “Please review the server part.”", since: "" });
    // How long the Run has lasted is no part of the line, where it would be read as the quote's time.
    expect(line.title).toBe("T-1: Task 1\nscout: 50m ago “Please review the server part.” · Running command · At work for 2h");
  });

  it("warns of a Run gone quiet before it repeats what was said", () => {
    const line = shortLine(task(1), seen({ runs: [run(1, "scout", { last_activity_at: ago(9), last_said: said(50, "Nearly there.") })] }));
    expect(line).toMatchObject({ mark: "stuck", tone: "stuck", text: "no activity for 9 min", since: "" });
    expect(line.title).toContain("Nearly there.");
  });

  it("keeps the model of the current Run until its replacement starts, even when the Task already names the next one", () => {
    const current = run(1, "scout", { runtime: codex.runtime, model: codex });
    const replacement = run(1, "scout", { id: "new", status: "starting", model: opus });
    const changed = task(1, { model: opus });
    const line = (...runs: RunDto[]) => shortLine(changed, seen({ runs, branched: true }));
    expect(line(current)).toMatchObject({ mark: "working", who: "scout", model: codex });
    expect(line({ ...current, status: "idle" }, replacement)).toMatchObject({ mark: "working", who: "scout", model: opus });
    expect(line({ ...current, status: "idle" }).model).toBeUndefined();
    expect(line(run(1)).model).toBeUndefined();
    expect(line(run(1, "scout", { model: null })).model).toBeUndefined();
  });

  it("tells one Run of two: the agent asked, its words and its silence, never the asker's", () => {
    const asked = task(1, asks("linus", "agent"));
    const asker = run(1, "scout", { model: opus, last_said: said(2, "Asked linus."), last_activity_at: ago(30) });
    expect(read(asked, seen({ runs: [asker, run(1, "linus", { last_said: said(7, "Reading it.") })] }))).toBe("linus | answering scout · 7m ago “Reading it.”");
    expect(shortLine(asked, seen({ runs: [asker, run(1, "linus")] }))).toMatchObject({ who: "linus", text: "answering scout", since: "2h", mark: "working" });
    const answerer = run(1, "linus", { runtime: codex.runtime, model: codex, last_activity_at: ago(4) });
    expect(shortLine(asked, seen({ runs: [asker, answerer] }))).toMatchObject({ who: "linus", model: codex, text: "no activity for 4 min" });
    // The asker's own Run does not stand for an answer under way.
    expect(read(asked, seen({ runs: [asker] }))).toBe("linus | to answer: Which release? | 12m");
    expect(shortLine(asked, seen({ runs: [asker] })).model).toBeUndefined();
  });

  it("never says that nobody is on it while something is missing or failed to refresh", () => {
    const left = task(1, { quiet_since: ago(200) });
    expect(shortLine(left, seen())).toMatchObject({ mark: "nobody", tone: "stuck" });
    const missing: Partial<ShortLineOptions>[] = [{ runs: undefined, queued: undefined }, { wakes: undefined }, { agents: undefined }, { tasksFresh: false }];
    for (const part of missing) {
      expect(shortLine(left, seen(part))).toMatchObject({ text: "in progress", tone: "plain", who: "scout", since: "" });
    }
  });

  it("leaves out the question a report beside it gives, and only that one", () => {
    const report = { seq: 3, task_ref: "T-1", status: "waiting", waiting_on: "answer", text: "Which release? More detail." } as const;
    const beside = (overrides: Partial<TaskReportDto>, asked = asks("alice", "human")) => read(task(1, asked), seen({ reports: [{ ...report, ...overrides } as TaskReportDto] }));
    expect(beside({})).toBe("scout | asks you | 12m");
    expect(beside({}, asks("alice", "human", { waiting_later_until: ago(-45) }))).toBe("scout | asks you, back 10:45");
    expect(beside({ text: `${"Long ".repeat(24).trim()}…` }, asks("alice", "human", { waiting_note: `TL;DR: ${"Long ".repeat(60)}` }))).toBe("scout | asks you | 12m");
    expect(shortLine(task(1, asks("alice", "human")), seen({ reports: [report] })).title).toContain("asks you: Which release?");
    // Of another Task, of an earlier question, or of how the Task ended before it was reopened.
    for (const other of [{ task_ref: "T-18" }, { text: "Which colour?" }, { text: "Which" }, { status: "done" as const }]) expect(beside(other)).toBe("scout | asks you: Which release? | 12m");
  });

  it("puts what waits on the reader first, then what nobody is on, and closed Tasks last, each once", () => {
    const tasks = [task(5, { status: "done" }), task(10), task(9), task(8, { quiet_since: ago(200) }), task(12, asks("alice", "human")), task(9)];
    expect(shortLines(tasks, seen({ runs: [run(9), run(10)] })).map(({ ref }) => ref)).toEqual(["T-12", "T-8", "T-9", "T-10", "T-5"]);
  });

  it("says what the Board's overview says of the same Task", () => {
    const runs = [
      run(1, "scout", { model: opus, last_said: said(50, "The server part is done.") }),
      run(2, "scout", { runtime: codex.runtime, model: codex, last_activity_at: ago(9) }),
    ];
    const wakes = [wake(4, 90, "Look at the numbers")];
    const background = [command(6)];
    const open = [task(1), task(2), task(3, { watched_prs: [{ pr: "example/repo#42", last_event_at: ago(8) }] }), task(4), task(5, { status: "todo" }), task(6)];
    const columns = arrangeBoard({ open, now, closed: [], inbox: [], agents: new Set(["scout"]), viewerKind: "human", me: "alice", queued: [], runs, wakes, background });
    const runOf = (card: TaskCard) => describeTaskActivity(card.task, runs, now);
    const ball = (card: TaskCard) => { const at = runOf(card); return ballOf(card, { now, zone: "UTC", activity: at && doingNow(at, now) }); };
    const rows = boardOverview(arrangeDesk(columns, ball), columns.find(({ id }) => id === "todo")!.cards, undefined, ball, { now, zone: "UTC", runOf }).flatMap((group) => group.rows);
    expect(rows).toHaveLength(open.length);
    for (const { card, status, who, model } of rows) {
      const line = shortLine(card.task, seen({ runs, wakes, background }));
      expect([line.who, line.text.toLowerCase().startsWith(status.toLowerCase())]).toEqual([who, true]);
      expect(model).toEqual(runs.find((each) => each.conversation?.id === card.task.workroom_conversation_id)?.model);
      expect(line.model).toEqual(model);
    }
  });
});
