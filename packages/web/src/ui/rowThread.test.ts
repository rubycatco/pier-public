import { describe, expect, it } from "vitest";

import type { MessageDto, TaskDto } from "@pier/shared/protocol";

import { rowThread, sameRow, type ThreadControls } from "./rowThread.ts";

const message = { id: "m7", conv_seq: 7 } as MessageDto;

/** Controls as a conversation makes them again: every answer is a new object. */
const controls = (over: Partial<ThreadControls> = {}): ThreadControls => ({
  reportRefs: [],
  counts: () => ({ totalEntries: 2, chatReplies: 2 }),
  working: (seq) => ({ seq, target: `#dev:${seq}`, handles: ["keel"], runIds: new Map([["keel", "run-1"]]), inlineText: "@keel", label: "@keel is working" }),
  summary: () => ({ lastReplyAt: "2026-12-23T10:00:00Z", repliers: ["keel"], chatReplies: 2 }),
  open: undefined,
  href: (seq) => `#/c/dev:${seq}`,
  ...over,
});

const row = (over: Partial<ThreadControls> = {}, tasks: ReadonlyMap<string, TaskDto> = new Map()) => ({
  message,
  day: "UTC 2026-12-23",
  thread: rowThread(controls(over), message, tasks),
  originTasks: undefined as readonly TaskDto[] | undefined,
});

describe("sameRow", () => {
  it("is the same when the controls were made again and say the same of this thread", () => {
    expect(sameRow(row(), row())).toBe(true);
    // Another message's thread was opened.
    expect(sameRow(row(), row({ open: 8 }))).toBe(true);
  });

  it("is another once anything the row shows of its thread changes", () => {
    const before = row();
    expect(sameRow(before, row({ open: 7 }))).toBe(false);
    expect(sameRow(before, row({ counts: () => ({ totalEntries: 3, chatReplies: 3 }) }))).toBe(false);
    expect(sameRow(before, row({ working: () => undefined }))).toBe(false);
    expect(sameRow(before, row({ summary: () => ({ lastReplyAt: "2026-12-23T10:05:00Z", repliers: ["keel"], chatReplies: 2 }) }))).toBe(false);
    expect(sameRow(before, row({ href: () => undefined }))).toBe(false);
    expect(sameRow(before, row({ readOnly: true }))).toBe(false);
  });

  it("is another when the message, the day or a Task under it changes", () => {
    const before = row();
    expect(sameRow(before, { ...row(), message: { ...message } })).toBe(false);
    expect(sameRow(before, { ...row(), day: "UTC 2026-12-24" })).toBe(false);
    const task = { ref: "T-1", status: "todo" } as TaskDto;
    expect(sameRow({ ...row(), originTasks: [task] }, { ...row(), originTasks: [{ ...task }] })).toBe(true);
    expect(sameRow({ ...row(), originTasks: [task] }, { ...row(), originTasks: [{ ...task, status: "done" }] })).toBe(false);
  });
});

describe("rowThread", () => {
  it("leaves out the end of a Task that was reopened since", () => {
    const said = { preview: { stamp: "1", replies: [], report: { task_ref: "T-1", status: "done", seq: 3 } } } as never;
    const at = (status: string) => rowThread(controls({ summary: () => said }), message, new Map([["T-1", { ref: "T-1", status } as TaskDto]]));
    expect(at("done")?.summary?.preview?.report).toBeDefined();
    expect(at("in_progress")?.summary?.preview?.report).toBeUndefined();
  });

  it("copies the link that opens the thread unless another is given for it", () => {
    expect(rowThread(controls(), message, new Map())?.copyHref).toBe("#/c/dev:7");
    expect(rowThread(controls({ copyHref: () => "#/c/uuid:7" }), message, new Map())?.copyHref).toBe("#/c/uuid:7");
    expect(rowThread(undefined, message, new Map())).toBeUndefined();
  });
});
