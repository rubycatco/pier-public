import { describe, expect, it } from "vitest";
import { SOMEDAY, type InboxEntry, type InboxRequest, type InboxResponse, type RunDto, type TaskDto, type WakeDto } from "@pier/shared/protocol";

import { DEFAULT_ACTIVITY_FILTER, filterActivityRows, groupActivityRows, isMentionRequest } from "./activityFeed.ts";
import { buildActivityRows, canConfirmNoRequests, countRequests } from "./liveActivity.ts";
import { arrangeBoard } from "./tasks/board.ts";
import { prLabel, returnLabel, waitAge, wakePreview } from "./tasks/liveLabels.ts";

const now = Date.parse("2026-12-12T13:25:00Z");
const task: TaskDto = {
  ref: "T-381", title: "Verify the upgrade", id: "task", workroom_conversation_id: "room",
  assignee: "v50", created_by: "owner", status: "waiting", decisions: [], labels: {}, result: null,
  depends_on: [], blocked: false, workspaces: [], watched_prs: [], home: null, origin_message_id: null,
  waiting_for: "scout", waiting_for_kind: "agent", waiting_on: "answer", waiting_note: "Check the version.",
  waiting_event_id: "ask", waiting_since: "2026-12-12T10:00:00Z",
  created_at: "2026-12-11T13:25:00Z", updated_at: "2026-12-12T10:00:00Z",
};
const wake: WakeDto = {
  number: 1, agent_handle: "scout", due_at: "2026-12-12T14:35:00Z", reason: "Check the build.",
  created_at: task.created_at, conversation: { id: "room", target: task.ref, kind: "task", name: null },
};
const run: RunDto = {
  agent_handle: "scout", status: "running", id: "run", runner_id: "mini", runner_name: "mini",
  runtime: "claude", for_task: false, started_at: wake.due_at, conversation: wake.conversation, side_question: { available: true },
};
const work = {
  me: "owner", viewerKind: "human" as const, agents: new Set(["scout", "v50"]),
  runs: [], queued: [], wakes: [wake], open: [task], inbox: [],
};
const history: InboxEntry = {
  conversation: wake.conversation, unread: 1, mentioned: true, unread_capped: false, last_chat_at: task.updated_at, task,
};
const inputs = { now, zone: "UTC", pages: [{ entries: [history] }, { entries: [history] }], work };

describe("the live Activity overview", () => {
  it("does not confirm an empty request list when the inbox may omit requests", () => {
    const summary = { has_unread: true, needs_me: 1, needs_me_capped: false };
    expect(canConfirmNoRequests({ entries: [history] })).toBe(true);
    expect(canConfirmNoRequests({ entries: [], docs: summary })).toBe(false);
    expect(canConfirmNoRequests({ entries: [], board: summary })).toBe(false);
    // Past 200 entries the server lists every other conversation that needs the reader, up to 100 more (T-1186).
    expect(canConfirmNoRequests({ entries: Array.from({ length: 200 }, () => history) })).toBe(true);
    expect(canConfirmNoRequests({ entries: Array.from({ length: 100 }, () => ({ ...history, needs_me: true })) })).toBe(false);
  });

  it("lists each request in a message that waits for the reader, read or not, beside a mention in the same thread (T-1186)", () => {
    const thread = { id: "thread", target: "#general:3", kind: "thread", name: null } as const;
    const asked = {
      id: "ask-1", conversation_id: "thread", conv_seq: 5, sender_handle: "max", created_at: "2026-12-12T12:00:00Z",
      content: "Create agent @keel:\n- runtime: codex",
    } as InboxRequest["message"];
    const mention: InboxEntry = {
      conversation: thread, unread: 1, mentioned: true, unread_capped: false, last_chat_at: "2026-12-12T13:00:00Z", needs_me: true,
      needs_me_message: { seq: 7, sender_handle: "scout", kind: "chat", text: "@owner and one more thing", created_at: "2026-12-12T13:00:00Z" },
    };
    const requests: InboxRequest[] = [
      { message: asked, target: "#general:3" },
      { message: { ...asked, id: "ask-2", conversation_id: "dm", conv_seq: 2, content: "Delete agent @lark" }, target: "@max", later_until: "2026-12-13T00:00:00Z" },
    ];
    const rows = buildActivityRows({ ...inputs, pages: [], work: { ...work, open: [], wakes: [], inbox: [mention], requests } });
    const waiting = rows.filter((row) => row.group === "requests");
    expect(waiting.map((row) => [row.target, row.needing?.text, row.needing?.approval === true, row.href])).toEqual([
      ["#general:3", "@owner and one more thing", false, "#/c/general%3A3?m=7"],
      ["#general:3", "Create agent @keel", true, "#/c/general%3A3?m=5"],
    ]);
    expect(waiting.every(isMentionRequest)).toBe(true);
    expect(waiting.map(row => row.laterTarget?.seq)).toEqual([7, 7]);
    // Later applies to this conversation. A newer pending request also counts, an unrelated conversation does not.
    const another = { message: { ...asked, id: "ask-3", conv_seq: 8 }, target: "#general:3" };
    const more = buildActivityRows({ ...inputs, pages: [], work: { ...work, open: [], wakes: [], inbox: [mention], requests: [...requests, another] } });
    expect(more.filter(row => row.group === "requests").map(row => row.laterTarget?.seq)).toEqual([8, 8, 8]);
    expect(more.filter(row => row.group === "requests").map(row => row.laterTarget?.approvalIds?.length)).toEqual([undefined, 2, 2]);
    expect(more.find(row => row.target === "@max")?.laterTarget).toMatchObject({ seq: 2, approvalIds: ["ask-2"] });
    // Put off, it is under Later, out of the count, until when the reader chose.
    expect(rows.filter((row) => row.group === "later").map((row) => [row.target, row.later])).toEqual([["@max", "2026-12-13T00:00:00Z"]]);
    expect(countRequests(rows, "all")).toBe(2);
    expect(countRequests(rows, "thread")).toBe(2);
  });

  it("shows the local check-in and elapsed wait, and places a working Task by time, not by its status", () => {
    const waiting = buildActivityRows(inputs);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.chips.map((chip) => chip.label)).toEqual(["Waiting on @scout · 3h", "@scout · Back 14:35", "@v50"]);
    const rows = buildActivityRows({ ...inputs, work: { ...work, runs: [run, { ...run, agent_handle: "v50" }] } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ group: undefined, workingLabel: "@scout, @v50 are working", unread: { mentioned: true } });
    expect(rows[0]?.chips.map((chip) => chip.label)).toEqual(["Waiting on @scout · 3h"]);
    expect(groupActivityRows(rows, new Date(now)).map((group) => group.label)).toEqual(["Today"]);
    expect(countRequests(rows, "all")).toBe(0);
  });

  it("uses the assignee's own return for an external wait even when another agent comes back earlier", () => {
    const external: TaskDto = { ...task, waiting_for: null, waiting_for_kind: null, waiting_on: "external", waiting_note: "Fly support" };
    const ownerWake = { ...wake, number: 2, agent_handle: "v50", due_at: "2026-12-12T20:00:00Z" };
    const rows = buildActivityRows({ ...inputs, pages: [page(external)], work: { ...work, open: [external], wakes: [wake, ownerWake] } });
    expect(rows[0]?.chips.map((chip) => chip.label)).toEqual(["External · 3h", "Back 20:00", "@v50"]);
  });

  it("shows open PR numbers without claiming that the machine is connected", () => {
    const resumed: TaskDto = {
      ...task, status: "in_progress", waiting_for: null, waiting_on: null, waiting_for_kind: null,
      waiting_since: null, waiting_note: null, watched_prs: [
        { pr: "org/pier#274", last_event_at: "2026-12-12T11:25:00Z" },
        { pr: "org/pier#275", last_event_at: task.updated_at },
      ],
    };
    const question: TaskDto = { ...task, waiting_for: "owner", waiting_for_kind: "human", watched_prs: resumed.watched_prs };
    const asked = buildActivityRows({ ...inputs, pages: [], work: { ...work, open: [question], wakes: [] } });
    expect(asked.map((row) => row.group)).toEqual(["requests"]);
    const rows = buildActivityRows({ ...inputs, pages: [page(resumed)], work: { ...work, open: [resumed], wakes: [] } });
    expect(rows[0]?.group).toBeUndefined();
    expect(rows[0]?.chips[0]).toMatchObject({ label: "PR #274, #275 · Last event 2h ago" });
    const duplicates = ["org/a#1", "org/b#1"].map((pr) => ({ pr, last_event_at: task.updated_at }));
    expect(prLabel(duplicates, now)?.label).toBe("PR org/a#1, org/b#1 · Last event 3h ago");
    expect(prLabel([], now)).toBeUndefined();
  });

  it("marks a queued thread it lists, and adds no row for a Run or a wake alone", () => {
    const conversation = { kind: "thread" as const, target: "#pier:1", name: null, id: "chat" };
    const elsewhere = { ...conversation, target: "#pier:2", id: "elsewhere" };
    const queued = [conversation, elsewhere].map((where) => ({
      ...run, conversation: where, reason: "no_slot" as const, since: task.created_at, until: null, held_by: [],
    }));
    const thread: InboxEntry = { conversation, unread: 1, mentioned: false, unread_capped: false, last_chat_at: task.updated_at };
    const rows = buildActivityRows({ ...inputs, pages: [{ entries: [thread] }], work: {
      ...work, open: [], runs: [{ ...run, conversation: null }, { ...run, status: "idle" }, { ...run, conversation: elsewhere }], queued,
    } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.group).toBeUndefined();
    expect(rows[0]).toMatchObject({ target: "#pier:1", chips: [{ label: "@scout · Waiting for a slot" }] });
  });

  it("keeps useful references in a return preview and drops only its own repeated prefix", () => {
    expect(wakePreview("T-12", "T-12：核对 PR")).toBe("核对 PR");
    expect(wakePreview("T-12", "T-12: Check the build.")).toBe("Check the build.");
    for (const text of [null, "T-12", "T-12:3 Check this.", "T-123: Recheck", "T-2 Check"]) {
      expect(wakePreview("T-12", text)).toBe(text);
    }
  });

  it("shows the return date in the reader's time zone and never guesses the wait time", () => {
    const future = { ...wake, due_at: "2026-12-18T01:53:00Z" };
    expect(returnLabel(future, now, "America/Los_Angeles")).toBe("Back Dec 17 17:53");
    expect(returnLabel(wake, Date.parse(wake.due_at), "UTC")).toBe("Due now");
    expect(waitAge({ waiting_since: null }, now)).toBeUndefined();
    expect(waitAge({ waiting_since: "2026-12-06T13:25:00Z" }, now)).toBe("6d");
  });
});

const page = (summary: TaskDto) => ({ entries: [{ ...history, unread: 2, task: summary }] });
const requests = (rows: ReturnType<typeof buildActivityRows>) => countRequests(rows, "all");

describe("Activity next to a Board whose Task list and history pages are not equally fresh (T-416)", () => {
  const working: TaskDto = {
    ...task, status: "in_progress", waiting_for: null, waiting_for_kind: null, waiting_on: null,
    waiting_note: null, waiting_event_id: null, waiting_since: null,
  };
  const asksOwner: TaskDto = { ...task, waiting_for: "owner", waiting_for_kind: "human", waiting_note: "Which one?" };

  it("distinguishes a request for the owner from a Task nobody is on", () => {
    const request = buildActivityRows({ ...inputs, pages: [], work: { ...work, open: [asksOwner], wakes: [] } });
    const nobody = buildActivityRows({ ...inputs, pages: [page(working)], work: { ...work, open: [working], wakes: [] } });
    expect(request[0]?.chips[0]?.tone).toBe("signal");
    expect(nobody[0]?.chips).toContainEqual({ label: "Nobody on it", tone: "amber" });
  });

  it("says which command a Task waits for, not that nobody is on it (T-1719)", () => {
    const background = [{
      id: "check.1", name: "check", agent_handle: "v50", runner_name: "mini", conversation_id: "room", started_at: "2026-12-12T12:30:00Z", end: null, online: true, awaited: true,
    }];
    const [row] = buildActivityRows({ ...inputs, pages: [page(working)], work: { ...work, open: [working], wakes: [], background } });
    expect(row?.chips.map(({ label }) => label)).toEqual(["Waiting for command check", "@v50"]);
  });

  it("lists a question the Task list already has, though the loaded history still says the Task is in progress", () => {
    const sources = { ...work, wakes: [], open: [asksOwner] };
    const rows = buildActivityRows({ ...inputs, pages: [page(working)], work: sources });
    expect(arrangeBoard({ ...sources, closed: [] }).find((column) => column.id === "requests")?.cards).toHaveLength(1);
    expect(requests(rows)).toBe(1);
    expect(rows[0]).toMatchObject({ group: "requests", unread: { count: 2 }, preview: "Which one?" });
  });

  it("drops a question the Task list says was answered, though the loaded history still asks it", () => {
    const sources = { ...work, wakes: [], open: [working], runs: [{ ...run, for_task: true }] };
    const rows = buildActivityRows({ ...inputs, pages: [page(asksOwner)], work: sources });
    expect(requests(rows)).toBe(0);
    expect(rows[0]).toMatchObject({ group: undefined, workingLabel: "@scout is working", chips: [] });
  });
});

describe("requests in Activity", () => {
  const mine: TaskDto = {
    ...task, waiting_for: "owner", waiting_for_kind: "human", waiting_by: "scout",
    waiting_note: "Which layout?", waiting_options: [{ text: "List" }, { text: "Grid" }],
  };
  const request = (overrides: Partial<TaskDto> = {}) => buildActivityRows({
    ...inputs, pages: [], work: { ...work, open: [{ ...mine, ...overrides }] },
  })[0]?.request;

  const ask = (ref: string, waiting_since: string | null) => ({ ...mine, id: ref, workroom_conversation_id: ref, ref, waiting_since });
  const withNote = (waiting_note: string) => request({ waiting_note });
  it("sorts the request section by wait time, keeping undated Tasks before Docs and other groups in order", () => {
    const doc: InboxEntry = {
      ...history, task: undefined, conversation: { kind: "doc", id: "doc", target: "D-1", name: null },
      doc: { title: "Guide", status: "working", version: 1, needs_me: true, open_comments: 1 },
    };
    const open = [ask("T-6", null), ask("T-5", "2026-12-12T11:50:00Z"), ask("T-2", "2026-12-12T08:00:00Z"), task];
    const rows = buildActivityRows({ ...inputs, unreadDocs: [doc], work: { ...work, open } });
    const groups = groupActivityRows(rows, new Date(now));
    expect(groups.map((group) => group.rows.map((row) => row.target))).toEqual([["T-2", "T-5", "T-6", "D-1"], [task.ref]]);
    expect(groups[0]?.rows.map((row) => row.request?.age)).toEqual(["5h 25m", "1h 35m", undefined, undefined]);
    expect(countRequests(rows, "all")).toBe(4);
    expect(countRequests(rows, "task")).toBe(3);
    expect(rows.at(-1)?.request).toBeUndefined();
  });

  it("offers only complete short answers bound to the current question", () => {
    expect(request()).toMatchObject({
      action: "Choose", asker: "scout", prompt: "Which layout?", quick: { task: mine, options: mine.waiting_options },
    });
    expect(request({ waiting_note: "看板默认按什么分组？", waiting_options: [{ text: "按状态" }, { text: "按负责人" }] })?.quick).toBeDefined();
    for (const overrides of [
      { waiting_event_id: null }, { waiting_note: null }, { waiting_note: "Which layout?\nCheck the phone too." },
      { waiting_note: "See [the options](https://example.com)." }, { waiting_note: "a".repeat(73) },
      { waiting_options: [{ text: "No", detail: "Cancel the release" }] },
      { waiting_note: "看板默认按什么分组？".repeat(4) },
      { waiting_options: [{ text: "a".repeat(25) }] },
      { waiting_options: [{ text: "按时间".repeat(4) }, { text: "按名称".repeat(4) }] },
      { waiting_options: ["A", "B", "C", "D"].map((text) => ({ text })) },
      { waiting_questions: [{ text: "First?", options: [{ text: "Yes" }] }] },
      { waiting_on: "approval", waiting_options: [{ text: "Yes", decision: "approved" }] },
    ] satisfies Partial<TaskDto>[]) {
      expect(request(overrides)?.quick).toBeUndefined();
    }
    expect(request({ waiting_on: "approval" })?.action).toBe("Review");
  });

  it("previews the headline and count without any of the question's Markdown", () => {
    expect(request({
      waiting_options: [],
      waiting_questions: [{ text: "Use it?", detail: "**Draft**\n".repeat(100), options: [{ text: "Yes" }, { text: "No" }] }],
    })).toMatchObject({ prompt: "Which layout?", questions: 1, quick: undefined });
  });

  it("links one explicit GitHub PR, keeping the words around it and refusing ambiguous destinations", () => {
    const href = "https://github.com/example/pier/pull/42";
    expect(withNote(`请合并 PR #42（${href}）。`)).toMatchObject({
      prompt: "请合并 PR #42。", pr: { href, label: "PR #42" }, quick: undefined,
    });
    expect(withNote(`See [the change](${href}) and ${href}.`)?.prompt).toBe("See the change and PR #42.");
    expect(withNote(`Merge PR #42 once ready. ${href}`)?.prompt).toBe("Merge PR #42 once ready.");
    for (const note of [`${href} and ${href}3`, `${href} and ${href}3/files`, "PR #42", `${href}/files`, `https://example.org/?next=${href}`]) {
      expect(withNote(note)?.pr).toBeUndefined();
    }
  });
});

const ciWait: TaskDto = {
  ...task, waiting_for: null, waiting_for_kind: null, waiting_on: "external", waiting_note: "CI on PR #348",
};
const approval: TaskDto = { ...task, waiting_for: "owner", waiting_for_kind: "human", waiting_on: "approval" };
const entry = (summary: TaskDto, unread: number): InboxEntry => ({ ...history, unread, mentioned: false, task: summary });
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
/** What the default Activity shows, by section. */
const listed = (pages: InboxResponse[], open: TaskDto[], openTaskRef?: string) => {
  const rows = buildActivityRows({ ...inputs, pages, openTaskRef, selected: openTaskRef, work: { ...work, wakes: [], open } })
    .map((row) => row.target === openTaskRef ? { ...row, selected: true } : row);
  return groupActivityRows(filterActivityRows(rows, DEFAULT_ACTIVITY_FILTER), new Date(now))
    .map((group) => [group.label, group.rows.map((row) => row.target)]);
};

describe("Activity lists what is new or waits on the reader, not where each Task stands (T-547)", () => {

  it("keeps a read Task that waits on CI off the list until something new comes in", () => {
    expect(listed([{ entries: [entry(ciWait, 0)] }], [ciWait])).toEqual([]);
    expect(listed([], [ciWait])).toEqual([]);
    expect(listed([{ entries: [entry(ciWait, 1)] }], [ciWait])).toEqual([["Today", [task.ref]]]);
  });

  it("pins a request for the reader until it is answered, read or not", () => {
    expect(listed([{ entries: [entry(approval, 0)] }], [approval])).toEqual([["Waiting on you", [task.ref]]]);
    expect(listed([{ entries: [entry(ciWait, 0)] }], [ciWait])).toEqual([]);
    // Still open beside the list once answered: it stays as an ordinary row until the pane moves on,
    // also when it is older than the loaded history.
    expect(listed([{ entries: [entry(ciWait, 0)] }], [ciWait], task.ref)).toEqual([["Today", [task.ref]]]);
    expect(listed([], [approval])).toEqual([["Waiting on you", [task.ref]]]);
    expect(listed([], [ciWait], task.ref)).toEqual([["Today", [task.ref]]]);
    expect(listed([], [ciWait], "t-381")).toEqual([["Today", [task.ref]]]);
  });

  it("lists unread threads and Docs without a Task newest first, beside an unread Task", () => {
    const thread: InboxEntry = {
      conversation: { kind: "thread", id: "t", target: "#pier:4", name: null }, unread: 1, mentioned: false, unread_capped: false,
      last_chat_at: minutesAgo(5), last_activity_at: minutesAgo(5),
    };
    const doc: InboxEntry = {
      conversation: { kind: "doc", id: "d", target: "D-2", name: null }, unread: 1, mentioned: false, unread_capped: false,
      last_chat_at: minutesAgo(30), last_activity_at: minutesAgo(30), doc: { title: "Guide", status: "working", version: 3, needs_me: false, open_comments: 0 },
    };
    const read: InboxEntry = { ...thread, conversation: { ...thread.conversation, id: "r", target: "#pier:2" }, unread: 0 };
    const unreadTask = { ...entry(ciWait, 1), last_activity_at: minutesAgo(15) };
    expect(listed([{ entries: [thread, doc, read, unreadTask] }], [ciWait])).toEqual([["Today", ["#pier:4", task.ref, "D-2"]]]);
  });
});

const rowsOf = (open: TaskDto[], inbox: InboxEntry[], pages: InboxResponse[] = []) =>
  buildActivityRows({ ...inputs, pages, work: { ...work, open, wakes: [], inbox } });

const docEntry = (needs: boolean, comment: boolean): InboxEntry => ({
  conversation: { id: "doc", kind: "doc", name: null, target: "D-2" }, unread: 1, unread_capped: false, mentioned: true,
  needs_me: needs, last_chat_at: "2026-12-12T12:00:00Z",
  doc: { title: "Plan", status: "working", version: 1, open_comments: 1, needs_me: comment },
});
const docView = (doc: InboxEntry) => rowsOf([], [doc]).map((row) => [row.href, row.group, row.discussion, row.chips.map((chip) => chip.label)]);

describe("Waiting on you holds what a push rings for (T-578)", () => {
  const dm: InboxEntry = {
    conversation: { id: "dm", kind: "dm", name: null, target: "@scout" }, unread: 2, unread_capped: false, mentioned: false,
    needs_me: true, last_chat_at: "2026-12-12T13:00:00Z", last_message: { kind: "chat", sender_handle: "scout", text: "The report is ready." },
  };
  const mention: InboxEntry = {
    conversation: { id: "general", kind: "channel", name: "general", target: "#general" }, unread: 1, unread_capped: false,
    mentioned: true, needs_me: true, last_chat_at: "2026-12-12T12:00:00Z",
  };
  const projectionOnly: InboxEntry = {
    conversation: { id: "dm2", kind: "dm", name: null, target: "@v50" }, unread: 1, unread_capped: false, mentioned: false,
    needs_me: false, last_chat_at: "2026-12-12T12:30:00Z", last_message: { kind: "projection", sender_handle: "v50", text: "T-9 is done." },
  };
  const working: TaskDto = { ...task, status: "in_progress", waiting_for: null, waiting_for_kind: null, waiting_on: null, waiting_note: null, waiting_since: null };
  const asked: TaskDto = { ...task, waiting_for: "owner", waiting_for_kind: "human" };

  it("lists a direct message and a mention from the unread inbox once each, but not a direct conversation with only a projection", () => {
    const rows = rowsOf([], [dm, mention, projectionOnly, { ...dm }]);
    expect(rows.filter((row) => row.group === "requests").map((row) => [row.target, row.kind, row.href])).toEqual([
      ["@scout", "chat", "#/dm/scout"], ["#general", "chat", "#/c/general"],
    ]);
    expect(rows.map((row) => row.target)).not.toContain("@v50");
    expect(countRequests(rows, "all")).toBe(2);
  });

  it("keeps a Task with an unread mention of the reader among requests, from its history or its Board card", () => {
    const mentionedIn = { ...history, task: working, needs_me: true };
    expect(rowsOf([working], [], [{ entries: [mentionedIn] }]).map((row) => [row.target, row.group])).toEqual([[task.ref, "requests"]]);
    const inboxOnly = { ...mentionedIn, unread: 1 };
    expect(rowsOf([working], [inboxOnly]).map((row) => [row.target, row.group])).toEqual([[task.ref, "requests"]]);
    // Read, it goes back to the timeline.
    expect(rowsOf([working], [], [{ entries: [{ ...mentionedIn, needs_me: false }] }]).map((row) => row.group)).toEqual([undefined]);
  });

  it("opens a Doc waiting for a Discussion mention at its Discussion, and one with a comment for the reader at its comments", () => {
    expect(docView(docEntry(true, false))).toEqual([["#/t/D-2", "requests", true, ["working"]]]);
    expect(docView(docEntry(true, true))).toEqual([["#/d/D-2", "requests", undefined, ["Comment for you"]]]);
  });

  it("shows a Task asking the reader once, before and after its mention is read", () => {
    for (const needs of [true, false]) {
      const rows = rowsOf([asked], [{ ...history, task: asked, needs_me: needs }], [{ entries: [{ ...history, task: asked, needs_me: needs }] }]);
      expect(rows.map((row) => [row.target, row.group, row.request !== undefined])).toEqual([[task.ref, "requests", true]]);
    }
  });
});

const said = (seq: number, text: string, created_at: string, sender_handle = "muse") =>
  ({ kind: "chat" as const, sender_handle, text, seq, created_at });

describe("a mention or message row says who wants the reader and opens at it (T-585)", () => {
  const working: TaskDto = {
    ...task, ref: "T-9", id: "t9", workroom_conversation_id: "room9", status: "in_progress",
    waiting_for: null, waiting_for_kind: null, waiting_on: null, waiting_note: null, waiting_since: null,
  };
  const mentionedIn: InboxEntry = {
    conversation: { id: "room9", kind: "task", name: null, target: "T-9" }, unread: 3, unread_capped: false, mentioned: true,
    last_chat_at: "2026-12-12T13:00:00Z", needs_me: true,
    needs_me_message: said(7, "@owner please check the second build", "2026-12-12T12:48:00Z"),
    last_message: { kind: "event", sender_handle: "muse", text: "in progress → waiting" },
  };

  it("shows the newest message that needs the reader, not the latest one, with its sender and age, and links to it", () => {
    const [row] = rowsOf([working], [mentionedIn]);
    expect(row).toMatchObject({
      group: "requests", title: working.title, href: "#/t/T-9?m=7",
      previewSender: "@muse:", previewBody: "@owner please check the second build",
      needing: { sender: "@muse", senderHandle: "muse", seq: 7, direct: false, age: "37m" },
    });
    expect(isMentionRequest(row!)).toBe(true);
  });

  it("keeps a Task that asks the reader a question as the question's row, without the mention's link", () => {
    const asked: TaskDto = { ...working, status: "waiting", waiting_for: "owner", waiting_for_kind: "human", waiting_on: "answer", waiting_note: "Which?", waiting_since: "2026-12-12T12:00:00Z" };
    const [row] = rowsOf([asked], [{ ...mentionedIn, task: asked }]);
    expect(row).toMatchObject({ group: "requests", href: "#/t/T-9" });
    expect(row?.needing).toBeUndefined();
    expect(row?.request).toBeDefined();
    expect(isMentionRequest(row!)).toBe(false);
  });

  it("calls a direct message a message, and orders questions, then Doc comments, then mentions and messages, oldest first", () => {
    const dm: InboxEntry = {
      conversation: { id: "dm", kind: "dm", name: null, target: "@muse" }, unread: 1, unread_capped: false, mentioned: false,
      needs_me: true, last_chat_at: "2026-12-12T13:20:00Z", needs_me_message: said(3, "Got a minute?", "2026-12-12T13:20:00Z"),
    };
    const asked: TaskDto = { ...task, waiting_for: "owner", waiting_for_kind: "human" };
    const rows = buildActivityRows({ ...inputs, pages: [], unreadDocs: [docEntry(true, true)], work: { ...work, open: [asked, working], wakes: [], inbox: [dm, mentionedIn] } });
    expect(rows.find((row) => row.target === "@muse")).toMatchObject({ href: "#/dm/muse?m=3", needing: { direct: true, age: "5m" } });
    const [waiting] = groupActivityRows(rows, new Date(now));
    expect(waiting?.rows.map((row) => [row.target, isMentionRequest(row)])).toEqual([
      [task.ref, false], ["D-2", false], ["T-9", true], ["@muse", true],
    ]);
  });
});

describe("what the reader puts off waits under Later, out of what waits on them (T-687)", () => {
  const until = "2026-12-12T14:25:00Z";
  const asked: TaskDto = { ...task, waiting_for: "owner", waiting_for_kind: "human", waiting_on: "approval" };
  const putOff: TaskDto = { ...asked, waiting_later_until: until };
  const dm: InboxEntry = {
    conversation: { id: "dm", kind: "dm", name: null, target: "@scout" }, unread: 2, unread_capped: false, mentioned: false,
    needs_me: true, last_chat_at: "2026-12-12T13:00:00Z", needs_me_message: said(4, "Got a minute?", "2026-12-12T13:00:00Z", "scout"),
  };

  it("names what a Later on a waiting row puts off, as the reader sees it", () => {
    const rows = rowsOf([asked], [dm]);
    expect(rows.map((row) => [row.target, row.group, row.laterTarget])).toEqual([
      [task.ref, "requests", { conversationId: "room", waitingEventId: "ask", seq: undefined }],
      ["@scout", "requests", { conversationId: "dm", waitingEventId: undefined, seq: 4 }],
    ]);
  });

  it("offers a timed delay only on a mention in a Task waiting on someone else", () => {
    const rows = rowsOf([task], [{ ...history, needs_me: true, needs_me_message: dm.needs_me_message }]);
    expect(rows[0]?.laterTarget).toEqual({ conversationId: "room", seq: 4 });
  });

  it("puts Someday last even when its question was the first to arrive", () => {
    const rows = rowsOf([{ ...asked, waiting_later_until: SOMEDAY }], [{ ...dm, later_until: until }]);
    expect(groupActivityRows(rows, new Date(now))[0]?.rows.map(row => row.target)).toEqual(["@scout", task.ref]);
    expect(countRequests(rows, "all")).toBe(0);
  });

  it("moves a put-off question and a put-off message under Later, the soonest back first, and counts neither", () => {
    const rows = rowsOf([putOff], [{ ...dm, later_until: "2026-12-13T13:00:00Z" }]);
    expect(rows.map((row) => [row.target, row.group, row.later, row.needsMyAction])).toEqual([
      [task.ref, "later", until, false], ["@scout", "later", "2026-12-13T13:00:00Z", false],
    ]);
    expect(countRequests(rows, "all")).toBe(0);
    // Still listed while only unread and waiting are shown; the message keeps its unread.
    const shown = filterActivityRows(rows, { ...DEFAULT_ACTIVITY_FILTER, onlyRequests: true });
    expect(groupActivityRows(shown, new Date(now)).map((group) => [group.label, group.rows.map((row) => row.target)])).toEqual([
      ["Later", [task.ref, "@scout"]],
    ]);
    expect(rows.find((row) => row.target === "@scout")?.unread?.count).toBe(2);
  });

  it("goes by the Task over an older history page: a question no longer put off waits on the reader again", () => {
    const rows = rowsOf([asked], [], [{ entries: [{ ...history, task: asked, later_until: until }] }]);
    expect(rows.map((row) => [row.group, row.later])).toEqual([["requests", undefined]]);
  });

  it("folds put-off questions under the Board's Waiting on you, out of its cards and its count", () => {
    const columns = arrangeBoard({ ...work, open: [putOff, { ...asked, id: "other", ref: "T-2", workroom_conversation_id: "room2" }], closed: [] });
    const waitingOnYou = columns.find((column) => column.id === "requests");
    expect(waitingOnYou?.cards.map((card) => card.task.ref)).toEqual(["T-2"]);
    expect(waitingOnYou?.later?.map((card) => [card.task.ref, card.later])).toEqual([[task.ref, until]]);
    expect(columns.find((column) => column.id === "waiting")?.cards).toEqual([]);
  });
});
