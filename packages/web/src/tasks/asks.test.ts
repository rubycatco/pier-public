import { describe, expect, it } from "vitest";

import { SOMEDAY, type InboxResponse, type MessageDto, type TaskAskDto, type TaskDto } from "@pier/shared/protocol";

import { groupActivityRows } from "../activityFeed.ts";
import { createRequestKeys } from "../activityRequests.ts";
import { laterBody, putOffTogether, taskLaterTarget } from "../later.ts";
import { buildActivityRows, countRequests } from "../liveActivity.ts";
import { buildTimelineItems, waitsForMe } from "../messages/activity.ts";
import { createHarbourChimeTracker } from "../pwa/harbourChime.ts";
import { agentsAsked, askInPlaceOf, asksOf } from "./asks.ts";
import { ballOf } from "./ball.ts";
import { arrangeBoard, asksAnAgent, asksOfMe, cardFor, mayAnswer, mayDecideApproval, statusLabel, waitsOnMe, waitsOnMeNow } from "./board.ts";
import { boardDecisions, decisionCursor, somedayDecisions } from "./boardDecisions.ts";
import { boardNavigation } from "./boardNavigation.ts";
import { arrangeDesk } from "./desk.ts";
import { createBoardViewStore } from "./taskFormDrafts.ts";
import { shortLine } from "./shortLine.ts";
import { taskLine } from "./taskLine.ts";
import { taskComposer } from "./waitingPrompt.ts";

const now = Date.parse("2026-12-12T13:00:00Z");
const PR = (n: number) => `https://github.com/example/export_jobs/pull/${n}`;

let made = 0;
/** One thing asked, by default the owner's approval; each later than the one before. */
const ask = (id: string, over: Partial<TaskAskDto> = {}): TaskAskDto => ({
  waiting_event_id: id, waiting_seq: (made += 1), waiting_on: "approval", waiting_note: `Merge ${id}?`, waiting_for: "ada", waiting_for_kind: "human",
  waiting_since: new Date(now - 3_600_000 * 5 + made * 60_000).toISOString(), waiting_by: "keel", waiting_later_until: null, waiting_options: [], waiting_questions: [], waiting_action: null, ...over,
});
const ofBob = (id: string, note = "Which schema?") => ask(id, { waiting_on: "answer", waiting_note: note, waiting_for: "bob", waiting_for_kind: "agent" });

/** A Task that asks these, as the server gives it: its own fields name the newest that asks a person, else the newest. */
function asking(n: number, asks: readonly TaskAskDto[], over: Partial<TaskDto> = {}): TaskDto {
  const foremost = asks.findLast((each) => each.waiting_for_kind === "human") ?? asks.at(-1);
  return {
    id: `task-${n}`, ref: `T-${n}`, title: `Task ${n}`, status: "waiting", waiting_on: null, waiting_note: null, waiting_for: null, waiting_for_kind: null,
    waiting_event_id: null, waiting_since: null, waiting_by: null, decisions: [], assignee: "keel", created_by: "ada", home: null,
    workroom_conversation_id: `room-${n}`, origin_message_id: null, labels: {}, result: null, depends_on: [], blocked: false, workspaces: [],
    created_at: "2026-12-12T07:00:00Z", updated_at: "2026-12-12T09:00:00Z", ...foremost, asks, ...over,
  };
}
const ids = (tasks: readonly TaskDto[]) => tasks.map((task) => task.waiting_event_id);
const boardOf = (open: readonly TaskDto[]) => arrangeBoard({ open, now, closed: [], inbox: [], agents: new Set(["keel", "bob"]), viewerKind: "human", me: "ada", queued: [], runs: [], wakes: [] });
const decisionsOf = (open: readonly TaskDto[]) => boardDecisions(arrangeDesk(boardOf(open), (card) => ballOf(card, { now, zone: "UTC" })));
/** What waits on the reader, as the page counts it. */
const waiting = (open: readonly TaskDto[]) => open.flatMap((task) => asksOfMe(task, "ada"));
const count = (open: readonly TaskDto[]) => boardNavigation(createBoardViewStore(), waiting(open), undefined).action;
const lineOf = (task: TaskDto) => {
  const card = boardOf([task]).flatMap(({ cards }) => cards)[0]!;
  return taskLine(card, ballOf(card, { now, zone: "UTC" }), { now, zone: "UTC" });
};
const rowsOf = (open: readonly TaskDto[]) => buildActivityRows({
  pages: [], now, zone: "UTC",
  work: { me: "ada", viewerKind: "human", agents: new Set(["keel", "bob"]), runs: [], queued: [], wakes: [], open, inbox: [
    { conversation: { id: "room-1", kind: "task", name: null, target: "T-1" }, unread: 2, mentioned: true, unread_capped: false, last_chat_at: null },
  ] },
});
/** A card in the channel, for the request it names. */
const cardAt = (seq: number, event: string | undefined, text: string): MessageDto => ({
  id: `m-${seq}`, conversation_id: "c", conv_seq: seq, sender_id: "keel", sender_handle: "keel", kind: "projection", mentions: [],
  content: `T-1 ${text}\nIts conversation is T-1.`, task_ref: "T-1", created_at: "2026-12-12T09:00:00Z", ...(event === undefined ? {} : { waiting_event_id: event }),
});
const shown = (messages: readonly MessageDto[], task: TaskDto) =>
  buildTimelineItems(messages, { newFrom: undefined, myHandle: "ada", timeZone: "UTC", tasksByRef: new Map([["T-1", task]]) })
    .flatMap((item) => (item.kind === "activity" ? [item.entry] : item.kind === "activity_group" ? item.entries : []))
    .flatMap((entry) => (entry.kind === "projection" ? [[entry.message.conv_seq, entry.activeWaiting, entry.waitingOnMe, entry.activeWaiting ? entry.liveTask?.waiting_event_id : null, entry.superseded]] : []));

describe("what a Task asks (T-1155)", () => {
  it("is one Task for each thing, the oldest first, and the same objects each time", () => {
    const task = asking(1, [ask("one"), ofBob("two"), ask("three")]);
    const each = asksOf(task);
    expect(ids(each)).toEqual(["one", "two", "three"]);
    expect(each[1]).toMatchObject({ ref: "T-1", waiting_on: "answer", waiting_note: "Which schema?", waiting_for: "bob" });
    expect(asksOf(task)[1]).toBe(each[1]);
    // Each asks only its own thing, whoever reads it next.
    expect(asksOf(each[1]!)).toEqual([each[1]]);
  });

  it("is the Task itself when it asks one thing, waits outside Pier or comes from an older server, and nothing when it does not wait", () => {
    const one = asking(1, [ask("one")]);
    const outside = asking(2, [], { waiting_on: "external", waiting_note: "CI" });
    const { asks: _, ...older } = one;
    for (const task of [one, outside, older]) {
      expect(asksOf(task)).toHaveLength(1);
      expect(asksOf(task)[0]).toBe(task);
    }
    expect(asksOf(asking(3, [], { status: "in_progress" }))).toEqual([]);
  });

  it("waits on whoever is asked any of it, for what each is asked", () => {
    const task = asking(1, [ask("one", { waiting_for: "ada" }), ask("two", { waiting_for: "eve", waiting_on: "answer" }), ofBob("three")]);
    expect(task.waiting_for).toBe("eve");
    expect([waitsOnMe(task, "ada"), waitsOnMe(task, "eve"), waitsOnMe(task, "bob"), waitsOnMe(task, "max"), waitsOnMe(task, undefined)]).toEqual([true, true, false, false, false]);
    expect(ids(asksOfMe(task, "ada"))).toEqual(["one"]);
    expect([mayAnswer(task, "ada"), mayAnswer(task, "eve"), mayDecideApproval(task)]).toEqual([false, true, true]);
    expect([waitsForMe(task, "ada", "approval"), waitsForMe(task, "ada", "answer"), waitsForMe(task, "ada")]).toEqual([true, false, true]);
    expect(taskComposer(task, "eve", "T-1").hint).toBe("A comment leaves the requests open.");
  });

  it("names every agent it asks when it asks no person", () => {
    const task = asking(1, [ofBob("one"), ask("two", { waiting_on: "answer", waiting_for: "linus", waiting_for_kind: "agent" }), ofBob("three")]);
    expect([asksAnAgent(task), agentsAsked(task), statusLabel(task)]).toEqual([true, ["bob", "linus"], "Asking @bob, @linus"]);
    const both = asking(1, [ask("one"), ofBob("two")]);
    expect([asksAnAgent(both), statusLabel(both)]).toEqual([false, "Waiting for approval from @ada"]);
  });

  it("takes a request for the one before it only when each was all the Task asked them", () => {
    const before = asking(1, [ask("one"), ofBob("two")]);
    expect(askInPlaceOf(before, "ada", asking(1, [ofBob("two"), ask("anew")]))?.waiting_event_id).toBe("anew");
    expect(askInPlaceOf(before, "ada", asking(1, [ofBob("two")]))).toBeUndefined();
    // What is left of several was asked all along.
    expect(askInPlaceOf(asking(1, [ask("one"), ask("three")]), "ada", asking(1, [ask("three")]))).toBeUndefined();
    expect(askInPlaceOf(before, "ada", asking(1, [ask("one"), ask("three")]))).toBeUndefined();
  });
});

describe("counting what waits on the reader", () => {
  const two = asking(1, [ask("one"), ask("two")]);

  it("counts each request to them, none to an agent, and none that is put off", () => {
    expect(count([two])).toEqual({ kind: "count", count: 2, capped: false });
    expect(count([asking(1, [ask("two")])])).toEqual({ kind: "count", count: 1, capped: false });
    expect(count([asking(1, [ask("one"), ofBob("three")])])).toEqual({ kind: "count", count: 1, capped: false });
    expect(count([asking(1, [ofBob("three")])]).kind).toBe("none");
    // Several questions on one card are answered at once.
    const questions = [{ text: "Which?", options: [{ text: "A" }, { text: "B" }] }, { text: "When?", options: [{ text: "Now" }, { text: "Later" }] }];
    expect(count([asking(1, [ask("one", { waiting_on: "answer", waiting_questions: questions })])])).toEqual({ kind: "count", count: 1, capped: false });
    const later = { waiting_later_until: SOMEDAY };
    const off = asking(1, [ask("one", later), ask("two", later), ofBob("three")]);
    expect([count([off]).kind, waitsOnMe(off, "ada"), waitsOnMeNow(off, "ada")]).toEqual(["none", true, false]);
  });

  it("rings for a request added to a Task that already asks them something", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 0 });
    let clock = 0;
    const inbox: InboxResponse = { entries: [] };
    const step = (open: readonly TaskDto[]) =>
      tracker.observe({ enabled: true, hidden: true, live: true, inbox, inboxUpdatedAt: 1, waitingOnMeTasks: waiting(open), waitingUpdatedAt: (clock += 1), now: now + clock * 60_000 }).kind;
    step([asking(1, [ask("one")])]);
    expect(step([two])).toBe("ring");
    expect(step([asking(1, [ask("two")])])).not.toBe("ring");
    expect(step([asking(1, [ask("two"), ofBob("three")])])).not.toBe("ring");
  });
});

describe("Decisions with several requests of one Task", () => {
  const merges = asking(1, [ask("a", { waiting_note: `Merge PR #81 (${PR(81)})?` }), ask("b", { waiting_note: `Merge PR #82 (${PR(82)})?` })]);
  const items = decisionsOf([merges, asking(2, [ask("c"), ofBob("d")])]);

  it("has an item for each, which says what it asks and asks only that", () => {
    expect(items.map(({ id, title, asks }) => [id, title, asks])).toEqual([
      ["T-1:a", "Task 1", "Merge example/export_jobs#81?"],
      ["T-1:b", "Task 1", "Merge example/export_jobs#82?"],
      ["T-2:c", "Task 2", undefined],
    ]);
    expect(items.map((item) => ("card" in item ? ids(asksOf(item.card.task)) : []))).toEqual([["a"], ["b"], ["c"]]);
    // Later is for all a Task asks the reader, and names the newest they saw.
    expect(items.map(({ laterTarget }) => laterTarget)).toEqual([
      { conversationId: "room-1", waitingEventId: "b", askIds: ["a", "b"], seq: undefined },
      { conversationId: "room-1", waitingEventId: "b", askIds: ["a", "b"], seq: undefined },
      { conversationId: "room-2", waitingEventId: "c", seq: undefined },
    ]);
    const off = { waiting_later_until: SOMEDAY };
    expect(somedayDecisions([cardFor(asking(1, [ask("a", off), ask("b", off)]), [], [], [], "ada")]).map(({ id }) => id)).toEqual(["T-1:a", "T-1:b"]);
  });

  it("goes on to the next once one is answered, never calling it the same one asked again", () => {
    const first = decisionCursor(items, undefined);
    expect(first).toMatchObject({ id: "T-1:a", index: 0 });
    const left = decisionsOf([asking(1, [merges.asks![1]!]), asking(2, [ask("c")])]);
    expect(decisionCursor(left, first)).toMatchObject({ id: "T-1:b", index: 0, askedAgain: false });
    // The reader stands on the second: answering the first elsewhere does not move them.
    const second = decisionCursor(items, first, "T-1:b");
    expect(decisionCursor(left, second)).toMatchObject({ id: "T-1:b", index: 0, askedAgain: false });
    // What came by itself is told from what the reader went to, also once it has moved up the list.
    expect([first, decisionCursor(left, first), second, decisionCursor(left, second)].map((cursor) => cursor?.chosen)).toEqual([false, false, true, true]);
  });
});

it("says on the Task's line in the Overview what each request is, and what it asks others", () => {
  const several = lineOf(asking(1, [ask("a", { waiting_note: "Merge #81?" }), ofBob("b"), ask("c", { waiting_on: "answer", waiting_note: "Which port?" })]));
  expect(several.status).toBe("2 requests");
  expect(several.asks?.map(({ request, text, of, mine }) => [request, text, of, mine])).toEqual([
    ["a", "Merge #81?", "Approve", true], ["c", "Which port?", "Answer", true], ["b", "Which schema?", "@bob", false],
  ]);
  expect(lineOf(asking(1, [ask("a", { waiting_note: "Merge #81?" })])).asks).toBeUndefined();
  const toAgents = asking(1, [ofBob("a"), ask("b", { waiting_on: "answer", waiting_for: "linus", waiting_for_kind: "agent", waiting_note: "Which port?" })]);
  const agents = lineOf(toAgents);
  expect(ballOf(boardOf([toAgents]).flatMap(({ cards }) => cards)[0]!, { now, zone: "UTC" }).waitingOn).toBe("@bob, @linus");
  expect([agents.status, agents.asks?.map(({ text, of }) => [of, text])]).toEqual(["Which port?", [["@bob", "Which schema?"], ["@linus", "Which port?"]]]);
});

describe("Later for all a Task asks", () => {
  it("names the newest request seen, and says how many go together", () => {
    const [one, two] = asksOf(asking(1, [ask("one"), ask("two")]));
    const both = taskLaterTarget([one!, two!], "room", 7);
    expect(laterBody(both, "1h")).toEqual({ for: "1h", waiting_event_id: "two", seq: 7 });
    expect(putOffTogether(both)).toEqual({ count: 2, what: "requests" });
    const single = taskLaterTarget([one!], "room", undefined);
    expect([laterBody(single, "1h"), putOffTogether(single)]).toEqual([{ for: "1h", waiting_event_id: "one" }, undefined]);
    expect(putOffTogether({ conversationId: "room", approvalIds: ["x", "y", "z"] })).toEqual({ count: 3, what: "approvals" });
  });
});

const short = (...asks: readonly TaskAskDto[]) => {
  const { who, text, title } = shortLine(asking(1, asks), { me: "ada", viewerKind: "human", runs: [], queued: [], wakes: [], background: [], tasksFresh: true, agents: new Set(["keel", "bob", "linus"]), now, zone: "UTC" });
  return [who, text, title.split("\n")[1]];
};

it("says in the line under a message how many things a Task asks", () => {
  const toLinus = ask("c", { waiting_on: "answer", waiting_for: "linus", waiting_for_kind: "agent", waiting_note: "Which port?" });
  expect(short(ask("a"), ask("b"), toLinus)).toEqual(["keel", "asks you 2 things: Merge a?", expect.stringContaining("asks you 2 things: Merge a? · Merge b?")]);
  // The one thing it asks the reader, though an agent was asked something else since.
  expect(short(ask("a"), toLinus)[1]).toBe("asks for approval: Merge a?");
  expect(short(ofBob("a"), toLinus)).toEqual(["linus", "and @bob to reply", expect.stringContaining("@bob Which schema? · @linus Which port?")]);
  expect(short(ofBob("a"), ofBob("b", "Which day?"))[1]).toBe("to reply to 2 requests");
});

describe("Activity with several requests of one Task", () => {
  it("has a row for each to the reader, by age among the others, its unread said once", () => {
    const old = ask("old");
    const between = ask("between");
    const task = asking(1, [old, ask("new"), ofBob("agent's")]);
    const rows = rowsOf([task, asking(2, [between])]);
    expect(countRequests(rows, "all")).toBe(3);
    const [requests] = groupActivityRows(rows, new Date(now), "UTC");
    expect(requests?.rows.map((row) => [row.request?.task.waiting_event_id, row.target, row.unread?.count])).toEqual([["old", "T-1", 2], ["between", "T-2", undefined], ["new", "T-1", undefined]]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(rows.filter((row) => row.target === "T-1").map((row) => row.laterTarget?.waitingEventId)).toEqual(["new", "new"]);
    // With the older answered, the one left is the Task's row.
    expect(rowsOf([asking(1, [task.asks![1]!])]).map((row) => [row.id, row.request?.task.waiting_event_id])).toEqual([["room-1", "new"]]);
  });

  it("keeps the row of each while others come and go, and of the only one when it is asked anew", () => {
    const keysOf = createRequestKeys();
    const keys = (...tasks: readonly TaskDto[]) => [...keysOf(tasks.flatMap(asksOf)).values()];
    const [one, two, three] = [ask("one"), ask("two"), ask("three")];
    const [first] = keys(asking(1, [one]));
    // In place of the only one: what is open in the row stays open.
    expect(keys(asking(1, [two]))).toEqual([first]);
    const [, third, other] = keys(asking(1, [two, three]), asking(2, [ask("four")]));
    expect(new Set([first, third, other]).size).toBe(3);
    // With the older gone, the row left is the one it was.
    expect(keys(asking(1, [three]))).toEqual([third]);
    expect(keys(asking(1, [three]))).toEqual([third]);
    // Asked after nothing was, it is new.
    keys();
    expect(keys(asking(1, [ask("five")]))).not.toContain(third);
  });

  it("names everyone asked on the row of a Task that asks only others", () => {
    const linus = ask("b", { waiting_on: "answer", waiting_for: "linus", waiting_for_kind: "agent", waiting_note: "Which port?" });
    expect(rowsOf([asking(1, [ofBob("a"), linus])])[0]?.chips[0]?.label).toMatch(/^Waiting on @bob, @linus · /);
  });

  it("puts all of them under Later together", () => {
    const off = { waiting_later_until: "2026-12-12T15:00:00Z" };
    const rows = rowsOf([asking(1, [ask("one", off), ask("two", off)])]);
    expect(rows.map((row) => [row.group, row.later])).toEqual([["later", off.waiting_later_until], ["later", off.waiting_later_until]]);
  });
});

describe("the cards where a Task came from", () => {
  const asked = [cardAt(5, "one", "waits for a person's approval: Import\nMerge one?"), cardAt(8, "two", "waits for a person's answer: Import\nWhich port?")];
  const [one, two] = [ask("one"), ask("two", { waiting_on: "answer", waiting_for: "eve", waiting_note: "Which port?" })];

  it("stay open for each request the Task still asks, whichever was asked last", () => {
    expect(shown(asked, asking(1, [one, two]))).toEqual([[5, true, true, "one", false], [8, true, false, "two", false]]);
    expect(shown(asked, asking(1, [one]))).toEqual([[5, true, true, "one", false], [8, false, false, null, false]]);
    expect(shown(asked, asking(1, [two]))).toEqual([[5, false, false, null, true], [8, true, false, "two", false]]);
    // What an agent is asked is in the Task alone.
    expect(shown(asked, asking(1, [one, ofBob("two")]))).toEqual([[5, true, true, "one", false], [8, false, false, null, false]]);
  });

  it("close as the Task ends, before the page has read it again, and where a card names no request, for the next one", () => {
    // Its earlier cards fold into the one that says how it ended (T-938).
    expect(shown([...asked, cardAt(9, undefined, "is done: Import\nShipped.")], asking(1, [one, two])).map(([seq, open]) => [seq, open])).toEqual([[9, false]]);
    const unnamed = [cardAt(5, undefined, "waits for a person's approval: Import\nMerge one?"), cardAt(8, undefined, "waits for a person's approval: Import\nMerge one?")];
    expect(shown(unnamed, asking(1, [one])).map(([seq, open]) => [seq, open])).toEqual([[5, false], [8, true]]);
  });
});
