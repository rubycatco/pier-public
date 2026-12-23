import { describe, expect, it } from "vitest";

import { loadedThreads, pageThreads, MAX_PREVIEW_BATCH, THREADS_LISTED_CAP, previewBatches, previewLines, previewStamp, sharedBranch, type CachedPreview } from "./threadPreviews.ts";

const listedOf = (entries: readonly [number, number, string | null][]) =>
  new Map(entries.map(([seq, chat, at]) => [seq, { replies: chat, chat_replies: chat, last_reply_at: at }]));
const ended = { seq: 5, task_ref: "T-9", status: "done", text: "44px on phones." } as const;
const loaded = (...seqs: number[]) => seqs.map((conv_seq) => ({ conv_seq }));

describe("reply previews (T-655)", () => {
  it("uses the page preview immediately and fetches only when the live thread is newer", () => {
    const last = { sender_handle: "ada", text: "The screenshot looks good." };
    const thread = { seq: 2, target: "#general:2", replies: 5, chat_replies: 4, last_reply_at: "2026-12-18T12:00:00Z" };
    const summaries = [{ ...thread, latest_replies: [last], latest_report: ended }];
    for (const replies of [undefined, 4, 5, 6]) {
      const { listed, previews } = pageThreads(summaries, replies === undefined ? null : { threads: [{ ...thread, replies }] });
      expect(listed.get(2)?.replies).toBe(Math.max(5, replies ?? 0));
      expect(previews.get(2)).toMatchObject({ replies: [last], report: ended });
      expect(previewBatches(listed, previews)).toEqual(replies === 6 ? [[2]] : []);
    }
  });

  it("fetches only loaded threads with replies whose preview is missing or out of date, newest first", () => {
    const listed = listedOf([
      [40, 3, "2026-12-14T09:00:00.000Z"],
      [30, 0, null], // nothing in it
      [20, 2, "2026-12-14T08:00:00.000Z"],
      [10, 5, "2026-12-14T07:00:00.000Z"], // not loaded
    ]);
    const cache = new Map<number, CachedPreview>([[20, { stamp: previewStamp(listed.get(20)!), replies: [] }]]);
    expect(previewBatches(loadedThreads(listed, loaded(20, 30, 40, 41)), cache)).toEqual([[40]]);

    // A message elsewhere changes nothing here: nothing to fetch again.
    const filled = new Map(cache).set(40, { stamp: previewStamp(listed.get(40)!), replies: [] });
    expect(previewBatches(loadedThreads(listed, loaded(20, 30, 40, 41)), filled)).toEqual([]);

    // A new reply in the older thread: that thread alone.
    const later = new Map(listed).set(20, { replies: 3, chat_replies: 3, last_reply_at: "2026-12-14T09:30:00.000Z" });
    expect(previewBatches(loadedThreads(later, loaded(20, 30, 40, 41)), filled)).toEqual([[20]]);
    // Scrolling back loads #10: it is fetched then.
    expect(previewBatches(loadedThreads(later, loaded(10, 20, 30, 40)), filled)).toEqual([[20, 10]]);
    // Already on its way: not asked twice.
    expect(previewBatches(loadedThreads(later, loaded(20)), filled, new Set([`20|${previewStamp(later.get(20)!)}`]))).toEqual([]);
  });

  it("fetches a preview again when a Task reports, with replies in the thread or without (T-1051)", () => {
    const at = "2026-12-14T09:00:00.000Z";
    const before = new Map([[40, { replies: 3, chat_replies: 3, last_reply_at: at }], [30, { replies: 1, chat_replies: 0, last_reply_at: null }]]);
    expect(previewBatches(before, new Map())).toEqual([[40, 30]]);
    const cache = new Map<number, CachedPreview>([...before].map(([seq, thread]) => [seq, { stamp: previewStamp(thread), replies: [] }]));
    expect(previewBatches(before, cache)).toEqual([]);
    // Only the count of all entries tells that a Task ended: no reply came, so the last reply's time is the same.
    const after = new Map([[40, { replies: 4, chat_replies: 3, last_reply_at: at }], [30, { replies: 2, chat_replies: 0, last_reply_at: null }]]);
    expect(previewBatches(after, cache)).toEqual([[40, 30]]);
  });

  it("previews a loaded thread older than the threads list's cap from its message's own counts", () => {
    // /threads lists the 500 threads under messages 1000 to 1499.
    const listed = listedOf(Array.from({ length: THREADS_LISTED_CAP }, (_, i): [number, number, string] => [1000 + i, 2, "2026-12-14T09:00:00.000Z"]));
    const messages = [
      { conv_seq: 3, thread_replies: 4, thread_chat_replies: 2 }, // older than any thread listed
      { conv_seq: 4, thread_replies: 3, thread_chat_replies: 0 }, // Task updates only
      { conv_seq: 5 }, // no thread
      { conv_seq: 1000 },
    ];
    const threads = loadedThreads(listed, messages);
    expect([...threads.keys()]).toEqual([3, 4, 1000]);
    expect(previewBatches(threads, new Map())).toEqual([[1000, 4, 3]]);
    // A list short of the cap has every thread (a missing one is new, or not loaded yet): the messages' counts are not used.
    expect([...loadedThreads(listedOf([[1000, 2, null]]), messages).keys()]).toEqual([1000]);
    expect(loadedThreads(new Map(), messages).size).toBe(0);
    // Its count changes when a reply comes: fetched again then.
    const cache = new Map<number, CachedPreview>([[3, { stamp: previewStamp(threads.get(3)!), replies: [] }]]);
    const replied = loadedThreads(listed, [{ conv_seq: 3, thread_replies: 5, thread_chat_replies: 3 }]);
    expect(previewBatches(replied, cache)).toEqual([[3]]);
  });

  it("asks for at most 50 threads at a time", () => {
    const listed = listedOf(Array.from({ length: 120 }, (_, i): [number, number, string] => [i + 1, 1, "2026-12-14T09:00:00.000Z"]));
    const batches = previewBatches(listed, new Map());
    expect(batches.map((batch) => batch.length)).toEqual([MAX_PREVIEW_BATCH, MAX_PREVIEW_BATCH, 20]);
    expect(batches[0]![0]).toBe(120);
  });

  it("shows the last reply of a read thread, and the last three with what is left of an unread one", () => {
    const preview: CachedPreview = {
      stamp: "x",
      replies: [
        { sender_handle: "keel", text: "one" },
        { sender_handle: "ada", text: "two" },
        { sender_handle: "keel", text: "three" },
      ],
    };
    expect(previewLines(preview, { unread: false, chatReplies: 12 })).toEqual({ lines: [{ sender_handle: "keel", text: "three" }], more: 0, reports: [] });
    expect(previewLines(preview, { unread: true, chatReplies: 12 })).toEqual({ lines: preview.replies, more: 9, reports: [] });
    expect(previewLines(preview, { unread: true, chatReplies: 3 }).more).toBe(0);
    expect(previewLines(undefined, { unread: true, chatReplies: 3 })).toEqual({ lines: [], more: 0, reports: [] });
    expect(previewLines({ stamp: "x", replies: [] }, { unread: false, chatReplies: 0 })).toEqual({ lines: [], more: 0, reports: [] });
  });

  it("shows how a Task ended after the last reply, in place of it once read and beside the replies before (T-1051)", () => {
    const replies = [{ sender_handle: "keel", text: "one" }, { sender_handle: "ada", text: "two" }];
    const preview: CachedPreview = { stamp: "x", replies, report: ended };
    expect(previewLines(preview, { unread: false, chatReplies: 2 })).toEqual({ lines: [], more: 0, reports: [ended] });
    // A reply is unread too: the replies and their count stay as they are without it.
    expect(previewLines(preview, { unread: true, chatReplies: 6 })).toEqual({ lines: replies, more: 4, reports: [ended] });
    // Only reports are unread: those, whatever was said before.
    const other = { ...ended, seq: 4, task_ref: "T-8" };
    expect(previewLines(preview, { unread: true, chatReplies: 6, reports: [other, ended] })).toEqual({ lines: [], more: 0, reports: [other, ended] });
  });
});

describe("sharing a branch with one active Task", () => {
  const task = { ref: "T-19", assignee: "ada", status: "in_progress" } as const;
  const reply = { sender_handle: "ada", text: "On it in T-19." };
  const preview = { lines: [reply], more: 0, reports: [] };

  it("folds only an acknowledgement, preserving extra text and clipped previews", () => {
    const branch = (text: string) => sharedBranch(task, { ...preview, lines: [{ ...reply, text }] });
    expect(branch(reply.text)).toBe("brief");
    expect(branch("接了，见 T-19。")).toBe("brief");
    expect(branch("On it in T-19. I’ll check after release.")).toBe("preview");
    expect(branch("On it in T-19.…")).toBe("preview");
    for (const text of ["On it.", "T-190", "T-19 and T-20", "XT-19"]) expect(branch(text)).toBeUndefined();
  });

  it("leaves reports, other people and other Tasks separate", () => {
    expect(sharedBranch(undefined, preview)).toBeUndefined();
    expect(sharedBranch({ ...task, assignee: "bea" }, preview)).toBeUndefined();
    for (const status of ["todo", "waiting", "done", "canceled"] as const)
      expect(sharedBranch({ ...task, status }, preview)).toBeUndefined();
    expect(sharedBranch(task, { ...preview, more: 1 })).toBeUndefined();
    expect(sharedBranch(task, { ...preview, lines: [reply, reply] })).toBeUndefined();
    expect(sharedBranch(task, { ...preview, reports: [ended] })).toBeUndefined();
  });
});
