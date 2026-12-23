import { describe, expect, it } from "vitest";

import { DOCS_LISTED_CAP } from "@pier/shared/protocol";
import type { ActorDto, CredentialLimitDto, DocDto, MessageDto, RunDto, TaskDto } from "@pier/shared/protocol";

import {
  boardViewForChannel,
  channelActiveDocs,
  channelActiveTasks,
  channelActiveThreads,
  channelVisibilityCopy,
  deriveAgentLiveStatus,
  describeChannelAttention,
  formatChannelAttentionCounts,
  partitionChannelMembers,
  THREADS_LISTED_CAP,
  type ChannelMemberWithAttention,
} from "./channelDetails.ts";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");

const DEV_HOME = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "channel" as const,
  name: "dev",
  target: "#dev",
};

const OPS_HOME = {
  id: "22222222-2222-4222-8222-222222222222",
  kind: "private" as const,
  name: "ops",
  target: "#ops",
};

function makeRun(partial: Partial<RunDto> & Pick<RunDto, "id" | "agent_handle" | "status">): RunDto {
  return {
    runner_id: "runner-mac",
    runner_name: "mac",
    runtime: "claude",
    for_task: false,
    conversation: null,
    started_at: "2026-12-07T11:50:00.000Z",
    side_question: { available: false, allowed: false, reason: "Not available." },
    ...partial,
  };
}

const live = (runs: readonly RunDto[]) => ({
  me: "marlow", viewerKind: "human" as const, agents: new Set(["max", "tibo"]), runs, queued: [], wakes: [], background: [], tasksFresh: true, now: NOW_MS, zone: "UTC",
});

function makeTask(partial: Partial<TaskDto> & Pick<TaskDto, "id" | "ref" | "title" | "status">): TaskDto {
  return {
    waiting_on: null,
    waiting_note: null,
    waiting_for: null,
    waiting_for_kind: null,
    waiting_event_id: null,
    waiting_since: null,
    decisions: [],
    assignee: "max",
    created_by: "pick",
    home: DEV_HOME,
    workroom_conversation_id: `workroom-${partial.id}`,
    origin_message_id: null,
    labels: {},
    result: null,
    depends_on: [],
    blocked: false,
    workspaces: [],
    created_at: "2026-12-07T11:00:00.000Z",
    updated_at: "2026-12-07T11:30:00.000Z",
    ...partial,
  };
}

function makeDoc(partial: Partial<DocDto> & Pick<DocDto, "id" | "ref" | "title">): DocDto {
  return {
    status: "working",
    version: 1,
    settled_version: null,
    open_comments: 0,
    created_by: "marlow",
    home: DEV_HOME,
    conversation_id: `conv-${partial.id}`,
    created_at: "2026-12-07T11:00:00.000Z",
    updated_at: "2026-12-07T11:30:00.000Z",
    ...partial,
  };
}

function makeMessage(seq: number, sender: string, content: string): MessageDto {
  return {
    id: `m-${seq}`,
    conversation_id: DEV_HOME.id,
    conv_seq: seq,
    sender_id: `u-${sender}`,
    sender_handle: sender,
    kind: "chat",
    content,
    mentions: [],
    created_at: "2026-12-08T10:00:00.000Z",
  };
}

describe("channel attention counts and visibility copy", () => {
  it("formats joined-agent watching and standby counts, omitting when zero agents or absent", () => {
    expect(formatChannelAttentionCounts(undefined)).toBeNull();
    expect(formatChannelAttentionCounts({})).toBeNull();
    expect(formatChannelAttentionCounts({ watching_count: 0, standby_count: 0 })).toBeNull();
    expect(formatChannelAttentionCounts({ watching_count: 0, standby_count: 6 })).toBe("0 watching · 6 standby");
    expect(formatChannelAttentionCounts({ watching_count: 1, standby_count: 5 })).toBe("1 watching · 5 standby");
    expect(formatChannelAttentionCounts({ watching_count: 2, standby_count: 4 })).toBe("2 watching · 4 standby");
  });

  it("says what a new topic wakes and what a mention adds, for the top bar's Details button (T-1193)", () => {
    expect(describeChannelAttention(undefined)).toBeUndefined();
    expect(describeChannelAttention({ watching_count: 0, standby_count: 0 })).toBeUndefined();
    expect(describeChannelAttention({ watching_count: 1, standby_count: 4 })).toBe("Your new topics wake 1 agent. Mention any of the other 4 to wake them too.");
    expect(describeChannelAttention({ watching_count: 2, standby_count: 1 })).toBe("Your new topics wake 2 agents. Mention the other agent to wake it too.");
    expect(describeChannelAttention({ watching_count: 2, standby_count: 0 })).toBe("Your new topics wake 2 agents.");
    expect(describeChannelAttention({ watching_count: 0, standby_count: 1 })).toBe("Your new topics wake no agent. Mention the agent here to wake it.");
    expect(describeChannelAttention({ watching_count: 0, standby_count: 6 })).toBe("Your new topics wake no agent. Mention any of the 6 here to wake them.");
  });

  it("explains public and private channel read visibility and Home inheritance accurately", () => {
    const pub = channelVisibilityCopy("channel");
    expect(pub.label).toBe("Public");
    expect(pub.note).toContain("@mentioned");
    expect(pub.note).toContain("Home");

    const priv = channelVisibilityCopy("private");
    expect(priv).toEqual({
      label: "Private",
      note: "Only channel members can read this channel and its Tasks and Docs.",
    });
  });
});

describe("agent live status and member partitioning", () => {
  const futureLimit: CredentialLimitDto = {
    runner_id: "r1",
    runner_name: "mac",
    runtime: "claude",
    failure: "quota",
    limit_type: "five_hour",
    reason: "5-hour limit reached",
    reset_reported: true,
    until: "2026-12-07T14:00:00.000Z",
    since: "2026-12-07T11:40:00.000Z",
  };

  it("shows 'Working' without a place when an active Run's conversation is hidden, and names visible places", () => {
    expect(
      deriveAgentLiveStatus({
        handle: "scout",
        runs: [makeRun({ id: "r-hidden", agent_handle: "scout", status: "running", conversation: null })],
        channelId: DEV_HOME.id,
        nowMs: NOW_MS,
      }).working,
    ).toEqual({ label: "Working", target: null });

    expect(
      deriveAgentLiveStatus({
        handle: "pick",
        runs: [makeRun({ id: "r-here", agent_handle: "pick", status: "running", conversation: DEV_HOME })],
        channelId: DEV_HOME.id,
        nowMs: NOW_MS,
      }).working,
    ).toEqual({ label: "Working here", target: "#dev" });

    expect(
      deriveAgentLiveStatus({
        handle: "max",
        runs: [
          makeRun({
            id: "r-task",
            agent_handle: "max",
            status: "starting",
            conversation: { id: "t-60", kind: "task", name: null, target: "T-60" },
          }),
        ],
        channelId: DEV_HOME.id,
        nowMs: NOW_MS,
      }).working,
    ).toEqual({ label: "Working on T-60", target: "T-60" });

    // Idle runs do not mark an agent as actively working.
    expect(
      deriveAgentLiveStatus({
        handle: "tibo",
        runs: [makeRun({ id: "r-idle", agent_handle: "tibo", status: "idle", conversation: DEV_HOME })],
        channelId: DEV_HOME.id,
        nowMs: NOW_MS,
      }).working,
    ).toBeNull();
  });

  it("keeps active usage limits while ignoring expired ones", () => {
    const active = deriveAgentLiveStatus({
      handle: "pick",
      usageLimit: futureLimit,
      runs: [],
      nowMs: NOW_MS,
    });
    expect(active.usageLimit).toEqual(futureLimit);

    const expired = deriveAgentLiveStatus({
      handle: "pick",
      usageLimit: { ...futureLimit, until: "2026-12-07T11:59:00.000Z" },
      runs: [],
      nowMs: NOW_MS,
    });
    expect(expired.usageLimit).toBeNull();
  });

  it("splits joined members into Watching agents, On standby agents, and People with actor metadata fallback", () => {
    const members: readonly ChannelMemberWithAttention[] = [
      { handle: "marlow", kind: "human", display_name: "Ann Tam", role: "admin" },
      {
        handle: "pick",
        kind: "agent",
        display_name: "pick",
        role: "member",
        watching: true,
        runtime: "claude",
        description: "Moderates #dev",
        avatar_seed: "pier:pick",
        usage_limit: futureLimit,
      },
      {
        handle: "max",
        kind: "agent",
        display_name: "max",
        role: "member",
        watching: false,
      },
    ];
    const actorsByHandle = new Map<string, ActorDto>([
      [
        "max",
        {
          id: "a-max",
          handle: "max",
          kind: "agent",
          display_name: "max",
          runtime: "antigravity",
          description: "Web UI specialist",
          avatar_seed: "pier:calico",
        },
      ],
    ]);

    const grouped = partitionChannelMembers({
      members,
      actorsByHandle,
      runs: [
        makeRun({
          id: "r-max",
          agent_handle: "max",
          status: "running",
          conversation: { id: "c-t60", kind: "task", name: null, target: "T-60" },
        }),
      ],
      channelId: DEV_HOME.id,
      nowMs: NOW_MS,
    });

    expect(grouped.watchingAgents).toHaveLength(1);
    expect(grouped.watchingAgents[0]).toMatchObject({
      handle: "pick",
      watching: true,
      runtime: "claude",
      description: "Moderates #dev",
      avatarSeed: "pier:pick",
      status: { working: null, usageLimit: futureLimit },
    });
    expect(grouped.standbyAgents).toHaveLength(1);
    expect(grouped.standbyAgents[0]).toMatchObject({
      handle: "max",
      watching: false,
      runtime: "antigravity",
      description: "Web UI specialist",
      avatarSeed: "pier:calico",
      status: { working: { label: "Working on T-60", target: "T-60" }, usageLimit: null },
    });
    expect(grouped.people).toEqual([{ handle: "marlow", displayName: "Ann Tam", avatarSeed: null }]);
  });
});

describe("channel active Tasks, Docs, and Open in Board view", () => {
  it("merges waiting-on-me Tasks without duplicates, filters to waiting/in_progress in this channel, and pins waiting-on-me first", () => {
    const waitingMineOld = makeTask({
      id: "t-5",
      ref: "T-5",
      title: "Approve migration",
      status: "waiting",
      waiting_on: "approval",
      waiting_for: "marlow",
      waiting_for_kind: "human",
    });
    const inProgress = makeTask({
      id: "t-60",
      ref: "T-60",
      title: "Channel Details panel",
      status: "in_progress",
    });
    const askingAgent = makeTask({
      id: "t-59",
      ref: "T-59",
      title: "Watching model",
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "tibo",
      waiting_for_kind: "agent",
    });
    const waitingOtherPerson = makeTask({
      id: "t-58",
      ref: "T-58",
      title: "Waiting on alice",
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "alice",
      waiting_for_kind: "human",
    });
    const todoInDev = makeTask({ id: "t-61", ref: "T-61", title: "Queued todo", status: "todo" });
    const otherChannel = makeTask({ id: "t-62", ref: "T-62", title: "Ops task", status: "in_progress", home: OPS_HOME });

    const result = channelActiveTasks({
      open: [inProgress, askingAgent, waitingOtherPerson, waitingMineOld, todoInDev, otherChannel],
      waitingOnMe: [waitingMineOld],
      truncated: false,
      channelId: DEV_HOME.id,
      channelTarget: "#dev",
      live: live([
        makeRun({
          id: "run-60",
          agent_handle: "max",
          status: "running",
          conversation: { id: "workroom-t-60", kind: "task", name: null, target: "T-60" },
        }),
      ]),
    });

    expect(result.items.map(({ task, waitsOnMe, line }) => [task.ref, waitsOnMe, line.who, line.text, line.mark])).toEqual([
      ["T-5", true, "max", "asks for approval: Approve or decline", "you"],
      ["T-58", false, "alice", "to answer: Answer", "waiting"],
      ["T-60", false, "max", "working on it", "working"],
      ["T-59", false, "tibo", "to answer: Answer", "waiting"],
    ]);
    expect(result.truncatedNote).toBeNull();
  });

  it("does not claim a channel has no Tasks or Docs when the 200-item query cap was reached", () => {
    const emptyTruncatedTasks = channelActiveTasks({
      open: [],
      waitingOnMe: [],
      truncated: true,
      channelId: DEV_HOME.id,
      channelTarget: "#dev",
      live: live([]),
    });
    expect(emptyTruncatedTasks.emptyNote).toBe("None among the latest 200 open Tasks.");

    const nonEmptyTruncatedTasks = channelActiveTasks({
      open: [makeTask({ id: "t-60", ref: "T-60", title: "Panel", status: "in_progress" })],
      waitingOnMe: [],
      truncated: true,
      channelId: DEV_HOME.id,
      channelTarget: "#dev",
      live: live([]),
    });
    expect(nonEmptyTruncatedTasks.truncatedNote).toBe("From the latest 200 open Tasks.");

    const otherChannelDocs = Array.from({ length: DOCS_LISTED_CAP }, (_, index) =>
      makeDoc({ id: `d-${index + 1}`, ref: `D-${index + 1}`, title: `Doc ${index + 1}`, home: OPS_HOME }),
    );
    const emptyTruncatedDocs = channelActiveDocs({
      docs: otherChannelDocs,
      channelId: DEV_HOME.id,
      channelTarget: "#dev",
    });
    expect(emptyTruncatedDocs.truncated).toBe(true);
    expect(emptyTruncatedDocs.emptyNote).toBe("None among the latest 200 Docs.");

    const activeDocs = channelActiveDocs({
      docs: [
        makeDoc({ id: "d-2", ref: "D-2", title: "Guide", status: "working" }),
        makeDoc({ id: "d-3", ref: "D-3", title: "Old archived", status: "archived" }),
        makeDoc({ id: "d-4", ref: "D-4", title: "Ops doc", home: OPS_HOME }),
      ],
      channelId: DEV_HOME.id,
      channelTarget: "#dev",
    });
    expect(activeDocs.truncated).toBe(false);
    expect(activeDocs.items.map((doc) => doc.ref)).toEqual(["D-2"]);
  });

  it("resets focus and assignee when opening the Board filtered to a channel", () => {
    expect(boardViewForChannel("#dev")).toEqual({
      focus: "all",
      assignee: "all",
      home: "#dev",
    });
    expect(boardViewForChannel("ops")).toEqual({
      focus: "all",
      assignee: "all",
      home: "#ops",
    });
  });

  it("ranks channel threads by @mention, unread, working, then newest read chat replies while dropping read projection-only stubs", () => {
    const result = channelActiveThreads({
      channelTarget: "#dev",
      listedThreads: [
        { seq: 200, target: "#dev:200", replies: 3, chat_replies: 0 }, // read projection-only -> excluded!
        { seq: 185, target: "#dev:185", replies: 4, chat_replies: 4 }, // newest read chat thread
        { seq: 150, target: "#dev:150", replies: 2, chat_replies: 2 }, // unread without @mention
        { seq: 90, target: "#dev:90", replies: 1, chat_replies: 1 }, // older @mentioned thread
        { seq: 170, target: "#dev:170", replies: 2, chat_replies: 2 }, // agent actively working
      ],
      timelineMessages: [
        makeMessage(185, "marlow", "## 打磨 **channel** 和 `threads` 的 UI UX"),
        makeMessage(170, "pick", "审查部署流水线与回归测试"),
      ],
      inboxBySeq: new Map([
        [150, { unread: 1, unread_capped: false, mentioned: false, topic: "API v1 向后兼容" }],
        [90, { unread: 2, unread_capped: false, mentioned: true, topic: "需要确认 schema" }],
      ]),
      runsBySeq: new Map([
        [
          170,
          {
            seq: 170,
            target: "#dev:170",
            handles: ["max"],
            runIds: new Map([["max", "run-max"]]),
            inlineText: "@max",
            label: "@max is working in #dev:170",
          },
        ],
      ]),
    });

    expect(result.items.map((item) => item.seq)).toEqual([90, 150, 170, 185]);
    expect(result.items[0]).toMatchObject({
      seq: 90,
      topic: "需要确认 schema",
      replyLabel: "1 reply",
      unread: { count: 2, capped: false, mentioned: true },
    });
    expect(result.items[2]).toMatchObject({
      seq: 170,
      senderLabel: "@pick",
      topic: "审查部署流水线与回归测试",
      replyLabel: "2 replies",
    });
    expect(result.items[3]).toMatchObject({
      seq: 185,
      senderLabel: "@marlow",
      topic: "打磨 channel 和 threads 的 UI UX",
      replyLabel: "4 replies",
      unread: undefined,
    });

    const cappedStubs = Array.from({ length: THREADS_LISTED_CAP }, (_, index) => ({
      seq: index + 1,
      target: `#dev:${index + 1}`,
      replies: 1,
      chat_replies: 0,
    }));
    expect(
      channelActiveThreads({
        channelTarget: "#dev",
        listedThreads: cappedStubs,
      }).emptyNote,
    ).toBe("None among the latest 500 threads.");
  });
});
