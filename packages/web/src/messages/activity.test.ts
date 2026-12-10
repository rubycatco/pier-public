import { describe, expect, it } from "vitest";

import type { MessageDto, TaskDto } from "@pier/shared/protocol";

import {
  buildTimelineItems,
  describeActivityGroup,
  formatDayDivider,
  formatHourMinute,
  originMessageBatches,
  originTaskChips,
  parseJoinEvent,
  projectedTaskRefBatches,
} from "./activity.ts";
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

describe("originTaskChips", () => {
  it("puts Tasks waiting on the signed-in user first in amber, ahead of open and closed Tasks, and clears amber after approval", () => {
    const done = makeTask({ ref: "T-38", status: "done" });
    const working = makeTask({ ref: "T-39", status: "in_progress" });
    const askingAgent = makeTask({
      ref: "T-40",
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "tibo",
      waiting_for_kind: "agent",
    });
    const waitingMe = makeTask({
      ref: "T-41",
      status: "waiting",
      waiting_on: "approval",
      waiting_for: "marlow",
      waiting_for_kind: "human",
    });

    const chips = originTaskChips([done, working, askingAgent, waitingMe], "marlow");
    expect(chips.map((chip) => [chip.ref, chip.statusText, chip.tone, chip.waitingOnMe])).toEqual([
      ["T-41", "Waiting on you", "amber", true],
      ["T-39", "In progress", "sea", false],
      ["T-40", "Asking @tibo", "sea", false],
      ["T-38", "Done ✓", "emerald", false],
    ]);

    // After approval, the Task returns to in_progress without a new projection: amber is withdrawn immediately.
    const approved = makeTask({ ref: "T-41", status: "in_progress" });
    expect(originTaskChips([approved], "marlow")).toEqual([
      {
        ref: "T-41",
        title: "Task T-41",
        statusText: "In progress",
        tone: "sea",
        waitingOnMe: false,
      },
    ]);

    // When waiting_by is populated from the waiting event's author, the origin chip names who is asking.
    const askedByScout = makeTask({
      ref: "T-48",
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "marlow",
      waiting_for_kind: "human",
      waiting_by: "scout",
      waiting_note: "要我合并 PR #81 吗？",
    });
    expect(originTaskChips([askedByScout], "marlow")).toEqual([
      {
        ref: "T-48",
        title: "Task T-48",
        statusText: "@scout asks you",
        tone: "amber",
        waitingOnMe: true,
        promptHeadline: "要我合并 PR #81 吗？",
      },
    ]);
  });
});

describe("buildTimelineItems", () => {
  it("supersedes earlier projections of the same Task and folds consecutive settled projections into one summary row", () => {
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
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "chat" });
    expect(items[1]).toMatchObject({
      kind: "activity_group",
      summary: "4 Task updates · T-14, T-16",
    });
    if (items[1]?.kind === "activity_group") {
      const flags = items[1].entries.map((entry) =>
        entry.kind === "projection" ? [entry.parsed.ref, entry.parsed.action, entry.superseded, entry.waitingOnMe] : [],
      );
      expect(flags).toEqual([
        ["T-14", "waits for an answer", true, false],
        ["T-14", "is done", false, false],
        ["T-16", "waits for an answer", true, false],
        ["T-16", "is done", false, false],
      ]);
    }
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
    expect(projectedTaskRefBatches(messages)).toEqual([["T-3", "T-12"]]);
  });

  it("keeps the New divider between 2 read and 2 unread consecutive updates, folding each side separately, and keeps Doc review comments in full between folded edit bursts", () => {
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
    expect(splitItems.map((item) => [item.kind, item.startsNew, item.kind === "activity_group" ? item.summary : ""])).toEqual([
      ["activity_group", false, "2 Task updates · T-39 · Done"],
      ["activity_group", true, "2 Task updates · T-40 · Done"],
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
