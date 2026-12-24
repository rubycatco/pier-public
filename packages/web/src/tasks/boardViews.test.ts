import { describe, expect, it } from "vitest";

import { SOMEDAY, type InboxRequest, type QueuedWakeDto, type RunDto, type TaskDto, type WakeDto } from "@pier/shared/protocol";
import { ballOf } from "./ball.ts";
import { arrangeBoard, cardFor, type TaskCard } from "./board.ts";
import { besideCursor, boardDecisions, decisionCursor, decisionPrs, nestedSources, requestSources, somedayDecisions, sourcesInOrder } from "./boardDecisions.ts";
import { describeTaskActivity, doingNow } from "../runs/activity.ts";
import { boardNavigation } from "./boardNavigation.ts";
import { createBoardViewStore, INITIAL_BOARD_VIEW } from "./taskFormDrafts.ts";
import { boardOverview } from "./boardOverview.ts";
import { arrangeDesk } from "./desk.ts";

const at = "2026-12-01T10:00:00Z";
const now = Date.parse(at);
const task = (n: number, overrides: Partial<TaskDto> = {}): TaskDto => ({
  id: String(n), ref: `T-${n}`, title: `Task ${n}`, status: "waiting", waiting_on: "answer",
  waiting_note: "Which release?", waiting_for: "tao", waiting_for_kind: "human", waiting_event_id: `event-${n}`,
  waiting_since: at, decisions: [], assignee: "sam", created_by: "tao", home: null,
  workroom_conversation_id: `room-${n}`, origin_message_id: null, labels: {}, result: null, depends_on: [],
  blocked: false, workspaces: [], watched_prs: [], created_at: at, updated_at: at, ...overrides,
});

describe("Board navigation", () => {
  const click = { button: 0, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, defaultPrevented: false };

  it("counts the decisions it can show even when Activity has more Task mentions", () => {
    const view = createBoardViewStore();
    const inbox = { entries: [], board: { needs_me: 99, needs_me_capped: true, has_unread: true } };
    expect(boardNavigation(view, [], inbox)).toMatchObject({ href: "#/board", action: { kind: "none" } });
    expect(boardNavigation(view, undefined, undefined).href).toBe("#/board");
    expect(boardNavigation(view, [task(1, { waiting_later_until: at })], inbox).href).toBe("#/board");
    expect(boardNavigation(view, [task(1)], inbox).action).toEqual({ kind: "count", count: 1, capped: false });
    const many = Array.from({ length: 100 }, (_, i) => task(i + 1));
    expect(boardNavigation(view, many, undefined).action).toEqual({ kind: "count", count: 99, capped: true });
  });

  it("keeps compatible filters and clears a view that would hide a decision only on a plain click", () => {
    const view = createBoardViewStore();
    const link = boardNavigation(view, [task(1), task(2, { assignee: "other", waiting_later_until: at })], undefined);
    expect(link.href).toBe("#/board?view=decisions");
    view.update({ assignee: "@sam" });
    link.onClick(click);
    expect(view.get().assignee).toBe("@sam");
    view.update({ home: "#elsewhere" });
    link.onClick({ ...click, metaKey: true });
    expect(view.get().home).toBe("#elsewhere");
    link.onClick(click);
    expect(view.get()).toEqual(INITIAL_BOARD_VIEW);
    view.update({ focus: "review" });
    boardNavigation(view, [], undefined).onClick(click);
    expect(view.get().focus).toBe("review");
    link.onClick(click);
    expect(view.get()).toEqual(INITIAL_BOARD_VIEW);
  });
});

const boardApproval = (seq: number, until?: string): InboxRequest => ({
  target: "#general:3",
  message: { id: `a${seq}`, conversation_id: "thread", conv_seq: seq, content: `Create agent ${seq}:\nMore` } as InboxRequest["message"],
  ...(until && { later_until: until }),
});

describe("Board decisions", () => {
  const items = boardDecisions({ messages: [], requests: [1, 2, 3].map((n) => cardFor(task(n), [], [], [], "tao")) });
  const selected = decisionCursor(items, undefined, "T-2:event-2");

  it("lists only indefinite decisions, keeping each message title and the newest visible sequence in its conversation", () => {
    const later = [SOMEDAY, at].map((until, index) => cardFor(task(index + 1, { waiting_later_until: until }), [], [], [], "tao"));
    const saved = somedayDecisions(later, [boardApproval(7, SOMEDAY), boardApproval(5, SOMEDAY), boardApproval(9, at), boardApproval(10)]);
    expect(saved.map(item => [item.id, item.title])).toEqual([["a7", "Create agent 7"], ["a5", "Create agent 5"], ["T-1:event-1", "Task 1"]]);
    expect(saved[1]?.laterTarget).toEqual({ conversationId: "thread", seq: 7, approvalIds: ["a7", "a5"] });
    expect(saved[2]?.laterTarget).toMatchObject({ conversationId: "room-1", waitingEventId: "event-1" });
    // In a Home the Board supplies only its own Tasks.
    expect(somedayDecisions(later).map(item => item.id)).toEqual(["T-1:event-1"]);
  });

  it("follows the reader when the queue changes and advances only when the selected item leaves", () => {
    expect(decisionCursor(items, selected)).toBe(selected);
    expect(decisionCursor(items.slice(1), selected)).toMatchObject({ id: "T-2:event-2", index: 0, askedAgain: false });
    expect(decisionCursor(items.filter((item) => item.ref !== "T-2"), selected)?.ref).toBe("T-3");
    expect(decisionCursor(items.slice(0, 1), selected)?.ref).toBe("T-1");
    expect(decisionCursor([], selected)).toBeUndefined();
  });

  it("goes on from a request that left to the one now in its place", () => {
    const ids = (left: boolean, list = items) => {
      const { previous, next } = besideCursor(list, selected, left);
      return [previous?.ref, next?.ref];
    };
    expect(ids(false)).toEqual(["T-1", "T-3"]);
    expect(ids(true, items.filter(({ ref }) => ref !== "T-2"))).toEqual(["T-1", "T-3"]);
    expect(ids(true, items.slice(0, 1))).toEqual(["T-1", undefined]);
    expect(ids(true, [])).toEqual([undefined, undefined]);
  });

  it("keeps a replacement question selected and labels it until the reader moves", () => {
    const updated = items.map((item) => item.ref === "T-2" ? { ...item, id: "T-2:event-4", request: "event-4" } : item).toReversed();
    const cursor = decisionCursor(updated, selected);
    expect(cursor).toMatchObject({ id: "T-2:event-4", request: "event-4", askedAgain: true });
    expect(decisionCursor(updated, cursor)).toBe(cursor);
    expect(decisionCursor(updated, cursor, "T-1:event-1")?.askedAgain).toBe(false);
  });

  it("keeps a single question's option labels and details available without opening them", () => {
    const options = [{ text: "D-2", detail: "See T-1:7." }, { text: "README" }];
    const request = requestSources(task(1, { waiting_options: options }), "tao");
    expect(request.direct).toEqual([]);
    expect(request.hasPrimary).toBe(false);
    expect(request.all.map(({ key }) => key)).toEqual(["D-2", "T-1:7"]);
  });

  it("shows quoted passages ahead of other sources without promoting incidental references or hiding terms", () => {
    const request = requestSources(task(1, {
      waiting_note: "Release?\n\n> T-3:1\n> Read D-7 first.\n\n> T-3:1\n> Keep the dates.\n\nOnly with T-4:2.",
      waiting_options: [{ text: "Check D-8" }, { text: "Continue" }],
    }), "tao");
    expect(request.note).toContain("Only with T-4:2.");
    expect(request.note).not.toContain("Read D-7 first.");
    expect(request.excerpts).toHaveLength(2);
    expect(request.direct.map(({ key }) => key)).toEqual(["T-4:2"]);
    expect(request.all.map(({ key }) => key)).toEqual(["T-4:2", "D-8"]);
    const links = Array.from({ length: 20 }, (_, i) => `D-${i + 10}`).join(" ");
    const all = nestedSources(request.all, ["T-3:1 " + links], "T-1", "tao", request.excerpts);
    expect(all).toHaveLength(10);
    expect(all.map(({ key }) => key)).not.toContain("T-3:1");
  });

  it("uses only the note and question texts for the opening source, even with many earlier options", () => {
    const list = Array.from({ length: 15 }, (_, i) => `D-${i + 10}`).join(" ");
    const request = requestSources(task(1, {
      waiting_note: "Read D-5. The deadline is in #dev:22.",
      waiting_questions: [
        {
          text: "See T-2. Which Doc?", detail: "T-1:8 has the pictures.", multi: true,
          options: [{ text: "D-2", detail: "D-5 and D-3" }, { text: "README", detail: list }],
        },
        { text: "Do you agree with T-1:9?", options: [{ text: "Yes" }, { text: "No" }] },
      ],
    }), "tao");
    expect(request.direct.map(({ key }) => key)).toEqual(["D-5", "#dev:22", "T-2", "T-1:9"]);
    expect(request.hasPrimary).toBe(true);
    expect(request.all).toHaveLength(12);
    expect(sourcesInOrder(request.all, "T-1", "sam", new Map([["T-1:9", "sam"]])).slice(0, 7).map(({ key }) => key))
      .toEqual(["T-1:9", "D-5", "#dev:22", "T-2", "T-1:8", "D-2", "D-3"]);
  });

  it("reads cited instructions one level deeper, including references in options, without inventing PR status", () => {
    const request = task(1, {
      waiting_note: "See T-1:29 and T-1:29.",
      waiting_options: [{ text: "Use the default", detail: "D-5 §2" }],
      watched_prs: [{ pr: "Example/repo#42", last_event_at: at }],
      merged_prs: [{ repo: "Example/deploy", number: 2, url: "https://github.com/Example/deploy/pull/2", merge_commit: "abc", deployed: false }],
    });
    const sources = requestSources(request, "tao");
    expect(sources.direct.map(({ key }) => key)).toEqual(["T-1:29"]);
    const all = nestedSources(sources.all, ["T-1:29 T-1:22 https://github.com/example/repo/pull/42 https://github.com/example/other/pull/3"], "T-1", "tao");
    expect(all.map(({ key }) => key)).toEqual(["T-1:29", "D-5 §2", "T-1:22", "example/repo#42", "example/other#3"]);
    expect(decisionPrs(request, all, undefined).map(({ pr, state }) => [pr, state])).toEqual([
      ["Example/repo#42", "open"], ["example/other#3", undefined], ["Example/deploy#2", "merged"],
    ]);
    expect(nestedSources(all, [Array.from({ length: 20 }, (_, i) => `D-${i + 1}`).join(" ")], "T-1", "tao")).toHaveLength(12);
  });

  it("opens the messages of this Task the request names first, the asker's before a reviewer's answer, and the rest as found", () => {
    const request = task(1, {
      waiting_by: "sam",
      waiting_note: "Merge PR #5? It changes the runner, so D-2 §1 needs your yes. The plan was reviewed (T-1:7), the code is in T-1:8, the fix in T-1:12. See also #dev:40 and T-9.",
    });
    const { direct } = requestSources(request, "tao");
    expect(direct.map(({ key }) => key)).toEqual(["D-2 §1", "T-1:7", "T-1:8", "T-1:12", "#dev:40", "T-9"]);
    const all = nestedSources(direct, ["T-1:3 D-8"], "T-1", "tao");
    const order = (senders: [string, string | null | undefined][], asker: string | null = "sam") =>
      sourcesInOrder(all, "T-1", asker, new Map(senders)).map(({ key }) => key);
    const read: [string, string | null | undefined][] = [["T-1:7", "linus"], ["T-1:8", "sam"], ["T-1:12", "Sam"], ["#dev:40", "sam"]];
    expect(order(read)).toEqual(["T-1:8", "T-1:12", "T-1:7", "D-2 §1", "#dev:40", "T-9", "T-1:3", "D-8"]);
    // Until a message is read it keeps its place among the asker's; one that cannot be read goes after them.
    expect(order([["T-1:7", undefined], ["T-1:8", "sam"], ["T-1:12", null]])).toEqual(["T-1:7", "T-1:8", "T-1:12", "D-2 §1", "#dev:40", "T-9", "T-1:3", "D-8"]);
    expect(order(read, null)).toEqual(["T-1:7", "T-1:8", "T-1:12", "D-2 §1", "#dev:40", "T-9", "T-1:3", "D-8"]);
    // A request that names none of its Task's messages keeps the order it names things in, also once a cited message
    // has loaded and names one of them: it joins the end, and the open tab stays (tibo, T-1208:7).
    const { direct: elsewhere } = requestSources(task(1, { waiting_note: "Pick a layout: T-16, #dev:593 and T-22 show both." }), "tao");
    expect(sourcesInOrder(elsewhere, "T-1", "sam", new Map()).map(({ key }) => key)).toEqual(["T-16", "#dev:593", "T-22"]);
    const loaded = nestedSources(elsewhere, ["The two drafts are in T-1:7."], "T-1", "tao");
    expect(sourcesInOrder(loaded, "T-1", "sam", new Map([["#dev:593", "sam"]])).map(({ key }) => key)).toEqual(["T-16", "#dev:593", "T-22", "T-1:7"]);
  });
});

it("shows each open Task once and distinguishes a handoff, a return, a PR and unplanned work", () => {
  const free = { waiting_on: null, waiting_for: null, waiting_for_kind: null, waiting_note: null };
  const open = [
    task(1, { waiting_note: "Merge PR #52 (https://github.com/example/export_jobs/pull/52)? This raises the limit to 500 rows.\nMore detail here." }),
    task(2, { waiting_for: "linus", waiting_for_kind: "agent" }),
    task(3, { ...free, status: "in_progress", watched_prs: [{ pr: "example/repo#42", last_event_at: at }] }),
    task(4, { waiting_later_until: "2026-12-01T10:45:00Z" }),
    task(5, { ...free, status: "todo", assignee: null }),
    task(6, { ...free, waiting_on: "external", waiting_note: "Look for a reply." }),
    task(7, { ...free, status: "in_progress" }),
    task(8, { waiting_later_until: SOMEDAY }),
  ];
  const columns = arrangeBoard({ open, now, closed: [], inbox: [], agents: new Set(["sam", "linus"]), viewerKind: "human", me: "tao", queued: [], runs: [], wakes: [] });
  const ball = (card: TaskCard) => ballOf(card, { now, zone: "UTC" });
  const desk = arrangeDesk(columns, ball);
  const groups = boardOverview(desk, columns.find(({ id }) => id === "todo")!.cards, undefined, ball, { now, zone: "UTC" });
  const rows = groups.flatMap((group) => group.rows.map((row) => ({ ...row, group: group.id })));
  expect(rows).toHaveLength(open.length);
  const grouped = boardOverview(desk, columns.find(({ id }) => id === "todo")!.cards, undefined, ball, { now, zone: "UTC", byWork: true });
  expect(grouped.map((group) => [group.id, group.rows.map(({ card }) => card.task.ref)])).toEqual([
    ["requests", ["T-1"]], ["upcoming", ["T-4", "T-8"]], ["todo", ["T-5"]],
  ]);
  const row = (ref: string) => rows.find(({ card }) => card.task.ref === ref);
  expect(row("T-1")).toMatchObject({ group: "requests", who: "sam", status: "Answer", note: "Merge example/export_jobs#52? This raises the limit to 500 rows." });
  expect(row("T-2")).toMatchObject({ group: "waiting", who: "linus", status: "Which release?", statusTitle: "sam asked: Which release?" });
  expect(row("T-3")).toMatchObject({ group: "upcoming", status: "PR #42 · CI/review", note: "Merge once checks and review pass" });
  expect(row("T-4")).toMatchObject({ group: "upcoming", status: "Back 10:45", note: "Which release?" });
  expect(row("T-5")).toMatchObject({ group: "todo", who: null, status: "No owner yet", since: "<1m" });
  expect(row("T-6")).toMatchObject({ group: "upcoming", status: "Waiting outside Pier", note: "Look for a reply." });
  expect(row("T-7")).toMatchObject({ group: "nobody", who: "sam", status: "Nothing set to bring it back" });
  expect(row("T-8")).toMatchObject({ group: "upcoming", status: "Someday", timed: false });
  expect(boardDecisions(desk).map(({ ref }) => ref)).toEqual(["T-1"]);
});

const unasked = { waiting_on: null, waiting_for: null, waiting_for_kind: null, waiting_note: null };
const minutesAgo = (n: number) => new Date(now - n * 60_000).toISOString();
const run = (n: number, agent: string, fields: Partial<RunDto> = {}): RunDto => ({
  id: `run-${n}-${agent}`, agent_handle: agent, runner_id: "r", runner_name: "mini", runtime: "claude", for_task: true, status: "running",
  conversation: { id: `room-${n}`, kind: "task", name: null, target: `T-${n}` } as RunDto["conversation"], started_at: minutesAgo(12),
  side_question: { available: true }, activity: "Running pnpm test", last_activity_at: minutesAgo(0), ...fields,
});
const overview = (open: TaskDto[], runs: RunDto[], queued: QueuedWakeDto[] = []) => {
  const columns = arrangeBoard({ open, now, closed: [], inbox: [], agents: new Set(["sam", "linus", "keel"]), viewerKind: "human", me: "tao", queued, runs, wakes: [] });
  const runOf = (card: TaskCard) => describeTaskActivity(card.task, runs, now);
  const ball = (card: TaskCard) => {
    const atWork = runOf(card);
    return ballOf(card, { now, zone: "UTC", activity: atWork && doingNow(atWork, now) });
  };
  const groups = boardOverview(arrangeDesk(columns, ball), columns.find(({ id }) => id === "todo")!.cards, undefined, ball, { now, zone: "UTC", runOf });
  const rows = groups.flatMap((group) => group.rows.map((row) => ({ ...row, group: group.id })));
  return (ref: string) => rows.find(({ card }) => card.task.ref === ref)!;
};

const home = (id: string) => ({ id, kind: "channel", name: id, target: `#${id}` }) as unknown as TaskDto["home"];

describe("overview lines", () => {
  // T-1137 on 2026-12-18: a Task handed to another agent at work took a layout of its own, with two names in the owner's place.
  it("gives a Task handed to an agent at work the same cells as any working line, naming one agent", () => {
    const asked = task(1, { assignee: "sam", waiting_for: "keel", waiting_for_kind: "agent", waiting_by: "sam", waiting_since: minutesAgo(3) });
    const plain = task(2, { ...unasked, status: "in_progress" });
    const line = overview([asked, plain], [run(1, "keel", { activity: "Thinking…" }), run(2, "sam")]);
    const cells = (ref: string) => {
      const { group, who, status, tone, since, note } = line(ref);
      return { group, who: typeof who, status: typeof status, tone, since: typeof since, note };
    };
    expect(cells("T-1")).toEqual(cells("T-2"));
    expect(line("T-1")).toMatchObject({ group: "running", who: "keel", status: "Answering sam", statusTitle: "Answering sam · Thinking…", since: "12m", sinceTitle: "At work for 12m" });
    expect(line("T-2")).toMatchObject({ group: "running", who: "sam", status: "Running pnpm test", since: "12m" });
  });

  it("says less on a short line: the words alone, and nothing where they would only repeat that it is at work", () => {
    const working = [1, 2].map((n) => task(n, { ...unasked, status: "in_progress" }));
    const asked = task(3, { assignee: "sam", waiting_for: "keel", waiting_for_kind: "agent", waiting_by: "sam", waiting_since: minutesAgo(3) });
    const said = { text: "Tests pass.", at: minutesAgo(5) };
    const line = overview([...working, asked], [run(1, "sam", { last_said: said }), run(2, "sam", { activity: "Thinking…" }), run(3, "keel", { last_said: said })]);
    expect(line("T-1")).toMatchObject({ status: "5m ago “Tests pass.”", brief: "Tests pass." });
    expect(line("T-2")).toMatchObject({ status: "Working on it", brief: "" });
    expect(line("T-3")).toMatchObject({ status: "Answering sam · 5m ago “Tests pass.”", brief: "Answering sam · Tests pass." });
  });

  it("names the agent asked while it is not at work, and who asked it", () => {
    const asked = task(1, { assignee: "sam", waiting_for: "keel", waiting_for_kind: "agent", waiting_by: "sam", waiting_since: minutesAgo(3) });
    const line = overview([asked], [run(1, "sam", { activity: "Thinking…" })]);
    expect(line("T-1")).toMatchObject({ group: "waiting", who: "keel", status: "Which release?", statusTitle: "sam asked: Which release?", since: "3m" });
  });

  it("says when a Run at work has gone quiet, and when a Run cannot start for a failure", () => {
    const quiet = task(1, { ...unasked, status: "in_progress" });
    const failing = task(2, { ...unasked, status: "in_progress" });
    const wait = (n: number, reason: QueuedWakeDto["reason"]): QueuedWakeDto => ({
      agent_handle: "sam", reason, since: minutesAgo(5), until: null, runner_name: "mini", held_by: [],
      conversation: { id: `room-${n}`, kind: "task", name: null, target: `T-${n}` },
    } as unknown as QueuedWakeDto);
    const line = overview([quiet, failing], [run(1, "sam", { last_activity_at: minutesAgo(7) })], [wait(2, "backoff")]);
    expect(line("T-1")).toMatchObject({ status: "No activity for 7 min", tone: "quiet", statusTitle: "Running pnpm test · no activity for 7 min" });
    expect(line("T-2")).toMatchObject({ group: "waiting", status: "Retrying after a failure", tone: "failed" });
  });

  it("keeps the PR a Task waits on in its line when a return is set", () => {
    const watching = task(1, { ...unasked, status: "in_progress", watched_prs: [{ pr: "example/repo#42", last_event_at: minutesAgo(30) }] });
    const columns = arrangeBoard({
      open: [watching], now, closed: [], inbox: [], agents: new Set(["sam"]), viewerKind: "human", me: "tao", queued: [], runs: [],
      wakes: [{ number: 1, agent_handle: "sam", conversation: { id: "room-1", kind: "task", name: null, target: "T-1" }, due_at: "2026-12-01T12:00:00Z", reason: "Check the review", created_at: at, every: null }] as unknown as WakeDto[],
    });
    const ball = (card: TaskCard) => ballOf(card, { now, zone: "UTC" });
    const [line] = boardOverview(arrangeDesk(columns, ball), [], undefined, ball, { now, zone: "UTC" }).flatMap(({ rows }) => rows);
    expect(line).toMatchObject({ status: "Back 12:00", note: "PR #42 · CI/review · Check the review", since: "30m" });
  });

  it("names each line's Home only when the lines come from more than one", () => {
    expect(overview([task(1, { ...unasked, status: "in_progress", home: null })], [run(1, "sam")])("T-1").home).toBeUndefined();
    const one = [task(1, { ...unasked, status: "in_progress", home: home("pier") }), task(2, { ...unasked, status: "in_progress", home: home("pier") })];
    expect(overview(one, [run(1, "sam"), run(2, "sam")])("T-1").home).toBeUndefined();
    const two = [one[0]!, task(2, { ...unasked, status: "in_progress", home: home("money") })];
    const line = overview(two, [run(1, "sam"), run(2, "sam")]);
    expect([line("T-1").home, line("T-2").home]).toEqual(["#pier", "#money"]);
  });
});
