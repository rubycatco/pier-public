import { describe, expect, it } from "vitest";

import type { MessageDto, TaskDto, TaskMergedPrDto } from "@pier/shared/protocol";

import { boardStageStep, describeStage, prEventsOf, taskStage, type TimedPrEvent } from "./stage.ts";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

const task = (values: Partial<TaskDto> = {}): TaskDto => ({
  id: "00000000-0000-4000-8000-000000000918",
  ref: "T-918",
  title: "Stage line",
  status: "in_progress",
  waiting_on: null,
  waiting_note: null,
  waiting_for: null,
  waiting_for_kind: null,
  waiting_event_id: null,
  waiting_since: null,
  decisions: [],
  assignee: "ruby",
  created_by: "alice",
  home: null,
  workroom_conversation_id: "10000000-0000-4000-8000-000000000918",
  origin_message_id: null,
  labels: {},
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  merged_prs: [],
  watched_prs: [],
  created_at: ago(600),
  updated_at: ago(1),
  ...values,
});

const merged = (number: number, values: Partial<TaskMergedPrDto> = {}): TaskMergedPrDto => ({
  repo: "rubycatco/pier",
  number,
  url: `https://github.com/rubycatco/pier/pull/${number}`,
  merge_commit: "c".repeat(40),
  ...values,
});

const workspace = { repo_path: "/repo", path: "/worktrees/T-918/pier", branch: "pier/T-918" };

const event = (content: string, minutes: number): MessageDto =>
  ({ kind: "event", by_server: true, content, created_at: ago(minutes) }) as unknown as MessageDto;

const asking = (values: Partial<TaskDto>) => taskStage(task({ status: "waiting", waiting_since: ago(20), ...values }), { now: NOW, me: "alice" }).at?.label;
const board = (value: TaskDto) => boardStageStep(taskStage(value, { now: NOW, me: "alice" }), value.status);
const line = (value: TaskDto, events?: readonly TimedPrEvent[]): string => describeStage(taskStage(value, { now: NOW, me: "alice", events }));

describe("taskStage", () => {
  it("says a Task in Backlog or to do is not claimed, and why", () => {
    expect(line(task({ status: "backlog", assignee: null }))).toBe("Not claimed (now): in Backlog → Done");
    expect(line(task({ status: "todo", assignee: null }))).toBe("Not claimed (now): nobody has it → Done");
    expect(line(task({ status: "todo" }))).toBe("Not claimed (now): @ruby hasn't started → Done");
    expect(line(task({ status: "todo", depends_on: [{ ref: "T-910", title: "Release", status: "in_progress" }] }))).toBe(
      "Not claimed (now): needs T-910 first → Done",
    );
  });

  it("says a Task at work without a pull request is working, even with a worktree", () => {
    expect(line(task({ workspaces: [workspace] }))).toBe("Claimed ✓ → Working (now) → Done");
  });

  it("puts an open pull request at CI/review with its last event's age, and the checks the workroom said of its latest head", () => {
    const open = task({ workspaces: [workspace], watched_prs: [{ pr: "rubycatco/pier#512", last_event_at: ago(12) }] });
    expect(line(open)).toBe("Claimed ✓ → PR #512 · CI/review (now): last event 12m ago → Done");
    const events = prEventsOf([
      event("watches rubycatco/pier#512 for checks and reviews.", 30),
      event("rubycatco/pier#512: checks pass at 1b9af0f7aaaa (4/4).", 20),
      event("rubycatco/pier#512: checks fail at 2c8bf1e7bbbb. Failed: Rails tests.", 12),
    ]);
    const stage = taskStage(open, { now: NOW, me: "alice", events });
    expect(stage.at).toMatchObject({ label: "PR #512 · CI/review", detail: "@2c8bf1e · checks failed: Rails tests", tone: "bad" });
    expect(stage.at?.links).toEqual([{ name: "#512", url: "https://github.com/rubycatco/pier/pull/512" }]);
  });

  it("never says a pull request is ready or waits on a merge: a question while checks and reviews passed is just the question", () => {
    // T-855:52: everything on the latest head is through, and alice is asked to pick a time.
    const asked = task({
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "alice",
      waiting_for_kind: "human",
      waiting_since: ago(120),
      waiting_note: "Which time should the release go out?",
      watched_prs: [{ pr: "rubycatco/pier#4582", last_event_at: ago(130) }],
    });
    const events = prEventsOf([
      event("rubycatco/pier#4582: checks pass at 1b9af0f7aaaa (4/4).", 140),
      event("rubycatco/pier#4582: Codex code review at 1b9af0f7aaaa found nothing.", 135),
      event("rubycatco/pier#4582: Codex security review at 1b9af0f7aaaa is done.", 130),
    ]);
    expect(line(asked, events)).toBe(
      "Claimed ✓ → PR #4582 · CI/review: @1b9af0f · checks 4/4 ✓ · Codex ✓, last event 2h ago → Waiting for your answer (now): 2h → Done",
    );
  });

  it("keeps a merged pull request merged, without a release step it cannot judge, while the Task waits outside Pier", () => {
    // T-909:33: both merged while it was open; the server says `deployed` of those only once true.
    const waiting = task({
      status: "waiting",
      waiting_on: "external",
      waiting_since: ago(180),
      waiting_note: "等待 T-910 发布，再确认头像上线。",
      workspaces: [workspace],
      merged_prs: [merged(502, { while_open: true }), merged(505, { while_open: true })],
      depends_on: [{ ref: "T-910", title: "Release", status: "in_progress" }],
    });
    // A waiting Task is on its wait, not held up by what it needs first (T-1150); the note itself names T-910.
    expect(line(waiting)).toBe("Claimed ✓ → Merged #502 #505 ✓ → Waiting outside Pier (now): 等待 T-910 发布，再确认头像上线。, 3h → Done");
    // Back at work with T-910 still not done, T-910 holds it up again.
    expect(line({ ...waiting, status: "in_progress", waiting_on: null, waiting_note: null, waiting_since: null })).toBe(
      "Claimed ✓ → Merged #502 #505 ✓ → Working (now): needs T-910 first → Done",
    );
    // T-909:34: the Task it needed is done, so that goes; it still waits until the agent says otherwise.
    expect(line({ ...waiting, depends_on: [{ ref: "T-910", title: "Release", status: "done" }] })).toBe(
      "Claimed ✓ → Merged #502 #505 ✓ → Waiting outside Pier (now): 等待 T-910 发布，再确认头像上线。, 3h → Done",
    );
    // Listed in this build: live, while still not done.
    expect(line({ ...waiting, status: "in_progress", waiting_on: null, depends_on: [], merged_prs: [merged(502, { while_open: true, deployed: true })] })).toBe(
      "Claimed ✓ → Merged #502 ✓ → Live ✓ → Working (now) → Done",
    );
  });

  it("says Done only once done, with the release as the server's build judges it", () => {
    expect(line(task({ status: "done", merged_prs: [merged(502, { deployed: true })] }))).toBe("Claimed ✓ → Merged #502 ✓ → Live ✓ → Done ✓");
    expect(line(task({ status: "done", merged_prs: [merged(502, { deployed: false })] }))).toBe("Claimed ✓ → Merged #502 ✓ → Not listed in this build → Done ✓");
    expect(line(task({ status: "done", merged_prs: [merged(502, { deployed: false }), merged(505, { deployed: true })] }))).toBe(
      "Claimed ✓ → Merged #502 #505 ✓ → #502 not listed in this build → Done ✓",
    );
    // Another repository: nothing is known of its release, so nothing is said.
    expect(line(task({ status: "done", merged_prs: [merged(12, { repo: "farainc/money" })] }))).toBe("Claimed ✓ → Merged #12 ✓ → Done ✓");
    expect(line(task({ status: "done" }))).toBe("Done ✓");
    expect(line(task({ status: "canceled" }))).toBe("Canceled");
    expect(line(task({ status: "canceled", workspaces: [workspace] }))).toBe("Claimed ✓ → Canceled");
  });

  it("keeps a reopened Task's earlier merges and puts it at its new pull request", () => {
    const reopened = task({ merged_prs: [merged(502)], watched_prs: [{ pr: "rubycatco/pier#520", last_event_at: ago(3) }] });
    expect(line(reopened)).toBe("Claimed ✓ → Merged #502 ✓ → PR #520 · CI/review (now): last event 3m ago → Done");
    expect(line(task({ merged_prs: [merged(502)] }))).toBe("Claimed ✓ → Merged #502 ✓ → Working (now) → Done");
    // Reopening moves it back to To do: its merges and any pull request still open stay on the line.
    expect(line(task({ status: "todo", merged_prs: [merged(502)] }))).toBe("Merged #502 ✓ → Not claimed (now): @ruby hasn't started → Done");
    expect(line({ ...reopened, status: "todo" })).toBe("Merged #502 ✓ → PR #520 · CI/review: last event 3m ago → Not claimed (now): @ruby hasn't started → Done");
    expect(board({ ...reopened, status: "todo" })?.label).toBe("PR #520 · CI/review");
  });

  it("names the repository when the pull requests are in more than one", () => {
    const both = task({ merged_prs: [merged(7, { repo: "botiverse/oar" })], watched_prs: [{ pr: "rubycatco/pier#512", last_event_at: ago(1) }] });
    expect(line(both)).toBe("Claimed ✓ → Merged botiverse/oar#7 ✓ → PR rubycatco/pier#512 · CI/review (now): last event 1m ago → Done");
  });

  it("says whose answer or approval it waits for from the reader's side", () => {
    expect(asking({ waiting_on: "answer", waiting_for: "tibo" })).toBe("Waiting for @tibo's answer");
    expect(asking({ waiting_on: "approval", waiting_for: "alice" })).toBe("Waiting for your approval");
    expect(asking({ waiting_on: "answer", waiting_for: null })).toBe("Waiting for a person's answer");
  });
});

describe("boardStageStep", () => {
  it("adds the pull requests of an open Task, and nothing a card says already", () => {
    expect(board(task())).toBeUndefined();
    expect(board(task({ status: "waiting", waiting_on: "answer", waiting_for: "alice" }))).toBeUndefined();
    expect(board(task({ watched_prs: [{ pr: "rubycatco/pier#512", last_event_at: ago(12) }] }))).toMatchObject({ label: "PR #512 · CI/review", age: "last event 12m ago" });
    expect(
      board(task({ watched_prs: [{ pr: "rubycatco/pier#512", last_event_at: ago(12) }, { pr: "rubycatco/pier#513", last_event_at: ago(2) }] }))?.label,
    ).toBe("PR #512 · CI/review +1");
    expect(board(task({ status: "waiting", waiting_on: "external", merged_prs: [merged(502, { while_open: true })] }))?.label).toBe("Merged #502");
    expect(board(task({ status: "done", merged_prs: [merged(502)] }))).toBeUndefined();
  });
});
