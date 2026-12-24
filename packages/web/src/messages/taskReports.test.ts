import { describe, expect, it } from "vitest";

import type { InboxEntry, TaskAskDto, TaskDto, TaskReportDto } from "@pier/shared/protocol";

import { describeActivityRow, filterActivityRows, unreadThreadRows, withReadReports, type ActivityFilter } from "../activityFeed.ts";
import { keepRead, readThrough, reportSentence, reportsNow, reportsToShow, withoutReopenedReports, type KnownTasks } from "./taskReports.ts";

const UNREAD_THREADS: ActivityFilter = { kind: "thread", onlyAttention: true };
const done = (seq: number): TaskReportDto => ({ seq, task_ref: `T-${seq}`, status: "done", text: `Part ${seq} is in.` });
const waits = (seq: number): TaskReportDto => ({ seq, task_ref: `T-${seq}`, status: "waiting", waiting_on: "approval", text: "May I deploy?" });
const entryOf = (unread: number, reports?: readonly TaskReportDto[], id = "thread-1"): InboxEntry => ({
  conversation: { id, kind: "thread", name: null, target: `#general:${id.slice(7)}` },
  unread, unread_capped: false, mentioned: false, last_chat_at: "2026-12-17T10:00:00.000Z", topic: "Header height",
  last_message: { sender_handle: "keel", kind: "projection", text: "T-4 is done: Header" },
  ...(reports === undefined ? {} : { task_reports: reports }),
});

/** T-4 and T-5 as they stand. */
const tasksOf = (four: Pick<TaskDto, "status" | "waiting_on">, five: Pick<TaskDto, "status" | "waiting_on">) =>
  new Map([["T-4", four], ["T-5", five]].map(([ref, task]) => [ref as string, { title: "Deploy", waiting_note: "May I deploy?", ...(task as typeof four) }]));
/** One of the things T-3 reported it asks, what it asks now, and T-3 asking that. */
const asked = (seq: number, text: string, on: "answer" | "approval" = "approval"): TaskReportDto => ({ seq, task_ref: "T-3", status: "waiting", waiting_on: on, text });
const ask = (waiting_event_id: string, waiting_note: string | null, over: Partial<TaskAskDto> = {}) => ({ waiting_event_id, waiting_note, waiting_on: "approval", waiting_for_kind: "human", ...over }) as TaskAskDto;
const asking = (...asks: readonly TaskAskDto[]) => new Map([["T-3", { status: "waiting", title: "Ship the importer", ...asks.at(-1)!, asks } as const]]);

describe("Task reports read where they are seen (T-1051)", () => {
  it("says how a Task stands before what was written", () => {
    expect(reportSentence(done(4))).toBe("T-4 is done: Part 4 is in.");
    const question: TaskReportDto = { seq: 6, task_ref: "T-6", status: "waiting", waiting_on: "answer", text: "" };
    expect(reportSentence(waits(5))).toBe("T-5 waits for approval: May I deploy?");
    expect(reportSentence(waits(5), true)).toBe("T-5 waits for your approval: May I deploy?");
    expect(reportSentence(question)).toBe("T-6 waits for an answer");
    expect(reportSentence(question, true)).toBe("T-6 waits for your answer");
    expect(reportSentence({ seq: 7, task_ref: "T-7", status: "canceled", text: "Not needed." })).toBe("T-7 was canceled: Not needed.");
  });

  it("reads through the last one seen with none unseen before it, and never past one that waits", () => {
    const reports = [done(2), done(3), done(4)];
    expect(readThrough(reports, new Set([2, 3, 4]))).toBe(4);
    expect(readThrough(reports, new Set([2, 4]))).toBe(2);
    expect(readThrough(reports, new Set([3, 4]))).toBeUndefined();
    expect(readThrough([done(2), waits(3), done(4)], new Set([2, 3, 4]))).toBe(2);
    expect(readThrough([waits(2), done(3)], new Set([2, 3]))).toBeUndefined();
    expect(readThrough([], new Set([1]))).toBeUndefined();
  });

  it("keeps what was read while the next ones follow, and steps aside for a reply", () => {
    const first = entryOf(4, [done(2), done(3), done(4)]);
    const read = keepRead(undefined, first, 4);
    expect(reportsToShow(first, read)).toEqual([done(2), done(3), done(4)]);
    const second = entryOf(1, [done(5)]);
    expect(reportsToShow(second, read)).toEqual([done(2), done(3), done(4), done(5)]);
    expect(reportsToShow(undefined, keepRead(read, second, 5))).toEqual([done(2), done(3), done(4), done(5)]);
    expect(reportsToShow(entryOf(1), read)).toEqual([]);
  });

  it("keeps a report on screen while it holds: an ending while ended, a question while it is still asked", () => {
    const both = [done(4), waits(5)];
    const ended = { status: "done", waiting_on: null } as const;
    expect(reportsNow(both, tasksOf(ended, { status: "waiting", waiting_on: "approval" }))).toEqual(both);
    // Approved (at work again), or now asking something else: the request is dealt with.
    expect(reportsNow(both, tasksOf(ended, { status: "in_progress", waiting_on: null }))).toEqual([done(4)]);
    expect(reportsNow(both, tasksOf(ended, { status: "waiting", waiting_on: "answer" }))).toEqual([done(4)]);
    expect(reportsNow(both, tasksOf({ status: "todo", waiting_on: null }, { status: "waiting", waiting_on: "approval" }))).toEqual([waits(5)]);
    // One the page knows nothing of stays.
    expect(reportsNow(both, new Map())).toEqual(both);
  });

  it("tells one report for each thing a Task still asks, whichever was answered (T-1155)", () => {
    const both = [asked(2, "Merge #81?"), asked(3, "Merge #82?")];
    expect(reportsNow(both, asking(ask("a", "Merge #81?"), ask("b", "TL;DR: Merge **#82**?")))).toEqual(both);
    expect(reportsNow(both, asking(ask("b", "Merge #82?")))).toEqual([both[1]]);
    expect(reportsNow(both, asking(ask("a", "Merge #81?")))).toEqual([both[0]]);
    // By all its words: #83 also begins #831. One asked without words says the Task's title.
    const pair = [asked(2, "Merge #831"), asked(3, "Merge #83")];
    expect(reportsNow(pair, asking(ask("a", "Merge #831")))).toEqual([pair[0]]);
    expect(reportsNow(pair, asking(ask("b", "Merge #83")))).toEqual([pair[1]]);
    const untitled = [asked(2, "Ship the importer"), pair[1]!];
    expect(reportsNow(untitled, asking(ask("a", null)))).toEqual([untitled[0]]);
    expect(reportsNow([pair[1]!], asking(ask("a", null)))).toEqual([asked(3, "Ship the importer")]);
    const long = `Merge #831${" and all that goes with it".repeat(8)}`;
    const cut = asked(2, `${long.slice(0, 119).trimEnd()}…`);
    expect(reportsNow([cut, asked(3, "Merge #831")], asking(ask("a", long)))).toEqual([cut]);
    // What an agent is asked was never reported here, nor does it keep a report.
    expect(reportsNow(both, asking(ask("a", "Merge #81?"), ask("c", "Merge #82?", { waiting_for_kind: "agent" })))).toEqual([both[0]]);
    // None has the words of what is asked now, or all have the same: as many as are asked, saying what is asked.
    expect(reportsNow(both, asking(ask("d", "Merge #83?")))).toEqual([asked(3, "Merge #83?")]);
    expect(reportsNow([asked(2, "Merge it?"), asked(3, "Merge it?")], asking(ask("a", "Merge it?")))).toEqual([asked(3, "Merge it?")]);
    expect(reportsNow([asked(2, "Which port?", "answer"), both[1]!], asking(ask("e", "Which port?", { waiting_on: "answer" })))).toEqual([asked(2, "Which port?", "answer")]);
  });

  it("drops an ending whose Task is at work again, and only that one", () => {
    const entry = entryOf(2, [done(2), done(3)]);
    const read = new Map([["thread-1", keepRead(undefined, entry, 3)]]);
    const reopened: KnownTasks = new Map([["T-3", { status: "in_progress" }], ["T-2", { status: "done" }]]);
    expect(withoutReopenedReports(read, reopened).get("thread-1")?.reports).toEqual([done(2)]);
    expect(withoutReopenedReports(read, new Map([["T-3", { status: "in_progress" }], ["T-2", { status: "todo" }]])).size).toBe(0);
    // One the page knows nothing of stays.
    expect(withoutReopenedReports(read, new Map())).toEqual(read);
  });

  it("keeps a thread read in Activity in its list, as read, until a reply makes it unread again", () => {
    const options = { myHandle: "ada", workingByConversationId: new Map<string, string>() };
    const unread = entryOf(1, [done(4)]);
    const other = entryOf(1, undefined, "thread-2");
    const read = new Map([["thread-1", keepRead(undefined, unread, 4)]]);

    const before = withReadReports([unread, other].map((entry) => describeActivityRow(entry, options)), new Map(), options);
    expect(before.map((row) => [row.id, row.highlighted, row.reports])).toEqual([["thread-1", true, [done(4)]], ["thread-2", true, undefined]]);

    // Activity still lists the read thread; the list of unread threads does not. Both show it, as read.
    for (const rows of [
      [entryOf(0), other].map((entry) => describeActivityRow(entry, options)),
      unreadThreadRows([other], { myHandle: "ada" }),
    ]) {
      const shown = filterActivityRows(withReadReports(rows, read, options), UNREAD_THREADS);
      const row = shown.find((each) => each.id === "thread-1");
      expect([shown.length, row?.highlighted, row?.unread, row?.reports]).toEqual([2, false, undefined, [done(4)]]);
    }

    const [replied] = withReadReports([describeActivityRow(entryOf(1), options)], read, options);
    expect([replied?.highlighted, replied?.reports, replied?.readHere]).toEqual([true, undefined, undefined]);
  });
});
