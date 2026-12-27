import { describe, expect, it } from "vitest";

import { MAX_ORIGIN_MESSAGES_QUERIED, type InboxDocSummary, type InboxEntry, type InboxResponse, type RunDto, type TaskDto } from "@pier/shared/protocol";

import {
  allThreadsPage,
  describeThreadsPage,
  liveThreadsPage,
  originRequests,
  tasksOfThread,
  threadsForVisit,
  threadsPageQueue,
  type ThreadsPageNow,
} from "./threadsPage.ts";
import { docsForMe } from "../docs/docsForMe.ts";
import { hashForTarget } from "../routes.ts";
import { keepRead } from "./taskReports.ts";
import { oneLineTopic } from "./threadTopic.ts";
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

function docEntry(doc: Pick<InboxDocSummary, "needs_me" | "for_me" | "discussion">): InboxEntry {
  return {
    ...thread("D-4", 4, "2026-12-18T10:30:00.000Z"),
    conversation: { id: "id-D-4", kind: "doc", name: null, target: "D-4" },
    needs_me: true,
    needs_me_message: { sender_handle: "marlow", kind: "chat", text: "@ada which one?", seq: 7, created_at: "2026-12-18T10:00:00.000Z" },
    doc: { title: "Release plan", status: "working", version: 2, open_comments: 1, ...doc },
  };
}

function run(handle: string, conversationId: string, status: RunDto["status"] = "running"): RunDto {
  return {
    id: `run-${handle}`,
    agent_handle: handle,
    runner_id: "runner",
    runner_name: "mini",
    runtime: "claude",
    for_task: false,
    status,
    conversation: { id: conversationId, kind: "thread", name: null, target: "" },
    started_at: "2026-12-18T09:00:00.000Z",
    side_question: { available: true },
  };
}

const entries: InboxEntry[] = [
  thread("#research:2", 2, "2026-12-18T09:50:00.000Z", {
    topic: "https://example.com/blog/rethinking-agent-loops/ worth a read",
    last_message: { sender_handle: "juno", kind: "chat", text: "We already have most\nof that." },
  }),
  thread("#general:3", 2, "2026-12-18T09:40:00.000Z", {
    mentioned: true,
    needs_me: true,
    needs_me_message: { sender_handle: "marlow", kind: "chat", text: "@ada can you approve?", seq: 5, created_at: "2026-12-18T09:40:00.000Z" },
  }),
  thread("#general:2", 1, "2026-12-18T09:30:00.000Z", { topic: "Why did the backup take 40 minutes?" }),
  thread("#ops:2", 1, "2026-12-18T09:20:00.000Z", {
    task_reports: [{ seq: 4, task_ref: "T-1", status: "done", text: "Rotated on both runners." }],
    last_message: { sender_handle: "keel", kind: "projection", text: "T-1 is done" },
  }),
  // Read already, a channel itself, and a Task: none is an unread thread.
  thread("#general:6", 0, "2026-12-18T09:55:00.000Z"),
  { ...thread("#general", 3, "2026-12-18T09:58:00.000Z"), conversation: { id: "general", kind: "channel", name: "general", target: "#general" } },
  { ...thread("T-4", 3, "2026-12-18T09:58:00.000Z"), conversation: { id: "t4", kind: "task", name: null, target: "T-4" } },
];

const targets = (items: readonly { target: string }[]) => items.map((item) => item.target);
/** A page of `GET /api/inbox?include_read=true&kind=thread`. */
const page = (list: InboxEntry[], next: string | null = null) => ({ entries: list, next_before: next }) as InboxResponse;

/** `#ops` is private; the thread inbox does not say so, the channel list does. */
const now = (extra: Partial<ThreadsPageNow> = {}): ThreadsPageNow => ({ runs: [], privateChannels: new Set(["#ops"]), tasks: new Map(), ...extra });

const report = (seq: number, ref: string) => ({ seq, task_ref: ref, status: "done" as const, text: `${ref} is in.` });

function task(ref: string, status: TaskDto["status"], origin: string | null = null): TaskDto {
  return { ref, status, origin_message_id: origin } as TaskDto;
}

describe("the Threads page's list (T-1213)", () => {
  it("lists every unread thread, those that mention the reader first, then the latest reply, as a thread offers next", () => {
    const queue = threadsPageQueue(entries);
    expect(targets(queue)).toEqual(["#general:3", "#research:2", "#general:2", "#ops:2"]);
    expect(targets(queue)).toEqual(targets(unreadEverywhere(entries, [])));
    expect(threadsPageQueue(undefined)).toEqual([]);
  });

  it("says where each is, what it is about with links shortened, the newest reply, and who is at work in it", () => {
    const runs = [run("keel", "id-#general:2"), run("pele", "id-#general:2", "starting"), run("reef", "id-#general:2", "idle"), run("keel", "id-#general:2")];
    const [general3, research, general2, ops] = liveThreadsPage(threadsPageQueue(entries), now({ runs }));
    expect(research).toMatchObject({
      id: "id-#research:2",
      parent: "#research",
      seq: 2,
      topic: "example.com/blog/rethinking-agent-loops worth a read",
      latest: { sender: "juno", text: "We already have most of that." },
      unread: 2,
      mentioned: false,
      href: hashForTarget("#research:2"),
      working: [],
      place: { kind: "channel", name: "research" },
    });
    // The thread opens at the message that needs the reader.
    expect(general3).toMatchObject({ mentioned: true, href: `${hashForTarget("#general:3")}?m=5`, topic: undefined, latest: undefined });
    expect(general2?.working).toEqual(["keel", "pele"]);
    // Private by the channel list. A Task's report is its line, not "the newest reply".
    expect(ops).toMatchObject({
      place: { kind: "private", name: "ops" },
      latest: undefined,
      reports: [{ seq: 4, task_ref: "T-1", status: "done", text: "Rotated on both runners." }],
    });
    expect(ops?.entry).toBe(entries[3]);
  });

  it("names a thread kept from a direct conversation by who it is with, without a channel's sign", () => {
    // Read by the owner, who is not one of the two: it is addressed by the direct conversation's id.
    const DM_ID = "0b9d2c1e-1111-4222-8333-444455556666";
    const kept = [
      thread("@keel:7", 1, "2026-12-18T09:00:00.000Z"),
      { ...thread(`${DM_ID}:3`, 1, "2026-12-18T08:00:00.000Z"), conversation: { id: "id-dm", kind: "thread" as const, name: null, target: `${DM_ID}:3`, between: ["juno", "keel"] as const } },
    ];
    expect(liveThreadsPage(threadsPageQueue(kept), now()).map((row) => row.place)).toEqual([
      { kind: "direct", name: "@keel" },
      { kind: "direct", name: "@juno and @keel" },
    ]);
  });

  it("shows a thread read here as it stands now: who is at work in it, and no report of a Task at work again", () => {
    const opened = threadsForVisit([], threadsPageQueue(entries));
    // #ops:2's report is read where it is listed, and #general:2 too: both leave the inbox and stay, as read.
    const read = threadsForVisit(opened, threadsPageQueue(entries.filter((entry) => !["#ops:2", "#general:2"].includes(entry.conversation.target))));
    const runs = [run("keel", "id-#general:2")];
    const before = liveThreadsPage(read, now({ runs, tasks: new Map([["T-1", task("T-1", "done")]]) }));
    expect(before[3]).toMatchObject({ target: "#ops:2", readHere: true, reports: [{ task_ref: "T-1", status: "done" }] });
    expect(before[2]).toMatchObject({ target: "#general:2", readHere: true, working: ["keel"] });

    // T-1 is reopened and keel's Run ends: nothing new is said in either thread.
    const after = liveThreadsPage(read, now({ runs: [], tasks: new Map([["T-1", task("T-1", "todo")]]) }));
    expect(after[3]).toMatchObject({ target: "#ops:2", readHere: true, reports: undefined, latest: undefined });
    expect(after[2]?.working).toEqual([]);
    // An unread report stays as the thread inbox gives it: reading it is the reader's to do.
    expect(liveThreadsPage(opened, now({ tasks: new Map([["T-1", task("T-1", "todo")]]) }))[3]?.reports).toHaveLength(1);
  });

  it("stops asking on a thread read here once its request was answered or approved elsewhere, and asks while it waits", () => {
    const asking = thread("#ops:5", 1, "2026-12-18T09:00:00.000Z", {
      task_reports: [{ seq: 2, task_ref: "T-3", status: "waiting", waiting_on: "approval", text: "May I deploy build 41?" }],
    });
    // Approved on another device: the thread leaves the inbox and stays here, as read.
    const read = threadsForVisit(threadsForVisit([], threadsPageQueue([asking])), []);
    const waiting = { ...task("T-3", "waiting"), title: "Deploy", waiting_on: "approval" as const, waiting_note: "May I deploy build 41?" };
    expect(liveThreadsPage(read, now({ tasks: new Map([["T-3", waiting]]) }))[0]?.reports).toHaveLength(1);
    expect(liveThreadsPage(read, now({ tasks: new Map([["T-3", { ...task("T-3", "in_progress"), waiting_on: null }]]) }))[0]).toMatchObject({
      readHere: true,
      reports: undefined,
    });
  });

  it("keeps a report read on its row while the next ones come, as the thread inbox stops giving it", () => {
    const first = thread("#ops:7", 1, "2026-12-18T09:00:00.000Z", { task_reports: [report(2, "T-5")] });
    const opened = threadsForVisit([], threadsPageQueue([first]));
    // Seen for a second: read through it, and the thread leaves the inbox.
    const read = new Map([["id-#ops:7", keepRead(undefined, first, 2)]]);
    const done = new Map([["T-5", task("T-5", "done")], ["T-6", task("T-6", "done")]]);
    const kept = threadsForVisit(opened, []);
    expect(liveThreadsPage(kept, now({ read, tasks: done }))[0]?.reports?.map((each) => each.seq)).toEqual([2]);

    // T-6 reports in it next: the inbox gives that one only; the row shows both, the read one first.
    const second = thread("#ops:7", 1, "2026-12-18T09:05:00.000Z", { task_reports: [report(3, "T-6")] });
    const again = threadsForVisit(kept, threadsPageQueue([second]));
    expect(liveThreadsPage(again, now({ read, tasks: done }))[0]).toMatchObject({ unread: 1, reports: [report(2, "T-5"), report(3, "T-6")] });
    // A reply comes too: the row shows it as an unread thread, and the reports wait for the thread.
    const replied = threadsForVisit(again, threadsPageQueue([{ ...second, unread: 2, task_reports: undefined }]));
    expect(liveThreadsPage(replied, now({ read, tasks: done }))[0]?.reports).toBeUndefined();
    // T-5 reopened: what was read of it goes, as Activity drops it.
    expect(liveThreadsPage(again, now({ read, tasks: new Map([["T-5", task("T-5", "todo")]]) }))[0]?.reports).toEqual([report(3, "T-6")]);
  });

  it("asks for the Tasks made from every thread's message together, and lists a thread's own and reporting Tasks once each", () => {
    expect(originRequests(["m3", "m1", "m2", "m1"])).toEqual([["m1", "m2", "m3"]]);
    // The same requests whichever order the messages came in.
    expect(originRequests(["m2", "m3", "m1"])).toEqual(originRequests(["m1", "m2", "m3"]));
    const many = Array.from({ length: MAX_ORIGIN_MESSAGES_QUERIED + 1 }, (_, index) => `m${String(index).padStart(3, "0")}`);
    expect(originRequests(many).map((ids) => ids.length)).toEqual([MAX_ORIGIN_MESSAGES_QUERIED, 1]);
    expect(originRequests([])).toEqual([]);

    const made = task("T-2", "in_progress", "root-2");
    const reporting = task("T-1", "done");
    const known = { byOrigin: new Map([["root-2", [made]]]), byRef: new Map([["T-1", reporting], ["T-2", made]]) };
    const reports = [
      { seq: 4, task_ref: "t-2", status: "done" as const, text: "" },
      { seq: 5, task_ref: "T-1", status: "done" as const, text: "" },
      { seq: 6, task_ref: "T-9", status: "done" as const, text: "" },
    ];
    expect(tasksOfThread("root-2", reports, known)).toEqual([made, reporting]);
    expect(tasksOfThread(undefined, undefined, known)).toEqual([]);
  });

  it("shortens every web address in a topic to where it points", () => {
    expect(oneLineTopic("https://www.example.com/a/b/?")).toBe("example.com/a/b");
    expect(oneLineTopic("see if http://example.com/repo has\n\nthe  fix")).toBe("see if example.com/repo has the fix");
    expect(oneLineTopic("No links here")).toBe("No links here");
    expect(oneLineTopic("  \n ")).toBeUndefined();
    expect(oneLineTopic(undefined)).toBeUndefined();
  });

  it("keeps what was shown in its place during a visit: a thread read here stays, as read, and a newly unread one goes on top", () => {
    const opened = threadsForVisit([], threadsPageQueue(entries));
    expect(targets(opened)).toEqual(["#general:3", "#research:2", "#general:2", "#ops:2"]);
    expect(opened.some((item) => item.readHere)).toBe(false);

    // The mentioned thread is read: it leaves the inbox, but not the page.
    const afterRead = threadsForVisit(opened, threadsPageQueue(entries.filter((entry) => entry.conversation.target !== "#general:3")));
    expect(targets(afterRead)).toEqual(targets(opened));
    expect(afterRead[0]).toMatchObject({ target: "#general:3", readHere: true, unread: 0, mentioned: false, href: hashForTarget("#general:3") });
    expect(describeThreadsPage(afterRead)).toBe("3 unread");
    // Read again the next time round: it stays as it was.
    expect(threadsForVisit(afterRead, threadsPageQueue(entries.slice(2)))[0]).toBe(afterRead[0]);

    // A new reply under #design and another under the backup: the new thread goes on top, the backup stays where it was.
    const later = [
      thread("#design:2", 1, "2026-12-18T10:10:00.000Z"),
      thread("#general:2", 2, "2026-12-18T10:05:00.000Z", { topic: "Why did the backup take 40 minutes?" }),
      ...entries.filter((entry) => !["#general:3", "#general:2"].includes(entry.conversation.target)),
    ];
    const grown = threadsForVisit(afterRead, threadsPageQueue(later));
    expect(targets(grown)).toEqual(["#design:2", "#general:3", "#research:2", "#general:2", "#ops:2"]);
    expect(grown[3]).toMatchObject({ target: "#general:2", unread: 2 });
    expect(grown[3]?.readHere).toBeUndefined();

    // A thread read here that turns unread again comes back as unread, in its place.
    const again = threadsForVisit(grown, threadsPageQueue([...later, entries[1]!]));
    expect(again[1]).toMatchObject({ target: "#general:3", unread: 2, mentioned: true });
    expect(again[1]?.readHere).toBeUndefined();
  });

  it("drops a phone-returned thread when its read settles just after Threads remounts, without freezing it as readHere", () => {
    const opened = threadsForVisit([], threadsPageQueue(entries.slice(0, 2)));
    expect(targets(opened)).toEqual(["#general:3", "#research:2"]);

    // Returning on a phone from #general:3: its read refresh drops #general:3 instead of keeping a ghost read row.
    const afterReturn = threadsForVisit(opened, threadsPageQueue([entries[0]!]), "#general:3");
    expect(targets(afterReturn)).toEqual(["#research:2"]);

    // Reading another thread during the visit still keeps that other thread in place as readHere.
    const afterOther = threadsForVisit(afterReturn, [], "#general:3");
    expect(afterOther).toMatchObject([{ target: "#research:2", readHere: true, unread: 0 }]);

    // If a new reply arrives in #general:3 later during the visit, it returns at the top as unread.
    const revived = threadsForVisit(afterOther, threadsPageQueue([entries[1]!]), "#general:3");
    expect(targets(revived)).toEqual(["#general:3", "#research:2"]);
    expect(revived[0]?.readHere).toBeUndefined();
  });

  it("lists every thread followed in All, read ones too, the latest first, once each, without putting mentions ahead (T-1241)", () => {
    const [research, mention, backup, ops, read, channel, workroom] = entries as [InboxEntry, InboxEntry, InboxEntry, InboxEntry, InboxEntry, InboxEntry, InboxEntry];
    const older = thread("#design:4", 0, "2026-12-17T10:00:00.000Z", { topic: "Which avatar set do we ship?" });
    // The second page was asked for after #research:2 got a new reply: it is on the first page now, and stays there.
    const all = allThreadsPage([page([read, research, mention, channel, workroom], "cursor"), page([backup, ops, research, older])]);
    expect(targets(all)).toEqual(["#general:6", "#research:2", "#general:3", "#general:2", "#ops:2", "#design:4"]);
    expect(all.map((item) => [item.unread, item.mentioned])).toEqual([[0, false], [2, false], [2, true], [1, false], [1, false], [0, false]]);
    expect(all.find((item) => item.target === "#general:3")?.href).toBe(`${hashForTarget("#general:3")}?m=5`);
    expect(all.at(-1)).toMatchObject({ parent: "#design", seq: 4, topic: "Which avatar set do we ship?" });
    expect(all.some((item) => item.readHere)).toBe(false);
    expect(allThreadsPage(undefined)).toEqual([]);
  });

  describe("with Docs that have something for the reader (T-2172)", () => {
    const comments = docEntry({ needs_me: true, for_me: { number: 12, author: "keel", text: "Only on staging.", count: 2 } });
    const mention = docEntry({ needs_me: false, discussion: { unread: 3, unread_capped: false, mentioned: true } });

    it("lists a Doc among the threads that mention the reader, opening at the comment for them", () => {
      const queue = threadsPageQueue(entries, docsForMe([comments]));
      expect(targets(queue)).toEqual(["D-4", "#general:3", "#research:2", "#general:2", "#ops:2"]);
      expect(liveThreadsPage(queue, now({ runs: [run("keel", "id-D-4")] }))[0]).toMatchObject({
        kind: "doc", about: "comment", href: "#/d/D-4?comment=12", topic: "Release plan", place: { kind: "doc", name: "D-4" },
        latest: { sender: "keel", text: "Only on staging." }, unread: 2, mentioned: true, working: ["keel"], reports: undefined,
      });
      expect(describeThreadsPage(queue)).toBe("5 unread · 2 for you");
    });

    it("turns to the message that mentions the reader once the comments are read, in its place, then stays as read", () => {
      const opened = threadsForVisit([], threadsPageQueue(entries, docsForMe([comments])));
      const turned = threadsForVisit(opened, threadsPageQueue(entries, docsForMe([mention])));
      expect(turned[0]).toMatchObject({ target: "D-4", about: "mention", href: `${hashForTarget("D-4")}?m=7`, latest: { sender: "marlow", text: "@ada which one?" }, unread: 3 });
      expect(describeThreadsPage(turned)).toBe("5 unread · 2 mention you");
      const read = threadsForVisit(turned, threadsPageQueue(entries));
      expect(read[0]).toMatchObject({ target: "D-4", readHere: true, unread: 0, mentioned: false, href: `${hashForTarget("D-4")}?m=7` });
    });
  });

  it("says in the header how many are unread and how many mention the reader", () => {
    const items = threadsPageQueue(entries);
    expect(describeThreadsPage(items)).toBe("4 unread · 1 mentions you");
    expect(describeThreadsPage(threadsPageQueue([...entries, thread("#ops:9", 1, "2026-12-18T08:00:00.000Z", { mentioned: true })]))).toBe(
      "5 unread · 2 mention you",
    );
    expect(describeThreadsPage([])).toBeUndefined();
  });
});
