import { describe, expect, it } from "vitest";

import type { InboxEntry, TaskDto, TaskReportDto } from "@pier/shared/protocol";

import { describeActivityRow, filterActivityRows, unreadThreadRows, withReadReports, type ActivityFilter } from "../activityFeed.ts";
import { withoutReopened } from "./threadPreviews.ts";
import { keepRead, readThrough, reportSentence, reportsToShow, reportStillHolds, withoutReopenedReports, type KnownTasks } from "./taskReports.ts";

const UNREAD_THREADS: ActivityFilter = { kind: "thread", onlyAttention: true };
const done = (seq: number): TaskReportDto => ({ seq, task_ref: `T-${seq}`, status: "done", text: `Part ${seq} is in.` });
const waits = (seq: number): TaskReportDto => ({ seq, task_ref: `T-${seq}`, status: "waiting", waiting_on: "approval", text: "May I deploy?" });
const entryOf = (unread: number, reports?: readonly TaskReportDto[], id = "thread-1"): InboxEntry => ({
  conversation: { id, kind: "thread", name: null, target: `#general:${id.slice(7)}` },
  unread, unread_capped: false, mentioned: false, last_chat_at: "2026-12-17T10:00:00.000Z", topic: "Header height",
  last_message: { sender_handle: "keel", kind: "projection", text: "T-4 is done: Header" },
  ...(reports === undefined ? {} : { task_reports: reports }),
});

describe("Task reports read where they are seen (T-1051)", () => {
  it("says how a Task stands before what was written", () => {
    expect(reportSentence(done(4))).toBe("T-4 is done: Part 4 is in.");
    expect(reportSentence(waits(5))).toBe("T-5 waits for your approval: May I deploy?");
    expect(reportSentence({ seq: 6, task_ref: "T-6", status: "waiting", waiting_on: "answer", text: "" })).toBe("T-6 waits for your answer");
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

  it("tells whether a report kept on screen still holds: an ending while ended, a question while it is still asked", () => {
    const tasks = new Map<string, Pick<TaskDto, "status" | "waiting_on">>([
      ["T-4", { status: "done", waiting_on: null }],
      ["T-5", { status: "waiting", waiting_on: "approval" }],
    ]);
    expect(reportStillHolds(done(4), tasks)).toBe(true);
    expect(reportStillHolds(waits(5), tasks)).toBe(true);
    // Approved (at work again), or now asking something else: the request is dealt with.
    expect(reportStillHolds(waits(5), new Map([["T-5", { status: "in_progress", waiting_on: null }]]))).toBe(false);
    expect(reportStillHolds(waits(5), new Map([["T-5", { status: "waiting", waiting_on: "answer" }]]))).toBe(false);
    expect(reportStillHolds(done(4), new Map([["T-4", { status: "todo", waiting_on: null }]]))).toBe(false);
    // One the page knows nothing of stays.
    expect(reportStillHolds(waits(5), new Map())).toBe(true);
  });

  it("drops an ending whose Task is at work again, and only that one", () => {
    const entry = entryOf(2, [done(2), done(3)]);
    const read = new Map([["thread-1", keepRead(undefined, entry, 3)]]);
    const reopened: KnownTasks = new Map([["T-3", { status: "in_progress" }], ["T-2", { status: "done" }]]);
    expect(withoutReopenedReports(read, reopened).get("thread-1")?.reports).toEqual([done(2)]);
    expect(withoutReopenedReports(read, new Map([["T-3", { status: "in_progress" }], ["T-2", { status: "todo" }]])).size).toBe(0);
    // One the page knows nothing of stays.
    expect(withoutReopenedReports(read, new Map())).toEqual(read);

    const preview = { stamp: "2|", replies: [{ sender_handle: "keel", text: "On it." }], report: done(3) };
    expect(withoutReopened(preview, reopened)).toEqual({ ...preview, report: undefined });
    expect(withoutReopened(preview, new Map([["T-3", { status: "done" }]]))).toBe(preview);
    expect(withoutReopened(undefined, reopened)).toBeUndefined();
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
