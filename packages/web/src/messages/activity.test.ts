import { describe, expect, it } from "vitest";

import { MAX_ORIGIN_MESSAGES_QUERIED, type MessageDto, type TaskDto } from "@pier/shared/protocol";

import {
  buildTimelineItems,
  describeActivityGroup,
  formatDayDivider,
  formatHourMinute,
  groupedRemovals,
  groupedTaskUpdates,
  originMessageBatches,
  parseJoinEvent,
  timelineTaskRefBatches,
  visibleOriginTasks,
  type TimelineItem,
} from "./activity.ts";
import { describePrStates } from "./prEvents.ts";
import { firstNewSeq, type Timeline } from "./timeline.ts";

function makeTask(overrides: Partial<TaskDto> & { readonly ref: string }): TaskDto {
  return {
    id: `id-${overrides.ref}`,
    ref: overrides.ref,
    title: overrides.title ?? `Task ${overrides.ref}`,
    status: overrides.status ?? "in_progress",
    waiting_on: overrides.waiting_on ?? null,
    waiting_note: overrides.waiting_note ?? null,
    waiting_for: overrides.waiting_for ?? null,
    waiting_for_kind: overrides.waiting_for_kind ?? null,
    waiting_event_id: overrides.waiting_event_id ?? null,
    waiting_since: overrides.waiting_since ?? null,
    waiting_by: overrides.waiting_by ?? null,
    decisions: [],
    assignee: "max",
    created_by: "pick",
    home: null,
    workroom_conversation_id: `w-${overrides.ref}`,
    origin_message_id: overrides.origin_message_id ?? null,
    labels: {},
    result: overrides.result ?? null,
    depends_on: [],
    blocked: overrides.blocked ?? false,
    workspaces: [],
    merged_prs: overrides.merged_prs,
    active_run: null,
    queued_wake: null,
    created_at: "2026-12-07T09:00:00.000Z",
    updated_at: "2026-12-07T09:05:00.000Z",
  };
}

function makeMessage(
  seq: number,
  kind: MessageDto["kind"],
  content: string,
  extra: Partial<MessageDto> = {},
): MessageDto {
  return {
    id: extra.id ?? `m-${seq}`,
    conversation_id: "c-1",
    conv_seq: seq,
    sender_id: extra.sender_id ?? "a-pick",
    sender_handle: extra.sender_handle ?? "pick",
    kind,
    content,
    mentions: [],
    created_at: extra.created_at ?? "2026-12-07T09:00:00.000Z",
    ...extra,
  };
}

const releaseEvent = (seq: number) =>
  makeMessage(seq, "event", `is live at aaaaaa${seq}, with 1 new pull request. From Tasks here: T-3 (PR #${seq}).`, { by_server: true });

const deploy = (seq: number, repo = "acme/shop", environment = "production") =>
  makeMessage(seq, "event", `sees ${repo} live at ${String(seq).repeat(7)} (${environment}). From Tasks here: T-3 (PR #${seq}).`, { by_server: true });

const seqs = (items: ReturnType<typeof buildTimelineItems>) => items.map((item) => (item.kind === "activity" ? item.entry.message.conv_seq : item.kind));

describe("buildTimelineItems", () => {
  it("keeps a request and decision in view and never takes the request out of a detached decision", () => {
    const ask = makeMessage(2, "event", "in progress → waiting; waits for a person's approval from @ada: Ship it?");
    const decision = makeMessage(3, "event", "approved: Ship it? (note: today); waiting → in progress");
    const options = { myHandle: "ada", tasksByRef: new Map(), newFrom: undefined };
    const rows = buildTimelineItems([makeMessage(1, "event", "todo → in progress"), ask, decision], options);
    // The decision right under its request shows only inside it (T-914), read without the repeated request.
    expect(rows.map((item) => item.kind)).toEqual(["activity", "activity"]);
    expect(rows[1]).toMatchObject({
      entry: { wait: { kind: "approval", text: "Ship it?" }, handoff: { absorbed: true, reply: { seq: 3, wait: { kind: "approved", text: "today" } } } },
    });
    for (const messages of [[decision], [ask, { ...decision, conv_seq: 4 }], [{ ...ask, kind: "chat" as const }, decision]]) {
      expect(buildTimelineItems(messages, options).at(-1))
        .toMatchObject({ entry: { wait: { kind: "approved", text: "Ship it? (note: today)" } } });
    }
    expect(buildTimelineItems([ask, decision], { ...options, newFrom: 3 }).at(-1))
      .toMatchObject({ startsNew: true, entry: { wait: { text: "Ship it? (note: today)" } } });
  });

  it("only omits a duplicate chip when the adjacent result gives the reader the same direct link", () => {
    const tasks = [makeTask({ ref: "T-41", status: "done", merged_prs: [] }), makeTask({ ref: "T-20", status: "waiting" })];
    const options = { newFrom: undefined, myHandle: "marlow", tasksByRef: new Map() };
    const result = makeMessage(1, "projection", "T-41 is done: Receipts");
    const [row] = buildTimelineItems([result], options);
    expect(visibleOriginTasks(tasks, row)).toEqual([tasks[1]]);
    expect(visibleOriginTasks(tasks, buildTimelineItems([result], { ...options, newFrom: 1 })[0])).toEqual(tasks);
    expect(visibleOriginTasks(tasks, buildTimelineItems([makeMessage(2, "event", "Another update"), result], options)[0])).toEqual(tasks);
    const reopened = makeTask({ ref: "T-41", status: "in_progress" });
    expect(visibleOriginTasks([reopened], row)).toEqual([reopened]);
  });

  it("keeps each failure visible and only flags a Run when Pier has stopped retrying", () => {
    const retry = "Run failed (connection lost). Pier will try again in 15 s.";
    const stopped = "Run failed 3 times in a row (bad input). Pier has stopped retrying";
    const restart = "; a new message starts a new attempt.";
    const items = buildTimelineItems([
      makeMessage(1, "event", retry),
      makeMessage(2, "event", stopped + " the messages up to [1] here" + restart),
      makeMessage(3, "event", stopped + restart),
      makeMessage(4, "chat", stopped + restart),
      makeMessage(5, "event", "Run failed is mentioned in the title"),
      makeMessage(6, "event", "todo → in progress"),
      makeMessage(7, "event", "Run failed 5 times in a row, so Pier stopped. Mention @qi here to try again. @marlow: fix the cause first, if it still stands (bad input). The messages up to [1] here are not retried."),
      makeMessage(8, "event", "Run failed 5 times in a row, so Pier stopped. Mention @qi here to try again. Fix the cause first, if it still stands (bad input). The messages up to [1] here are not retried."),
    ], { newFrom: undefined, myHandle: "marlow", tasksByRef: new Map() });
    expect(items.map((row) => row.kind === "activity" && row.entry.kind === "event" ? row.entry.failure : row.kind))
      .toEqual(["retrying", "stopped", "stopped", "chat", "activity_group", "stopped", "stopped"]);
  });

  it("uses the last report per Task, preferring a known current status after a reopen", () => {
    const items = buildTimelineItems([
      makeMessage(1, "projection", "T-14 waits for a person's answer: Receipts"),
      makeMessage(2, "projection", "T-14 is done: Receipts"),
      makeMessage(3, "projection", "T-16 was canceled: Mobile"),
      makeMessage(4, "projection", "T-21 is done: Sidebar"),
    ], {
      newFrom: undefined, myHandle: "marlow",
      tasksByRef: new Map([["T-21", makeTask({ ref: "T-21", status: "in_progress" })]]),
    });
    // Each ending is a row of its own (T-938); the folded row's lines say the same of any it holds.
    expect(items.map((item) => item.kind)).toEqual(["activity", "activity", "activity"]);
    const entries = items.flatMap((item) => (item.kind === "activity" ? [item.entry] : []));
    expect(groupedTaskUpdates(entries).map(({ ref, label }) => [ref, label]))
      .toEqual([["T-14", "Done"], ["T-16", "Canceled"], ["T-21", "In progress"]]);
  });

  it("gives each Task's ending a row of its own and folds the Task's earlier projections into it (T-938)", () => {
    const messages = [
      makeMessage(1, "chat", "Please ship both", { sender_id: "u-marlow", sender_handle: "marlow" }),
      makeMessage(
        2,
        "projection",
        "T-14 waits for a person's answer: Receipts\nPR #37 ready.\nIts conversation is T-14.",
        { task_ref: "T-14" },
      ),
      makeMessage(3, "projection", "T-14 is done: Receipts\nMerged in 7d6f221.", { task_ref: "T-14" }),
      makeMessage(
        4,
        "projection",
        "T-16 waits for a person's answer: Agent memory\nPR #52 ready.\nIts conversation is T-16.",
        { task_ref: "T-16" },
      ),
      makeMessage(5, "projection", "T-16 is done: Agent memory\nMerged in 5511038.", { task_ref: "T-16" }),
    ];
    const tasksByRef = new Map([
      ["T-14", makeTask({ ref: "T-14", status: "done" })],
      ["T-16", makeTask({ ref: "T-16", status: "done" })],
    ]);

    const items = buildTimelineItems(messages, { newFrom: undefined, myHandle: "marlow", tasksByRef });
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: "chat" });
    const flags = items.slice(1).map((item) =>
      item.kind === "activity" && item.entry.kind === "projection"
        ? [item.entry.parsed.ref, item.entry.parsed.action, item.entry.superseded, item.entry.waitingOnMe]
        : [item.kind],
    );
    expect(flags).toEqual([
      ["T-14", "is done", false, false],
      ["T-16", "is done", false, false],
    ]);
  });

  it("keeps an active waiting-on-me projection ungrouped in amber, and drops amber while preserving the row after approval", () => {
    const messages = [
      makeMessage(1, "event", "backlog → todo"),
      makeMessage(
        2,
        "projection",
        "T-41 waits for a person's approval: Compact cards\nMay I merge PR #62?\nIts conversation is T-41.",
        { task_ref: "T-41" },
      ),
    ];

    const whileWaiting = buildTimelineItems(messages, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([
        [
          "T-41",
          makeTask({
            ref: "T-41",
            status: "waiting",
            waiting_on: "approval",
            waiting_for: "marlow",
            waiting_for_kind: "human",
          }),
        ],
      ]),
    });
    expect(whileWaiting).toHaveLength(2);
    expect(whileWaiting[1]).toMatchObject({
      kind: "activity",
      entry: { kind: "projection", waitingOnMe: true, superseded: false, settled: false },
    });

    const afterApproval = buildTimelineItems(messages, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([["T-41", makeTask({ ref: "T-41", status: "in_progress" })]]),
    });
    expect(afterApproval).toHaveLength(2);
    expect(afterApproval[1]).toMatchObject({
      kind: "activity",
      entry: { kind: "projection", activeWaiting: false, waitingOnMe: false, superseded: false, settled: false },
    });

    // Reassigning the wait to another person or re-asking with a new waiting_event_id stops highlighting the old projection.
    const oldEventProjection = [
      makeMessage(
        2,
        "projection",
        "T-41 waits for a person's answer: Compact cards\nMerge PR #81?\nIts conversation is T-41.",
        { task_ref: "T-41", waiting_event_id: "evt-1" },
      ),
    ];
    const reasked = buildTimelineItems(oldEventProjection, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([
        [
          "T-41",
          makeTask({
            ref: "T-41",
            status: "waiting",
            waiting_on: "answer",
            waiting_for: "marlow",
            waiting_for_kind: "human",
            waiting_event_id: "evt-2",
            waiting_note: "Merge PR #81?",
          }),
        ],
      ]),
    });
    expect(reasked[0]).toMatchObject({
      kind: "activity",
      entry: { kind: "projection", activeWaiting: false, waitingOnMe: false },
    });

    const askedSomeoneElse = buildTimelineItems(oldEventProjection, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([
        [
          "T-41",
          makeTask({
            ref: "T-41",
            status: "waiting",
            waiting_on: "answer",
            waiting_for: "alice",
            waiting_for_kind: "human",
            waiting_event_id: "evt-1",
            waiting_note: "Merge PR #81?",
          }),
        ],
      ]),
    });
    expect(askedSomeoneElse[0]).toMatchObject({
      kind: "activity",
      entry: { kind: "projection", activeWaiting: true, waitingOnMe: false },
    });
  });

  it("counts a Doc's archiving among its updates (T-1599)", () => {
    const folded = buildTimelineItems(
      [makeMessage(1, "event", "Settled D-2 at version 4"), makeMessage(2, "event", "Archived D-2"), makeMessage(3, "event", "D-2 is working again")],
      { newFrom: undefined, myHandle: "marlow", tasksByRef: new Map() },
    );
    expect(folded.map((item) => (item.kind === "activity_group" ? item.summary : item.kind))).toEqual(["3 Doc updates"]);
  });

  it("folds consecutive Doc version events with version range and never crosses the unread divider", () => {
    const docEvents = [
      makeMessage(1, "event", "Changed D-2 to version 10: Tighten intro"),
      makeMessage(2, "event", "Changed D-2 to version 11"),
      makeMessage(3, "event", "Changed D-2 to version 12: Add safety rules"),
      makeMessage(4, "event", "Changed D-2 to version 13"),
      makeMessage(5, "event", "Changed D-2 to version 14"),
    ];

    const splitAtUnread = buildTimelineItems(docEvents, {
      newFrom: 4,
      myHandle: "marlow",
      tasksByRef: new Map(),
    });
    expect(splitAtUnread.map((item) => [item.kind, item.startsNew, item.kind === "activity_group" ? item.summary : ""])).toEqual([
      ["activity_group", false, "3 Doc edits (v10→v12)"],
      ["activity_group", true, "2 Doc edits (v13→v14)"],
    ]);

    const singleTaskGroup = describeActivityGroup([
      {
        kind: "projection",
        message: makeMessage(1, "projection", "T-39 waits for a person's answer: Check PR\nIts conversation is T-39.", {
          task_ref: "T-39",
        }),
        parsed: {
          headline: "",
          ref: "T-39",
          action: "waits for an answer",
          title: "Check PR",
          projectedStatus: "waiting",
          projectedWaitingOn: "answer",
          detail: undefined,
          preview: undefined,
          where: undefined,
        },
        liveTask: undefined,
        superseded: true,
        activeWaiting: false,
        waitingOnMe: false,
        settled: true,
      },
      {
        kind: "projection",
        message: makeMessage(2, "projection", "T-39 is done: Check PR", { task_ref: "T-39" }),
        parsed: {
          headline: "",
          ref: "T-39",
          action: "is done",
          title: "Check PR",
          projectedStatus: "done",
          projectedWaitingOn: undefined,
          detail: undefined,
          preview: undefined,
          where: undefined,
        },
        liveTask: makeTask({ ref: "T-39", status: "done" }),
        superseded: false,
        activeWaiting: false,
        waitingOnMe: false,
        settled: true,
      },
    ]);
    expect(singleTaskGroup).toBe("2 Task updates · T-39 · Done");
  });

  it("buckets chat origin message ids deterministically by conv_seq and batches projected Task refs", () => {
    const messages = [
      makeMessage(49, "chat", "a", { id: "uuid-49" }),
      makeMessage(50, "projection", "T-12 is done: x", { id: "uuid-50", task_ref: "T-12" }),
      makeMessage(51, "chat", "b", { id: "uuid-51" }),
      makeMessage(52, "projection", "T-3 is done: y", { id: "uuid-52", task_ref: "T-3" }),
    ];
    expect(originMessageBatches(messages, 50)).toEqual([
      { bucket: 0, ids: ["uuid-49"] },
      { bucket: 1, ids: ["uuid-51"] },
    ]);
    expect(timelineTaskRefBatches(messages)).toEqual([["T-3", "T-12"]]);
  });

  it("buckets origin message ids by as many as the server takes at once unless told otherwise", () => {
    const messages = Array.from({ length: 101 }, (_, index) => makeMessage(index + 1, "chat", "x", { id: `uuid-${index + 1}` }));
    const batches = originMessageBatches(messages);
    expect(MAX_ORIGIN_MESSAGES_QUERIED).toBe(100);
    expect(batches.map(({ bucket, ids }) => [bucket, ids.length, ids[0], ids.at(-1)])).toEqual([
      [0, 100, "uuid-1", "uuid-100"],
      [1, 1, "uuid-101", "uuid-101"],
    ]);
  });

  it("folds consecutive Pier builds in channels and keeps each PR with its build even for the same Task", () => {
    const options = { channel: true, newFrom: undefined, myHandle: "ada", timeZone: "UTC", tasksByRef: new Map() };
    const releases = Array.from({ length: 8 }, (_, i) => releaseEvent(i + 1));
    expect(buildTimelineItems(releases, options)).toMatchObject([{
      kind: "activity_group", summary: "8 releases", id: releases[0]!.id,
      entries: releases.map(({ conv_seq }) => ({
        release: { version: `aaaaaa${conv_seq}`, tasks: [{ ref: "T-3", prs: `PR #${conv_seq}` }] },
      })),
    }]);
    const pair = [releaseEvent(1), releaseEvent(2)];
    expect(seqs(buildTimelineItems(pair, { ...options, channel: false }))).toEqual([1, 2]);
    expect(seqs(buildTimelineItems(pair, { ...options, readSeqAtOpen: 1 }))).toEqual([1, 2]);
    expect(buildTimelineItems(releases, { ...options, newFrom: 3 })).toMatchObject([
      { summary: "2 releases", startsNew: false }, { summary: "6 releases", startsNew: true },
    ]);
    expect(seqs(buildTimelineItems([releaseEvent(1), { ...releaseEvent(2), created_at: "2026-12-08T01:00:00Z" }], options))).toEqual([1, 2]);
    expect(seqs(buildTimelineItems([releaseEvent(1), releaseEvent(3)], options))).toEqual([1, 3]);
    for (const between of [
      makeMessage(3, "chat", "Which one?"),
      makeMessage(3, "event", "sees acme/shop live at bbbbbbb (production). From Tasks here: T-3 (PR #3).", { by_server: true }),
      makeMessage(3, "event", "the worktree at /w/T-3/pier was removed; its branch pier/T-3 stays in /r/pier"),
    ]) {
      expect(seqs(buildTimelineItems([...pair, between, releaseEvent(4), releaseEvent(5)], options)))
        .toEqual(["activity_group", between.kind === "chat" ? "chat" : 3, "activity_group"]);
    }
  });

  it("folds consecutive deployments of one repository in one environment, apart from any others and from Pier's own builds", () => {
    const options = { channel: true, newFrom: undefined, myHandle: "ada", timeZone: "UTC", tasksByRef: new Map() };
    const run = [deploy(1), deploy(2), deploy(3)];
    expect(buildTimelineItems(run, options)).toMatchObject([{
      kind: "activity_group", summary: "3 deploys", id: run[0]!.id,
      entries: [1, 2, 3].map((seq) => ({ release: { repo: "acme/shop", environment: "production", version: String(seq).repeat(7) } })),
    }]);
    expect(seqs(buildTimelineItems(run, { ...options, channel: false }))).toEqual([1, 2, 3]);
    for (const other of [deploy(4, "acme/blog"), deploy(4, "acme/shop", "staging"), releaseEvent(4)]) {
      expect(seqs(buildTimelineItems([...run, other, deploy(5), deploy(6)], options))).toEqual(["activity_group", 4, "activity_group"]);
    }
    expect(buildTimelineItems(run, { ...options, newFrom: 3 })).toMatchObject([
      { summary: "2 deploys", startsNew: false }, { kind: "activity", startsNew: true },
    ]);
    expect(seqs(buildTimelineItems(run, { ...options, readSeqAtOpen: 1 }))).toEqual([1, "activity_group"]);
    // The day's record of merged pull requests has a thread of its own, so it keeps its place between two runs.
    for (const between of [
      makeMessage(4, "chat", "Which one?"),
      makeMessage(4, "event", "acme/shop: pull requests merged or closed on 2026-12-28 (UTC).", { by_server: true }),
    ]) {
      expect(seqs(buildTimelineItems([...run, between, deploy(5), deploy(6)], options)))
        .toEqual(["activity_group", between.kind === "chat" ? "chat" : 4, "activity_group"]);
    }
  });

  it("fills release titles from the timeline's Tasks and looks up every Task a release names", () => {
    const message = makeMessage(1, "event", "is live at 45ba7a1, with 4 new pull requests. From Tasks here: T-3 (PRs #2, #4), T-12 (PR #1).", { by_server: true });
    const [item] = buildTimelineItems([message], {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([["T-3", makeTask({ ref: "T-3", title: "Fix uploads" })]]),
    });
    expect(timelineTaskRefBatches([message])).toEqual([["T-3", "T-12"]]);
    if (item?.kind !== "activity" || item.entry.kind !== "event" || !item.entry.release) throw new Error("Expected a release.");
    const { tasks } = item.entry.release;
    expect(tasks).toEqual([
      { ref: "T-3", prs: "PRs #2, #4", title: "Fix uploads" },
      { ref: "T-12", prs: "PR #1", title: undefined },
    ]);
  });

  it("keeps the New divider on the update it falls on, even one an ending would fold in, and keeps Doc review comments in full between folded edit bursts", () => {
    const threadUpdates = [
      makeMessage(1, "projection", "T-39 waits for a person's answer: PR check\nReady?\nIts conversation is T-39.", { task_ref: "T-39" }),
      makeMessage(2, "projection", "T-39 is done: PR check\nMerged.", { task_ref: "T-39" }),
      makeMessage(3, "projection", "T-40 waits for a person's answer: SidePane\nReady?\nIts conversation is T-40.", { task_ref: "T-40" }),
      makeMessage(4, "projection", "T-40 is done: SidePane\nMerged.", { task_ref: "T-40" }),
    ];
    const timeline: Timeline = {
      conversation: { id: "c-1", kind: "thread", name: null, target: "#dev:7" },
      messages: threadUpdates,
      hasEarlier: false,
      readSeqAtOpen: 2,
    };
    const newFrom = firstNewSeq(timeline, "u-marlow");
    expect(newFrom).toBe(3);

    const splitItems = buildTimelineItems(threadUpdates, {
      newFrom,
      readSeqAtOpen: timeline.readSeqAtOpen,
      myHandle: "marlow",
      tasksByRef: new Map([
        ["T-39", makeTask({ ref: "T-39", status: "done" })],
        ["T-40", makeTask({ ref: "T-40", status: "done" })],
      ]),
    });
    expect(splitItems.map((item) => [item.kind, item.startsNew, item.kind === "activity" ? item.entry.message.conv_seq : 0])).toEqual([
      ["activity", false, 2],
      ["activity", true, 3],
      ["activity", false, 4],
    ]);

    const docConversation = [
      makeMessage(1, "event", "Changed D-2 to version 2: Add intro"),
      makeMessage(2, "event", "Changed D-2 to version 3: Add rules"),
      makeMessage(3, "chat", 'A comment on D-2 (version 3) for @pick:\n\n[1] on "Line two":\nClarify isolated Postgres.', {
        sender_id: "u-marlow",
        sender_handle: "marlow",
      }),
      makeMessage(4, "event", "Changed D-2 to version 4: Address review"),
      makeMessage(5, "event", "Changed D-2 to version 5: Polish wording"),
    ];
    const docItems = buildTimelineItems(docConversation, {
      newFrom: undefined,
      readSeqAtOpen: 5,
      myHandle: "marlow",
      tasksByRef: new Map(),
    });
    expect(
      docItems.map((item) =>
        item.kind === "activity_group" ? ["group", item.summary] : [item.kind, item.kind === "chat" ? item.message.conv_seq : 0],
      ),
    ).toEqual([
      ["group", "2 Doc edits (v2→v3)"],
      ["chat", 3],
      ["group", "2 Doc edits (v4→v5)"],
    ]);
  });

  it("parses channel mention-join events and keeps them standalone instead of folding them under Task updates", () => {
    expect(parseJoinEvent("added @v50 to #dev")).toEqual({ handles: ["v50"], channel: "dev" });
    expect(parseJoinEvent("added @keel, @v50 to #secret-ops")).toEqual({ handles: ["keel", "v50"], channel: "secret-ops" });
    expect(parseJoinEvent("todo → in progress")).toBeUndefined();

    const messages = [
      makeMessage(1, "projection", "T-39 is done: Check PR", { task_ref: "T-39" }),
      makeMessage(2, "event", "added @v50 to #secret", { sender_handle: "marlow" }),
      makeMessage(3, "event", "Changed D-2 to version 4"),
      makeMessage(4, "event", "Changed D-2 to version 5"),
    ];
    const items = buildTimelineItems(messages, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([["T-39", makeTask({ ref: "T-39", status: "done" })]]),
    });
    expect(
      items.map((item) =>
        item.kind === "activity_group"
          ? ["group", item.summary]
          : item.kind === "activity"
            ? ["activity", item.entry.message.content]
            : ["chat", item.message.content],
      ),
    ).toEqual([
      ["activity", "T-39 is done: Check PR"],
      ["activity", "added @v50 to #secret"],
      ["group", "2 Doc edits (v4→v5)"],
    ]);
  });

  it("keeps each thing the server said went live standalone, also two in a row", () => {
    const live = (seq: number) => makeMessage(seq, "event", `is live at ${seq}`, { by_server: true, sender_handle: "marlow" });
    const messages = [
      makeMessage(1, "event", "todo → in progress"),
      live(2),
      live(3),
      makeMessage(4, "event", "in progress → done"),
      makeMessage(5, "event", "Changed D-2 to version 5"),
    ];
    const items = buildTimelineItems(messages, { newFrom: undefined, myHandle: "marlow", tasksByRef: new Map() });
    expect(
      items.map((item) =>
        item.kind === "activity_group" ? `group of ${item.entries.length}` : item.kind === "activity" ? item.entry.message.content : "chat",
      ),
    ).toEqual(["todo → in progress", "is live at 2", "is live at 3", "group of 2"]);
  });

  it("keeps an answer to what a Task asked standalone, such as what was chosen on a card of questions (T-473)", () => {
    const answer = 'answered: 1. Merge now? → "Yes"\n2. Which docs? → "README"; waiting → in progress';
    const messages = [
      makeMessage(1, "event", "in progress → waiting; waits for a person's answer from @ada: Two questions"),
      // Something between them keeps the answer's own row (T-914).
      makeMessage(2, "event", "renamed to: Two questions"),
      makeMessage(3, "event", answer),
      makeMessage(4, "event", "Changed D-2 to version 5"),
    ];
    const items = buildTimelineItems(messages, { newFrom: undefined, myHandle: "ada", tasksByRef: new Map() });
    expect(
      items.map((item) =>
        item.kind === "activity_group" ? `group of ${item.entries.length}` : item.kind === "activity" ? item.entry.message.content : "chat",
      ),
    ).toEqual(["in progress → waiting; waits for a person's answer from @ada: Two questions", "renamed to: Two questions", answer, "Changed D-2 to version 5"]);
  });

  it("shows a reply only inside the request it directly follows, but keeps its row after anything else, a new day or the unread line (T-914)", () => {
    const ask = makeMessage(1, "event", "in progress → waiting; waits for an answer from @ada: Which order?", { created_at: "2026-12-07T09:00:00.000Z" });
    const answer = (seq: number, at = "2026-12-07T09:03:00.000Z") => makeMessage(seq, "event", "answered: by date; waiting → in progress", { sender_handle: "ada", created_at: at });
    const options = { newFrom: undefined, myHandle: "ada", tasksByRef: new Map(), timeZone: "UTC" };

    const together = buildTimelineItems([ask, answer(2)], options);
    expect(seqs(together)).toEqual([1]);
    expect(together[0]).toMatchObject({ entry: { handoff: { absorbed: true, adjacent: true, reply: { seq: 2, handle: "ada", wait: { text: "by date" } } } } });

    const apart = buildTimelineItems([ask, makeMessage(2, "chat", "Reading it now"), answer(3)], options);
    expect(seqs(apart)).toEqual([1, "chat", 3]);
    expect(apart[0]).toMatchObject({ entry: { handoff: { reply: { seq: 3 } } } });
    expect(apart[2]).toMatchObject({ entry: { handoff: { request: { seq: 1, excerpt: "Which order?" } } } });
    expect(apart[0]?.kind === "activity" && apart[0].entry.kind === "event" && apart[0].entry.handoff?.absorbed).toBeFalsy();

    // The unread line and a day divider need the reply's own row; the request still shows the answer.
    expect(seqs(buildTimelineItems([ask, answer(2)], { ...options, newFrom: 2 }))).toEqual([1, 2]);
    const nextDay = buildTimelineItems([ask, answer(2, "2026-12-08T01:00:00.000Z")], options);
    expect(seqs(nextDay)).toEqual([1, 2]);
    expect(nextDay[1]).toMatchObject({ dayDivider: expect.any(String), entry: { handoff: { request: { seq: 1 } } } });
  });

  it("inserts cross-day dividers (Today / Yesterday / date), breaks continued chat and activity groups across midnight, and formats HH:mm", () => {
    const now = new Date(2026, 11, 7, 14, 30, 0);
    const prevYear = new Date(2025, 11, 20, 10, 5, 0).toISOString();
    const olderThisYear = new Date(2026, 10, 30, 23, 50, 0).toISOString();
    const decFirst = new Date(2026, 11, 1, 0, 2, 0).toISOString();
    const yesterdayLate = new Date(2026, 11, 6, 23, 58, 0).toISOString();
    const todayEarly = new Date(2026, 11, 7, 0, 1, 0).toISOString();
    const todayFollowUp = new Date(2026, 11, 7, 0, 3, 0).toISOString();

    expect(formatDayDivider(todayEarly, now)).toBe("Today");
    expect(formatDayDivider(yesterdayLate, now)).toBe("Yesterday");
    expect(formatDayDivider(olderThisYear, now)).not.toContain("2026");
    expect(formatDayDivider(prevYear, now)).toContain("2025");
    expect(formatHourMinute(yesterdayLate)).toBe("23:58");
    expect(formatHourMinute(todayEarly)).toBe("00:01");

    const messages = [
      makeMessage(1, "chat", "Old year note", { created_at: prevYear }),
      makeMessage(2, "event", "Changed D-2 to version 2", { created_at: olderThisYear }),
      makeMessage(3, "event", "Changed D-2 to version 3", { created_at: decFirst }),
      makeMessage(4, "chat", "Right before midnight", { created_at: yesterdayLate }),
      // Only 3 minutes after message 4 from the same sender, but across local midnight:
      makeMessage(5, "chat", "Right after midnight", { created_at: todayEarly }),
      makeMessage(6, "chat", "Same breath on today", { created_at: todayFollowUp }),
    ];

    const items = buildTimelineItems(messages, {
      newFrom: 5,
      myHandle: "marlow",
      tasksByRef: new Map(),
      now,
    });

    expect(
      items.map((item) => ({
        kind: item.kind,
        dayDivider: item.dayDivider,
        startsNew: item.startsNew,
        continued: item.kind === "chat" ? item.continued : undefined,
      })),
    ).toEqual([
      { kind: "chat", dayDivider: undefined, startsNew: false, continued: false },
      { kind: "activity", dayDivider: formatDayDivider(olderThisYear, now), startsNew: false, continued: undefined },
      { kind: "activity", dayDivider: formatDayDivider(decFirst, now), startsNew: false, continued: undefined },
      { kind: "chat", dayDivider: "Yesterday", startsNew: false, continued: false },
      { kind: "chat", dayDivider: "Today", startsNew: true, continued: false },
      { kind: "chat", dayDivider: undefined, startsNew: false, continued: true },
    ]);
  });
});

/** The event a wake of the sender's own left when it came back. */
const back = (seq: number, wake: number, extra: Partial<MessageDto> = {}) =>
  makeMessage(seq, "event", `is back, as it comes every 1 h (wake ${wake}): look for a new release`, { wake_return: wake, ...extra });
const timeline = (messages: MessageDto[]) =>
  buildTimelineItems(messages, { newFrom: undefined, myHandle: "ada", tasksByRef: new Map(), now: new Date("2026-12-06T23:00:00Z"), timeZone: "UTC" });

describe("an agent's wakes coming back again and again (T-629)", () => {
  it("fold into one row that says how often and which wakes", () => {
    const items = timeline([back(1, 522), back(2, 528), back(3, 522)]);
    expect(items.map((item) => (item.kind === "activity_group" ? [item.kind, item.summary, item.entries.length] : [item.kind]))).toEqual([
      ["activity_group", "Came back 3 times · wakes 522, 528", 3],
    ]);
  });

  it("are said by kind when another agent's or another kind of event is among them", () => {
    expect(describeActivityGroup(timeline([back(1, 522), back(2, 600, { sender_id: "a-keel" })]).flatMap((item) => (item.kind === "activity_group" ? item.entries : [])))).toBe(
      "Came back ×2",
    );
  });
});

const summaryOf = (contents: string[]) =>
  timeline(contents.map((content, index) => makeMessage(index + 1, "event", content))).flatMap((item) => (item.kind === "activity_group" ? [item.summary] : []));

const removal = (seq: number, member: string, extra: Partial<MessageDto> = {}) =>
  makeMessage(seq, "event", `removed @${member} from #home`, extra);
const groupedEntries = (...messages: MessageDto[]) => timeline(messages).flatMap((item) => item.kind === "activity_group" ? item.entries : []);

describe("the members removed from a channel (T-1003)", () => {
  it("names the actor and removed members in order, keeping the rest behind the fold", () => {
    const first = removal(1, "fin");
    const second = removal(2, "bay");
    const third = removal(3, "c-3");
    expect(groupedRemovals(groupedEntries(first, second))).toEqual({ by: "pick", members: "fin and bay" });
    expect(groupedRemovals(groupedEntries(first, second, third))).toEqual({ by: "pick", members: "fin, bay and c-3" });
    expect(groupedRemovals(groupedEntries(first, second, third, removal(4, "leaf")))).toEqual({ by: "pick", members: "fin, bay, c-3 and 1 more" });
  });

  it("does not attribute mixed actions, channels or server records to one actor", () => {
    for (const other of [
      removal(2, "bay", { sender_id: "a-lee", sender_handle: "lee" }),
      removal(2, "bay", { by_server: true }),
      makeMessage(2, "event", "removed @bay from #elsewhere"),
      makeMessage(2, "event", "left #home"),
      makeMessage(2, "event", "removed @bay from #home; set @leaf to watch #home"),
      makeMessage(2, "event", "removed the guide of #home"),
    ]) {
      expect(groupedRemovals(groupedEntries(removal(1, "fin"), other))).toBeUndefined();
    }
  });
});

describe("a fold of other events (T-706)", () => {
  it("says what kinds of events it holds", () => {
    // A return set and its coming back are one row of their own (T-920); returns whose setting is not loaded fold.
    expect(summaryOf([
      "will come back here at 2026-12-14 12:55 UTC, in 30 min (wake 757): PR #425: rebase",
      "is back, as it said at 2026-12-14 12:25 UTC (wake 757): PR #425: rebase",
    ])).toEqual([]);
    expect(summaryOf([
      "is back, as it said at 2026-12-14 12:25 UTC (wake 757): PR #425: rebase",
      "todo → in progress",
    ])).toEqual(["Came back · todo → in progress"]);
    expect(summaryOf([
      "in progress → done; merged: o/r#425 (3dfaefb); result: shipped",
      "the worktree at /w/T-693/pier was removed; its branch pier/T-693 stays in /r/pier",
    ])).toEqual(["In progress → done · shipped"]);
    expect(summaryOf(["something new", "the worktree at /w/T-1/r was left in place because it has changes"])).toEqual(["2 events"]);
    expect(summaryOf(["todo → in progress", "works in /Users/me/.pier/worktrees/T-9/pier, on branch pier/T-9 of /Users/me/space/pier"]))
      .toEqual(["Todo → in progress · started coding"]);
    expect(summaryOf(["something new", "something else"])).toEqual(["2 events"]);
  });
});

/** T-693's pull request events as they were said, with the two other events between them. */
const T693 = [
  "watches acme/app#425 (https://github.com/acme/app/pull/425) for T-7: when its checks finish, Codex reviews it, or it is merged or closed, it is said here and whoever has the Task is woken. No pier wake is needed for these.",
  "sees Codex's code review of acme/app#425 at 5d7c009: it found nothing.",
  "sees Codex's security review of acme/app#425 at 5d7c009: it is done.",
  "sees the checks on acme/app#425 fail at 5d7c009: check (failure).",
  "sees the checks on acme/app#425 fail at 56c9944: check (failure).",
  "sees the checks on acme/app#425 fail at 2a719a0: check (failure).",
  "@will come back here at 2026-12-14 12:55 UTC, in 30 min (wake 757): rebase",
  "@is back, as it said at 2026-12-14 12:25 UTC (wake 757): rebase",
  "sees the checks on acme/app#425 pass at 269f8cc: all 4 checks GitHub listed at the time. Checks not created by then are not counted: before merging, make sure the required ones are among them.",
  "sees Codex's code review of acme/app#425 at 269f8cc: it found nothing.",
  "sees Codex's security review of acme/app#425 at 269f8cc: it is done.",
  "sees Codex's code review of acme/app#425 at 28beb42: it found nothing.",
  "sees Codex's security review of acme/app#425 at 28beb42: it is done.",
  "sees the checks on acme/app#425 pass at 28beb42: all 4 checks GitHub listed at the time. Checks not created by then are not counted: before merging, make sure the required ones are among them.",
];

const prEvent = (seq: number, content: string): MessageDto =>
  content.startsWith("@") ? makeMessage(seq, "event", content.slice(1)) : makeMessage(seq, "event", content, { by_server: true });

describe("a run of pull request events in the timeline (T-706)", () => {
  it("folds into a row that says where the pull request stands, apart from other events", () => {
    expect(timeline(T693.map((content, index) => prEvent(index + 1, content))).map((item) => (item.kind === "activity_group" ? item.summary : item.kind))).toEqual([
      "PR #425 · checks failed: check · 6 updates",
      // The return set, showing that it came back right after.
      "activity",
      // Said again only where it changed since the row above.
      "PR #425 · checks 4/4 ✓ · Codex ✓ · 6 updates",
    ]);
  });
});

/** T-909's two pull requests as they were said, with what the agent said between their events. */
const T909 = [
  "watches rubycatco/pier#502 for T-909 (https://github.com/rubycatco/pier/pull/502): checks, Codex reviews and merge or close are posted here and wake whoever has the Task. No pier wake needed.",
  "rubycatco/pier#502: Codex code review at 1b9af0f found nothing.",
  "chat: 已提交",
  "rubycatco/pier#502: Codex security review at 1b9af0f is done.",
  "rubycatco/pier#502: checks pass at 1b9af0f (4/4).",
  "chat: CI 绿了",
  "@will come back here at 2026-12-15 21:13 UTC, in 15 min (wake 879): 核对上线",
  "rubycatco/pier#502 merged as 676b54e. If that was all of T-909's work: pier task done T-909 \"…\"",
  "@is back, as it said at 2026-12-15 20:58 UTC (wake 879): 核对上线",
  "watches rubycatco/pier#505 for T-909 (https://github.com/rubycatco/pier/pull/505): checks, Codex reviews and merge or close are posted here and wake whoever has the Task. No pier wake needed.",
  "rubycatco/pier#505: checks fail at 046cb66. Failed: check, e2e (timed out).",
  "chat: 修一下",
  "rubycatco/pier#505: checks pass at 046cb66 (4/4).",
  "rubycatco/pier#505 merged as 590af15. If that was all of T-909's work: pier task done T-909 \"…\"",
  "chat: 等发布",
  "is live at v161 (590af15), with PRs #502, #505 of this Task.",
];
const t909 = (contents: readonly string[]) =>
  timeline(contents.map((content, index) => (content.startsWith("chat: ") ? makeMessage(index + 1, "chat", content.slice(6)) : prEvent(index + 1, content))));
const rows = (items: readonly TimelineItem[]) =>
  items.map((item) => (item.kind === "activity_group" ? (item.prs === undefined ? item.summary : describePrStates(item.prs)) : item.kind === "chat" ? "chat" : item.entry.kind === "event" ? item.entry.said ?? item.entry.message.content : item.entry.message.content));

describe("one short row per pull request (T-919)", () => {
  it("says a pull request's state even for one event of it, and after chat only what changed", () => {
    expect(rows(t909(T909))).toEqual([
      "PR #502 · Codex code ✓",
      "chat",
      "PR #502 · checks 4/4 ✓ · Codex ✓",
      "chat",
      "will come back here at 2026-12-15 21:13 UTC, in 15 min (wake 879): 核对上线",
      "PR #502 · merged 676b54e",
      "is back, as it said at 2026-12-15 20:58 UTC (wake 879): 核对上线",
      "PR #505 · checks failed: check, e2e (timed out)",
      "chat",
      "PR #505 · checks 4/4 ✓ · merged 590af15",
      "chat",
      "PR #502 · live 590af15; PR #505 · live 590af15",
    ]);
  });

  it("says the whole state of a lone event of a pull request it has not shown yet", () => {
    const [row] = t909([T909[7]!]);
    expect(row).toMatchObject({ kind: "activity_group", entries: [{ said: "rubycatco/pier#502 merged as 676b54e." }] });
    expect(rows([row!])).toEqual(["PR #502 · merged 676b54e"]);
    expect(rows(t909([T909[15]!]))).toEqual(["PR #502 · live 590af15; PR #505 · live 590af15"]);
    expect(rows(t909([0, 1, 3, 4, 7, 15].map((index) => T909[index]!))))
      .toEqual(["PR #502 · checks 4/4 ✓ · Codex ✓ · merged 676b54e · live 590af15; PR #505 · live 590af15"]);
  });

  it("names the repository only when the timeline has more than one", () => {
    const other = "acme/lib#9: checks pass at 1234567 (2/2).";
    expect(rows(t909([T909[4]!, "chat: hi", other]))).toEqual(["rubycatco/pier#502 · checks 4/4 ✓", "chat", "acme/lib#9 · checks 2/2 ✓"]);
  });

  it("puts another repository's deployment on that repository's pull request, though another has the same number (T-1305)", () => {
    expect(rows(t909([
      "watches rubycatco/pier#502 for T-909 (https://github.com/rubycatco/pier/pull/502): checks, Codex reviews and merge or close are posted here and wake whoever has the Task. No pier wake needed.",
      "watches acme/shop#502 for T-909 (https://github.com/acme/shop/pull/502): checks, Codex reviews and merge or close are posted here and wake whoever has the Task. No pier wake needed.",
      "acme/shop#502 merged as 3b90c62. If that was all of T-909's work: pier task done T-909 \"…\"",
      "chat: 等上线",
      "sees acme/shop live at 3b90c62 (production), with PR #502 of this Task.",
    ]))).toEqual(["rubycatco/pier#502 · watched; acme/shop#502 · merged 3b90c62", "chat", "acme/shop#502 · live 3b90c62"]);
    // Alone, it names its repository's pull request, not a bare number.
    expect(rows(t909(["sees Acme/Shop live at 3b90c62 (production), with PRs #7, #9 of this Task."]))).toEqual(["PR #7 · live 3b90c62; PR #9 · live 3b90c62"]);
  });

  it("keeps the server's own build off another repository's pull request of the same number, whichever is said first (T-1305)", () => {
    const elsewhere = "sees acme/shop live at 3b90c62 (production), with PR #502 of this Task.";
    const own = "is live at v161 (2fa718c), with PR #502 of this Task.";
    expect(rows(t909([elsewhere, own]))).toEqual(["acme/shop#502 · live 3b90c62; PR #502 · live 2fa718c"]);
    expect(rows(t909([own, elsewhere]))).toEqual(["PR #502 · live 2fa718c; acme/shop#502 · live 3b90c62"]);
    // In rows apart, and with the server's own pull request watched: each build stays on its own.
    const watched = "watches rubycatco/pier#502 for T-909 (https://github.com/rubycatco/pier/pull/502): checks, Codex reviews and merge or close are posted here and wake whoever has the Task. No pier wake needed.";
    expect(rows(t909([elsewhere, "chat: 两边都上了吗", own]))).toEqual(["acme/shop#502 · live 3b90c62", "chat", "PR #502 · live 2fa718c"]);
    expect(rows(t909([watched, elsewhere, "chat: 两边都上了吗", own]))).toEqual([
      "rubycatco/pier#502 · watched; acme/shop#502 · live 3b90c62",
      "chat",
      "rubycatco/pier#502 · live 2fa718c",
    ]);
  });

  it("reads the wording said before T-706 the same way", () => {
    expect(rows(t909([
      "sees the checks on acme/app#425 fail at 5d7c009: check (failure).",
      "chat: 修一下",
      "sees the checks on acme/app#425 pass at 269f8cc: all 4 checks GitHub listed at the time. Checks not created by then are not counted.",
      "sees acme/app#425 merged as 3dfaefb. If that was all of T-7's work, close it: pier task done T-7 \"…\"",
    ]))).toEqual(["PR #425 · checks failed: check", "chat", "PR #425 · checks 4/4 ✓ · merged 3dfaefb"]);
  });
});

const event = (seq: number, content: string) => makeMessage(seq, "event", content);

describe("housekeeping events (T-919)", () => {
  const removed = "the worktree at /Users/me/.pier/worktrees/T-9/pier was removed; its branch pier/T-9 stays in /Users/me/space/pier";
  const notWoken = "did not wake @tibo, @linus with [12]: it is hop 4 since a person's message, and Tasks stop at 4. A person's message starts the count over.";

  it("says where a Task started coding by its branch, not its worktree's path", () => {
    expect(rows(timeline([event(1, "works in /Users/me/.pier/worktrees/T-9/pier, on branch pier/T-9 of /Users/me/space/pier")])))
      .toEqual(["started coding · branch pier/T-9"]);
  });

  it("rides along with the activity before it, or else the activity after it", () => {
    const items = timeline([event(1, "todo → in progress"), event(2, "waiting → in progress"), makeMessage(3, "chat", "hi"), event(4, "in progress → done; result: ok"), event(5, removed)]);
    expect(rows(items)).toEqual(["Todo → in progress · waiting → in progress", "chat", "In progress → done · ok"]);
    const after = timeline([makeMessage(1, "chat", "hi"), event(2, notWoken), event(3, "is back, as it said at 2026-12-15 21:13 UTC (wake 1): x")]);
    expect(rows(after)).toEqual(["chat", "Came back"]);
    expect(after[1]).toMatchObject({ kind: "activity_group", entries: [{ said: "did not wake @tibo, @linus (hop 4)" }, {}] });
    const lead = timeline([prEvent(1, "@" + notWoken), prEvent(2, T909[4]!)]);
    expect(rows(lead)).toEqual(["PR #502 · checks 4/4 ✓"]);
  });

  it("keeps a row of its own, said short, with no activity next to it", () => {
    expect(rows(timeline([makeMessage(1, "chat", "hi"), event(2, notWoken), makeMessage(3, "chat", "yo")]))).toEqual(["chat", "did not wake @tibo, @linus (hop 4)", "chat"]);
    expect(rows(timeline([event(1, "did not wake @x with [3]: it is archived.")]))).toEqual(["did not wake @x (archived)"]);
  });
});

describe("a return set and a Task needed first, with how each ended (T-920)", () => {
  const set = event(1, "will come back here at 2026-12-15 21:13 UTC, in 15 min (wake 879): 核对上线");
  const isBack = (seq: number) => event(seq, "is back, as it said at 2026-12-15 20:58 UTC (wake 879): 核对上线");

  it("shows an outcome right after its request inside the request's row only", () => {
    const items = timeline([set, isBack(2)]);
    expect(seqs(items)).toEqual([1]);
    expect(items[0]).toMatchObject({ kind: "activity", entry: { follow: { absorbed: true, absorbedSeq: 2, ends: [{ outcome: { seq: 2, kind: "back" } }] } } });
  });

  it("keeps the request on a row of its own and the outcome at its own time when something is between them", () => {
    const items = timeline([
      event(1, "now needs T-865 first"),
      event(2, "in progress → waiting; waits for something outside Pier: T-865"),
      makeMessage(3, "chat", "waiting on T-865"),
      event(4, "T-865, which this needed first, is done. Nothing holds this up now."),
      event(5, "waiting → in progress"),
    ]);
    expect(seqs(items)).toEqual([1, 2, "chat", "activity_group"]);
    expect(items[0]).toMatchObject({ entry: { follow: { start: { kind: "needs", tasks: ["T-865"] }, ends: [{ task: "T-865", outcome: { seq: 4, kind: "done" } }] } } });
    // The outcome points back up, and folds with the events next to it like any event.
    expect(items[3]).toMatchObject({ entries: [{ follow: { request: { seq: 1, kind: "needs" }, marker: true } }, {}] });
  });

  it("shows a request still open on a row of its own", () => {
    const items = timeline([makeMessage(1, "chat", "hi"), { ...set, conv_seq: 2 }, event(3, "todo → in progress")]);
    expect(seqs(items)).toEqual(["chat", 2, 3]);
    expect(items[1]).toMatchObject({ entry: { follow: { ends: [{}] } } });
  });
});

const at = (time: string) => ({ created_at: `2026-12-16T${time}:00.000Z` });
const projection = (seq: number, content: string, time: string) =>
  makeMessage(seq, "projection", content, { task_ref: content.split(" ")[0], ...at(time) });
const shown = (items: readonly TimelineItem[]) =>
  items.map((item) =>
    item.kind === "activity_group"
      ? ["group", ...item.entries.map((entry) => entry.message.conv_seq)]
      : [item.kind, item.kind === "chat" ? item.message.conv_seq : item.entry.message.conv_seq],
  );

describe("a Task's ending in the conversation it was asked in (T-938)", () => {

  it("shows the ending on a row of its own, with when the Task was created, and no earlier row of that Task", () => {
    const items = buildTimelineItems([
      projection(1, "T-1 was created for @ruby: Receipts", "09:00"),
      makeMessage(2, "chat", "Doing it now", at("09:01")),
      projection(3, "T-2 was created for @ruby: Sidebar", "09:02"),
      projection(4, "T-1 waits for a person's answer: Receipts\nShip it?\nIts conversation is T-1.", "09:05"),
      projection(5, "T-1 is done: Receipts\nReceipts show one tick until read.", "09:24"),
    ], {
      newFrom: undefined,
      myHandle: "marlow",
      timeZone: "UTC",
      tasksByRef: new Map([["T-1", makeTask({ ref: "T-1", status: "done" })], ["T-2", makeTask({ ref: "T-2", status: "in_progress" })]]),
    });
    // T-2 is still open: its creation stays. T-1's creation and question are said by its ending.
    expect(shown(items)).toEqual([["chat", 2], ["activity", 3], ["activity", 5]]);
    // A link to the creation or the question shows the ending's row.
    expect(items[2]).toMatchObject({ kind: "activity", entry: { createdAt: "2026-12-16T09:00:00.000Z", folded: [1, 4] } });
    expect(items[1]?.kind === "activity" && items[1].entry.kind === "projection" ? items[1].entry.createdAt : "missing").toBeUndefined();
  });

  it("keeps an earlier row of the Task that carries a day divider, and says no creation time it did not see", () => {
    const items = buildTimelineItems([
      makeMessage(1, "chat", "Please ship it", { created_at: "2026-12-15T09:00:00.000Z" }),
      projection(2, "T-1 waits for a person's answer: Receipts\nShip it?\nIts conversation is T-1.", "09:05"),
      projection(3, "T-1 is done: Receipts\nShipped.", "09:24"),
    ], { newFrom: undefined, myHandle: "marlow", timeZone: "UTC", tasksByRef: new Map([["T-1", makeTask({ ref: "T-1", status: "done" })]]) });
    expect(shown(items)).toEqual([["chat", 1], ["activity", 2], ["activity", 3]]);
    expect(items[1]?.dayDivider).toBeDefined();
    expect(items[2]?.kind === "activity" && items[2].entry.kind === "projection" ? items[2].entry.createdAt : "missing").toBeUndefined();
  });

  it("folds nothing into an ending a reopened Task has since left behind", () => {
    const items = buildTimelineItems([
      projection(1, "T-1 was created for @ruby: Receipts", "09:00"),
      projection(2, "T-1 is done: Receipts\nShipped.", "09:24"),
      projection(3, "T-1 waits for a person's answer: Receipts\nAgain?\nIts conversation is T-1.", "10:00"),
    ], {
      newFrom: undefined,
      myHandle: "marlow",
      timeZone: "UTC",
      tasksByRef: new Map([["T-1", makeTask({ ref: "T-1", status: "waiting", waiting_on: "answer", waiting_for: "marlow", waiting_for_kind: "human" })]]),
    });
    expect(shown(items)).toEqual([["group", 1, 2], ["activity", 3]]);
  });

  it("says how a Task ended on the folded row of its own timeline", () => {
    expect(describeActivityGroup([
      { kind: "event", message: makeMessage(1, "event", "waiting → canceled; result: **Not needed**: T-9 already does it.\nMore below.") },
      { kind: "event", message: makeMessage(2, "event", "the worktree at /w/T-1/r was removed; its branch pier/T-1 stays in /r") },
    ])).toBe("Waiting → canceled · Not needed: T-9 already does it.");
  });
});
