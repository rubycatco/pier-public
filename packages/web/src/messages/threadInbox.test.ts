import { describe, expect, it } from "vitest";

import type { InboxEntry } from "@pier/shared/protocol";

import { filterActivityRows, groupActivityRows, listsUnreadThreads, unreadThreadRows, type ActivityFilter } from "../activityFeed.ts";
import { describeThreadsEntryMark, threadInboxBySeq, threadsEntryMark, threadsEntryUnread, threadUnreadByParent, unreadThreadEntries } from "./threadInbox.ts";

const UNREAD_THREADS: ActivityFilter = { kind: "thread", onlyAttention: true };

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
  thread("#general:3", 3, "2026-12-14T09:00:00.000Z"),
  thread("@keel:7", 1, "2026-12-14T09:20:00.000Z", { mentioned: true, needs_me: true }),
  thread("#dev:12", 2, "2026-12-14T09:10:00.000Z"),
  thread("#dev:15", 1, "2026-12-14T08:00:00.000Z", { mentioned: true }),
  // Read already, and the same thread twice across pages: neither may count twice.
  thread("#dev:20", 0, "2026-12-14T09:25:00.000Z"),
  thread("#general:3", 3, "2026-12-14T09:00:00.000Z"),
  // A channel's own unread is not a thread's.
  { ...thread("#general", 4, "2026-12-14T09:26:00.000Z"), conversation: { id: "c", kind: "channel", name: "general", target: "#general" } },
];

const docs = (count: number, capped = false) => ({ needs_me: count, needs_me_capped: capped });

describe("unread threads (T-655)", () => {
  it("lists each unread thread once, the latest reply first", () => {
    expect(unreadThreadEntries(entries).map((entry) => entry.conversation.target)).toEqual([
      "@keel:7",
      "#dev:12",
      "#general:3",
      "#dev:15",
    ]);
  });

  it("counts threads, not messages: a thread with three unread replies is one", () => {
    // The case behind inboxSummary.test.ts on the server: one thread with 3 unread behind 204 Tasks.
    const one = [thread("#general:9", 3, "2026-12-01T00:00:00.000Z", { mentioned: true })];
    expect(threadsEntryMark(one)).toEqual({ threads: 1, mentioned: true, docs: 0, capped: false });
    expect(threadsEntryMark([])).toBeUndefined();
  });

  it("marks each channel and direct conversation apart, leaving out the thread open now", () => {
    const marks = threadUnreadByParent(entries);
    expect(Object.fromEntries(marks)).toEqual({
      "#general": { threads: 1, mentioned: false },
      "@keel": { threads: 1, mentioned: true },
      "#dev": { threads: 2, mentioned: true },
    });
    const reading = threadUnreadByParent(entries, "#general:3");
    expect(reading.has("#general")).toBe(false);
    expect(threadsEntryMark(entries, "#general:3")).toEqual({ threads: 3, mentioned: true, docs: 0, capped: false });
    // A thread of an archived channel is addressed by id and belongs to no row.
    expect(threadUnreadByParent([thread("0b6f2b0e-0000-4000-8000-000000000000", 1, "2026-12-14T09:00:00.000Z")]).size).toBe(0);
  });

  it("counts the Docs with something for the reader in the Threads entry, each once, and turns red for them (T-2172)", () => {
    const quiet = [thread("#dev:12", 2, "2026-12-14T09:10:00.000Z")];
    const say = (mark = threadsEntryMark(quiet)!) => [threadsEntryUnread(mark), describeThreadsEntryMark(mark)];
    expect(say()).toEqual([{ count: 1, capped: false, mentioned: false }, "1 thread has new replies"]);
    expect(say(threadsEntryMark(quiet, undefined, docs(0)))).toEqual(say());
    expect(say(threadsEntryMark(quiet, undefined, docs(2)))).toEqual([{ count: 3, capped: false, mentioned: true }, "1 thread has new replies, 2 Docs have something for you"]);
    expect(say(threadsEntryMark([], undefined, docs(1)))).toEqual([{ count: 1, capped: false, mentioned: true }, "1 Doc has something for you"]);
    expect(say(threadsEntryMark(undefined, undefined, docs(99, true)))).toEqual([{ count: 99, capped: true, mentioned: true }, "99 or more Docs have something for you"]);
  });

  it("finds the unread threads under one channel by message number", () => {
    const dev = threadInboxBySeq(entries, "#dev");
    expect([...dev.keys()].toSorted()).toEqual([12, 15]);
    expect(threadInboxBySeq(entries, undefined).size).toBe(0);
  });

  it("gives Activity one row per unread thread, newest reply first, with nothing pinned above", () => {
    expect(listsUnreadThreads(UNREAD_THREADS)).toBe(true);
    expect(listsUnreadThreads({ kind: "thread", onlyAttention: false })).toBe(false);
    expect(listsUnreadThreads({ kind: "all", onlyAttention: true })).toBe(false);

    const rows = unreadThreadRows(entries, { myHandle: "ada", timeZone: "UTC" });
    expect(rows.every((row) => row.group === undefined)).toBe(true);
    const groups = groupActivityRows(filterActivityRows(rows, UNREAD_THREADS), new Date("2026-12-14T10:00:00.000Z"), "UTC");
    expect(groups.map((group) => group.key)).not.toContain("requests");
    expect(groups.flatMap((group) => group.rows.map((row) => row.target))).toEqual(["@keel:7", "#dev:12", "#general:3", "#dev:15"]);
  });

  it("drops a thread as soon as it is read, even the one open beside the list", () => {
    const before = unreadThreadRows(entries, { myHandle: "ada" }).map((row) => row.target);
    const afterReading = entries.map((entry) => entry.conversation.target === "#dev:12" ? { ...entry, unread: 0 } : entry);
    const after = unreadThreadRows(afterReading, { myHandle: "ada" }).map((row) => row.target);
    expect(before).toContain("#dev:12");
    expect(after).toEqual(["@keel:7", "#general:3", "#dev:15"]);
  });
});
