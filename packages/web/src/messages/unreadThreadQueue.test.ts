import { describe, expect, it } from "vitest";

import type { InboxEntry } from "@pier/shared/protocol";

import { docsForMe } from "../docs/docsForMe.ts";
import { hashForTarget, threadOf } from "../routes.ts";
import { needsMeSeqOf, unreadThreadHref } from "./threadInbox.ts";

import {
  describeUnreadThread,
  isUnreadThread,
  readThroughStep,
  summarizeUnreadThreads,
  unreadThreadQueue,
} from "./unreadThreadQueue.ts";
import { unreadEverywhere } from "./unreadEverywhere.ts";

function thread(target: string, unread: number, at: string, extra: Partial<InboxEntry> = {}): InboxEntry {
  return {
    conversation: { id: `id-${target}`, kind: "thread", name: null, target },
    unread,
    unread_capped: false,
    mentioned: false,
    last_chat_at: at,
    ...extra,
  };
}

const entries: InboxEntry[] = [
  thread("#general:3", 2, "2026-12-18T09:00:00.000Z", {
    topic: "What is left  before\nthe release?",
    last_message: { sender_handle: "keel", kind: "chat", text: "Both are green now." },
  }),
  thread("#general:5", 1, "2026-12-18T09:30:00.000Z", { topic: "Why did the backup take 40 minutes?" }),
  thread("#general:4", 2, "2026-12-18T09:10:00.000Z", { mentioned: true, topic: "顶栏在手机上留白有点多" }),
  thread("#general:8", 99, "2026-12-18T08:00:00.000Z", { unread_capped: true, mentioned: true }),
  // Read already, another channel's, and a direct conversation's: none is #general's to read.
  thread("#general:6", 0, "2026-12-18T09:40:00.000Z"),
  thread("#design:2", 2, "2026-12-18T09:50:00.000Z"),
  thread("@keel:7", 1, "2026-12-18T09:20:00.000Z"),
];

const seqs = (queue: readonly { seq: number }[]) => queue.map((each) => each.seq);
const targets = (queue: readonly { target: string }[]) => queue.map((each) => each.target);

describe("every unread thread as one queue, for a thread opened from the Threads page (T-1213)", () => {
  it("takes every channel and direct conversation, the mentioned first, then the latest reply, and leaves out the open one", () => {
    expect(targets(unreadEverywhere(entries, []))).toEqual(["#general:4", "#general:8", "#design:2", "#general:5", "@keel:7", "#general:3"]);
    expect(targets(unreadEverywhere(entries, [], "#general:4"))).toEqual(["#general:8", "#design:2", "#general:5", "@keel:7", "#general:3"]);
    expect(unreadEverywhere(undefined, [])).toEqual([]);
  });

  it("opens the next one where its row on the Threads page does: at the message that needs the reader", () => {
    const mentioning = thread("#design:9", 12, "2026-12-18T10:00:00.000Z", {
      mentioned: true,
      needs_me: true,
      needs_me_message: { sender_handle: "marlow", kind: "chat", text: "@ada see above", seq: 11, created_at: "2026-12-18T10:00:00.000Z" },
    });
    const [next, after] = unreadEverywhere([...entries, mentioning], []).filter((item) => item.kind === "thread");
    expect(next).toMatchObject({ target: "#design:9", needsMeSeq: 11 });
    expect(unreadThreadHref(next!.target, next!.needsMeSeq)).toBe(`${hashForTarget("#design:9")}?m=11`);
    // A mention already read leaves nothing to open at.
    expect(after).toMatchObject({ target: "#general:4", needsMeSeq: undefined });
    expect(unreadThreadHref(after!.target, after!.needsMeSeq)).toBe(hashForTarget("#general:4"));
    expect(needsMeSeqOf({ needs_me: false, needs_me_message: mentioning.needs_me_message })).toBeUndefined();
  });
});

const doc = (ref: string, at: string, forMe: boolean): InboxEntry => ({
  ...thread(ref, 1, "2026-12-18T11:00:00.000Z"),
  conversation: { id: `id-${ref}`, kind: "doc", name: null, target: ref },
  needs_me: true,
  needs_me_message: { sender_handle: "keel", kind: "chat", text: "@ada which one?", seq: 7, created_at: at },
  doc: {
    title: "Release plan", status: "working", version: 2, open_comments: 1, needs_me: forMe,
    ...(forMe ? { for_me: { number: 12, author: "keel", text: "Only on staging.", count: 2 } } : {}),
  },
});

describe("the Docs with something for the reader in that queue (T-2172)", () => {
  // Between the two threads that mention the reader, by what is for them and not by what the Doc saw last.
  const docs = docsForMe([doc("D-1", "2026-12-18T09:05:00.000Z", true), doc("D-2", "2026-12-18T07:00:00.000Z", false)]);

  it("puts them among the threads that mention the reader, by when that was said, and leaves out the one open", () => {
    expect(targets(unreadEverywhere(entries, docs))).toEqual(["#general:4", "D-1", "#general:8", "D-2", "#design:2", "#general:5", "@keel:7", "#general:3"]);
    expect(targets(unreadEverywhere(entries, docs, "D-1"))).not.toContain("D-1");
  });

  it("names one by its title and what is for the reader in it", () => {
    expect(docs.map(describeUnreadThread)).toEqual(["D-1, 2 new, for you: Release plan", "D-2, 1 new, mentions you: Release plan"]);
  });
});

describe("a channel's unread threads as a queue (T-1193)", () => {
  it("puts the threads that mention the reader first, then the latest reply first", () => {
    expect(seqs(unreadThreadQueue(entries, "#general"))).toEqual([4, 8, 5, 3]);
    expect(seqs(unreadThreadQueue(entries, "@keel"))).toEqual([7]);
    expect(unreadThreadQueue(entries, "#ops")).toEqual([]);
    expect(unreadThreadQueue(undefined, "#general")).toEqual([]);
    expect(unreadThreadQueue(entries, undefined)).toEqual([]);
  });

  it("leaves out the thread open now and says each one in a line", () => {
    const queue = unreadThreadQueue(entries, "#general", 4);
    expect(seqs(queue)).toEqual([8, 5, 3]);
    expect(queue[2]).toEqual({
      kind: "thread",
      seq: 3,
      target: "#general:3",
      topic: "What is left before the release?",
      latest: { sender: "keel", text: "Both are green now." },
      unread: 2,
      capped: false,
      mentioned: false,
      needsMeSeq: undefined,
      lastChatAt: "2026-12-18T09:00:00.000Z",
    });
    expect(queue[0]?.topic).toBeUndefined();
    expect(queue[0]?.latest).toBeUndefined();
  });

  it("tells a screen reader how many there are and whether one needs the reader", () => {
    expect(summarizeUnreadThreads(unreadThreadQueue(entries, "#general"), "#general")).toEqual({
      count: 4,
      mentioned: true,
      label: "4 unread threads in #general, 2 mention you",
    });
    expect(summarizeUnreadThreads(unreadThreadQueue(entries, "#general", 8), "#general")?.label).toBe(
      "3 unread threads in #general, 1 mentions you",
    );
    expect(summarizeUnreadThreads(unreadThreadQueue(entries, "@keel"), "@keel")).toEqual({
      count: 1,
      mentioned: false,
      label: "1 unread thread in @keel",
    });
    expect(summarizeUnreadThreads([], "#general")).toBeUndefined();
  });

  it("names each row by where it is, what is new and what it is about", () => {
    const [mentioning, capped, , plain] = unreadThreadQueue(entries, "#general");
    expect(describeUnreadThread(mentioning!)).toBe("#general:4, 2 new, mentions you: 顶栏在手机上留白有点多");
    expect(describeUnreadThread(capped!)).toBe("#general:8, 99+ new, mentions you");
    expect(describeUnreadThread(plain!)).toBe("#general:3, 2 new: What is left before the release?");
  });

  it("offers the next unread thread at the foot of one opened unread once it is read, and says when it was the last", () => {
    const others = unreadThreadQueue(entries, "#general", 4);
    const read = { wasUnread: true, isUnread: false };
    expect(readThroughStep(others, read)).toEqual({ kind: "next", next: others[0], left: 3 });
    expect(readThroughStep([], read)).toEqual({ kind: "done" });
    // Its newest messages not seen yet, or not known yet: neither "next" nor "done" (T-1193:10).
    expect(readThroughStep(others, { wasUnread: true, isUnread: true })).toBeUndefined();
    expect(readThroughStep([], { wasUnread: true, isUnread: true })).toBeUndefined();
    expect(readThroughStep([], { wasUnread: true, isUnread: undefined })).toBeUndefined();
    // A thread opened to look something up offers nothing, however many others are unread.
    expect(readThroughStep(others, { wasUnread: false, isUnread: false })).toBeUndefined();
    expect(readThroughStep([], { wasUnread: false, isUnread: false })).toBeUndefined();
  });

  it("reads through the queue to its end, the order kept as threads are read", () => {
    let inbox = entries;
    let open = unreadThreadQueue(inbox, "#general")[0]!.seq;
    const read: number[] = [];
    for (;;) {
      read.push(open);
      const target = `#general:${open}`;
      // Nothing is offered until the server's list drops the open thread, as it does once its newest is seen.
      expect(readThroughStep(unreadThreadQueue(inbox, "#general", open), { wasUnread: true, isUnread: isUnreadThread(inbox, `id-${target}`) })).toBeUndefined();
      inbox = inbox.filter((entry) => entry.conversation.target !== target);
      const step = readThroughStep(unreadThreadQueue(inbox, "#general", open), { wasUnread: true, isUnread: isUnreadThread(inbox, `id-${target}`) });
      if (step?.kind !== "next") {
        expect(step).toEqual({ kind: "done" });
        break;
      }
      open = threadOf(step.next.target)!.seq;
    }
    expect(read).toEqual([4, 8, 5, 3]);
  });

  it("knows whether a thread is unread by its conversation, and that it cannot tell before both are known", () => {
    expect(isUnreadThread(entries, "id-#general:5")).toBe(true);
    expect(isUnreadThread(entries, "id-#general:6")).toBe(false);
    expect(isUnreadThread(entries, "id-#general:99")).toBe(false);
    // An immutable link names the parent by id: the thread's own id still finds it (Codex on f643648).
    expect(isUnreadThread(entries, "#general:5")).toBe(false);
    expect(isUnreadThread(undefined, "id-#general:5")).toBeUndefined();
    expect(isUnreadThread(entries, undefined)).toBeUndefined();
  });
});
