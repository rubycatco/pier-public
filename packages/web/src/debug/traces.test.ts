import { describe, expect, it } from "vitest";

import type { WakeTraceDto } from "@pier/shared/protocol";

import {
  conversationChoices,
  describeTrace,
  flattenTracePages,
  formatTraceTime,
  groupMessageTraces,
  isRunOwnConversationTrace,
  resolveEventConversationLink,
  resolveInspectedRunConversation,
  resolveRunFilter,
} from "./traces.ts";

const RUN_A = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";
const RUN_B = "9a8b7c6d-5e4f-4321-8765-abcdef012345";
const CONV_DEV = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";

function makeTrace(overrides: Partial<WakeTraceDto> & Pick<WakeTraceDto, "id" | "step">): WakeTraceDto {
  return {
    at: "2026-12-07T08:00:00.000Z",
    reason: null,
    agent_handle: "max",
    conversation_id: CONV_DEV,
    conversation_target: "#dev",
    run_id: null,
    delivery_seq: null,
    turn_seq: null,
    source_message_ids: [],
    detail: {},
    ...overrides,
  };
}

const fixedAt = (iso: string): string => iso.slice(11, 19);

describe("describeTrace", () => {
  it("explains every waiting reason in plain English and labels blocking Runs as held-by", () => {
    expect(describeTrace(makeTrace({ id: "1", step: "waiting", reason: "no_slot", detail: { runtime: "claude" } }), fixedAt)).toEqual({
      chip: "Waiting · Waiting for a slot",
      tone: "amber",
      summary: "All claude slots on its machine are at work.",
      facts: [],
      runLabel: null,
    });

    expect(
      describeTrace(
        makeTrace({
          id: "2",
          step: "waiting",
          reason: "backoff",
          detail: { until: "2026-12-07T08:15:00.000Z", retry: "runtime_exited" },
        }),
        fixedAt,
      ),
    ).toMatchObject({
      chip: "Waiting · Failure backoff",
      tone: "amber",
      summary: "Its Runs kept failing; Pier waits until 08:15:00 before starting another.",
      facts: ["retrying failed turn (runtime_exited)"],
    });

    expect(
      describeTrace(makeTrace({ id: "3", step: "waiting", reason: "turn_in_flight", run_id: RUN_A }), fixedAt),
    ).toMatchObject({
      chip: "Waiting · Turn in flight",
      runLabel: "Held by Run 2c5f39cb",
    });

    expect(describeTrace(makeTrace({ id: "4", step: "waiting", reason: "busy", run_id: RUN_B }), fixedAt)).toMatchObject({
      chip: "Waiting · Busy elsewhere",
      runLabel: "Held by Run 9a8b7c6d",
    });
  });

  it("explains turn outcomes, failures by server/daemon/runtime, and older daemon records without turn_seq or received", () => {
    expect(
      describeTrace(makeTrace({ id: "t1", step: "turn_start", run_id: RUN_A, turn_seq: null }), fixedAt),
    ).toEqual({
      chip: "Turn started",
      tone: "neutral",
      summary: "The Run began a turn.",
      facts: [],
      runLabel: "Run 2c5f39cb",
    });

    expect(
      describeTrace(
        makeTrace({
          id: "t2",
          step: "turn_end",
          reason: "error",
          run_id: RUN_A,
          turn_seq: 2,
          delivery_seq: 1,
          detail: { error_class: "runtime_exited" },
        }),
        fixedAt,
      ),
    ).toEqual({
      chip: "Turn #2 ended · error",
      tone: "rose",
      summary: "The turn ended with an error (runtime_exited).",
      facts: ["settled through delivery #1", "runtime_exited"],
      runLabel: "Run 2c5f39cb",
    });

    expect(
      describeTrace(
        makeTrace({
          id: "t3",
          step: "failed",
          reason: "lease_expired",
          run_id: RUN_A,
          detail: { by: "server", why: "its daemon stopped reporting", turn_in_flight: true },
        }),
        fixedAt,
      ),
    ).toEqual({
      chip: "Run failed · by server",
      tone: "rose",
      summary: "Judged failed by the server: its daemon stopped reporting.",
      facts: ["lease_expired", "unsettled turn in flight"],
      runLabel: "Run 2c5f39cb",
    });

    expect(
      describeTrace(
        makeTrace({
          id: "t4",
          step: "not_woken",
          reason: "hop_limit",
          detail: { hop: 4, limit: 4 },
        }),
        fixedAt,
      ),
    ).toMatchObject({
      chip: "Not woken · Hop limit",
      tone: "amber",
      summary: "Would have woken the agent, but this is hop 4 since a person's message (from hop 4 on agents wake no agents).",
    });
    // Recorded since changes to Tasks have a limit of their own: chat held at 4, and a Task's change held at 16.
    expect(
      describeTrace(makeTrace({ id: "t4b", step: "not_woken", reason: "hop_limit", detail: { hop: 5, limit: 4, task_limit: 16 } }), fixedAt).summary,
    ).toBe(
      "Would have woken the agent, but this is hop 5 since a person's message (from hop 4 on what agents say wakes no agents; " +
        "changes to Tasks (giving one, asking, answering, reopening) still do below hop 16).",
    );
    expect(
      describeTrace(makeTrace({ id: "t4c", step: "not_woken", reason: "hop_limit", detail: { hop: 16, limit: 16, task_limit: 16 } }), fixedAt).summary,
    ).toBe("Would have woken the agent, but this is hop 16 since a person's message (from hop 16 on nothing agents do wakes an agent, changes to Tasks included).");

    expect(
      describeTrace(makeTrace({ id: "t5", step: "broadcast_unread_only", agent_handle: null }), fixedAt),
    ).toMatchObject({
      chip: "Unread only",
      tone: "neutral",
      runLabel: null,
    });
  });
});

describe("groupMessageTraces", () => {
  it("groups a message's timeline by agent, flags inbox-notice-only agents, and links deliveries to their receiving turn_end", () => {
    const traces: WakeTraceDto[] = [
      makeTrace({ id: "n1", step: "inbox_notice", agent_handle: "scout", run_id: RUN_B, detail: { urgent: true } }),
      makeTrace({ id: "w1", step: "waiting", reason: "no_slot", agent_handle: "max" }),
      makeTrace({
        id: "s1",
        step: "run_started",
        agent_handle: "max",
        run_id: RUN_A,
        delivery_seq: 1,
        source_message_ids: ["m1", "m2"],
        given_to_turn_end_id: "e1",
        detail: { from_human: true },
      }),
      makeTrace({ id: "r1", step: "received", agent_handle: "max", run_id: RUN_A, delivery_seq: 1 }),
      makeTrace({ id: "ts1", step: "turn_start", agent_handle: "max", run_id: RUN_A, turn_seq: 1 }),
      makeTrace({ id: "e1", step: "turn_end", reason: "ok", agent_handle: "max", run_id: RUN_A, turn_seq: 1, delivery_seq: 1 }),
    ];

    const groups = groupMessageTraces(traces, fixedAt);

    expect(groups.map((group) => [group.agentHandle, group.noticeOnly, group.items.length])).toEqual([
      ["scout", true, 1],
      ["max", false, 5],
    ]);
    const maxItems = groups[1]?.items ?? [];
    expect(maxItems[1]?.settledTurn).toEqual({
      kind: "settled",
      turnEndId: "e1",
      label: "Settled in turn #1 (ok)",
      tone: "emerald",
    });
    expect(maxItems[1]?.described.facts).toContain("2 events batched");
    expect(maxItems[4]?.receivedDeliveries).toEqual([{ traceId: "s1", label: "delivery #1" }]);
  });

  it("distinguishes an in-flight unsettled delivery from one whose Run ended before settling it", () => {
    const inFlight = groupMessageTraces(
      [
        makeTrace({
          id: "s1",
          step: "run_started",
          run_id: RUN_A,
          delivery_seq: 1,
          given_to_turn_end_id: null,
        }),
      ],
      fixedAt,
    );
    expect(inFlight[0]?.items[0]?.settledTurn).toEqual({ kind: "pending", label: "Turn still in flight" });

    const failedBeforeSettling = groupMessageTraces(
      [
        makeTrace({
          id: "s1",
          step: "run_started",
          run_id: RUN_A,
          delivery_seq: 1,
          given_to_turn_end_id: null,
        }),
        makeTrace({
          id: "f1",
          step: "failed",
          reason: "lease_expired",
          run_id: RUN_A,
          detail: { by: "server" },
        }),
      ],
      fixedAt,
    );
    expect(failedBeforeSettling[0]?.items[0]?.settledTurn).toEqual({
      kind: "unsettled_ended",
      label: "Run ended before a turn settled this delivery",
    });
  });
});

describe("flattenTracePages, conversationChoices, resolveRunFilter and formatTraceTime", () => {
  it("deduplicates trace pages across cursor boundaries in newest-first order", () => {
    const first = makeTrace({ id: "3", step: "turn_end" });
    const second = makeTrace({ id: "2", step: "turn_start" });
    const third = makeTrace({ id: "1", step: "run_started" });
    expect(
      flattenTracePages([
        { traces: [first, second], next_before: "c1" },
        { traces: [second, third], next_before: null },
      ]).map((trace) => trace.id),
    ).toEqual(["3", "2", "1"]);
  });

  it("collects deduplicated conversation choices ordered by kind, keeping a selected UUID even before its target loads", () => {
    const taskConv = "3c5f39cb-3fb2-42e3-994f-1127e4ddb539";
    const unknownConv = "4d5f39cb-3fb2-42e3-994f-1127e4ddb540";
    const choices = conversationChoices({
      channels: [{ id: CONV_DEV, kind: "channel", name: "dev", target: "#dev" }],
      tasks: [{ workroom_conversation_id: taskConv, ref: "T-38" }],
      traces: [{ conversation_id: CONV_DEV, conversation_target: "#dev" }],
      selectedId: unknownConv,
    });
    expect(choices).toEqual([
      { id: CONV_DEV, label: "#dev" },
      { id: taskConv, label: "T-38" },
      { id: unknownConv, label: "Conversation 4d5f39cb" },
    ]);
  });

  it("resolves a full Run UUID or unique prefix, and refuses ambiguous or non-UUID text before hitting the server", () => {
    expect(resolveRunFilter("", [RUN_A])).toEqual({ kind: "all" });
    expect(resolveRunFilter(RUN_A.toUpperCase(), [])).toEqual({ kind: "uuid", runId: RUN_A });
    expect(resolveRunFilter("2c5f39cb", [RUN_A, RUN_B])).toEqual({ kind: "uuid", runId: RUN_A });
    expect(resolveRunFilter("2c5f", [RUN_A, "2c5f0000-0000-4000-8000-000000000000"]).kind).toBe("invalid");
    expect(resolveRunFilter("not-a-run", [RUN_A]).kind).toBe("invalid");
  });

  it("includes seconds in trace timestamps", () => {
    const formatted = formatTraceTime("2026-12-07T08:04:09.000Z", new Date("2026-12-07T09:00:00.000Z"));
    expect(formatted).toContain("09");
  });

  it("prefers authoritative live or historical Run conversations over inbox_notice and busy-wait traces", () => {
    const noticeInDev = makeTrace({ id: "n1", step: "inbox_notice", run_id: RUN_A, conversation_target: "#dev" });
    const busyWaitInDm = makeTrace({ id: "w1", step: "waiting", reason: "busy", run_id: RUN_A, conversation_target: "@marlow" });

    expect(isRunOwnConversationTrace(noticeInDev)).toBe(false);
    expect(isRunOwnConversationTrace(busyWaitInDm)).toBe(false);
    expect(
      resolveInspectedRunConversation({
        runId: RUN_A,
        historicalRun: {
          conversation: { id: "c-general", kind: "channel", name: "general", target: "#general" },
        },
        traces: [noticeInDev, busyWaitInDm],
      }),
    ).toEqual({ kind: "known", target: "#general" });

    expect(
      resolveInspectedRunConversation({
        runId: RUN_A,
        historicalRun: { conversation: null },
        traces: [noticeInDev],
      }),
    ).toEqual({ kind: "hidden" });

    // Without historical Run metadata yet, notice and wait traces do not mislabel the Run's conversation.
    expect(
      resolveInspectedRunConversation({
        runId: RUN_A,
        traces: [noticeInDev, busyWaitInDm],
      }),
    ).toEqual({ kind: "unknown" });

    // Once a lifecycle trace of the Run is present, its own conversation is used as fallback.
    expect(
      resolveInspectedRunConversation({
        runId: RUN_A,
        traces: [
          noticeInDev,
          makeTrace({ id: "s1", step: "run_started", run_id: RUN_A, conversation_target: "#general" }),
        ],
      }),
    ).toEqual({ kind: "known", target: "#general" });
  });

  it("resolves an inspected event's conversation strictly by the message's conversation_id, ignoring cross-conversation run_stopped hints", () => {
    const oldConv = "8f5f39cb-3fb2-42e3-994f-1127e4ddb599";
    const stoppedElsewhere = makeTrace({
      id: "st1",
      step: "run_stopped",
      reason: "other_conversation",
      conversation_id: oldConv,
      conversation_target: "#general",
      source_message_ids: ["m-new"],
    });

    // Even if only the cross-conversation `run_stopped` trace exists so far and a stale hint names `#general`,
    // the link resolves by `messageConversationId` (`CONV_DEV`) rather than `#general`.
    expect(
      resolveEventConversationLink({
        messageConversationId: CONV_DEV,
        hint: { conversationId: oldConv, target: "#general" },
        traces: [stoppedElsewhere],
        knownTargets: new Map([[CONV_DEV, "#dev"]]),
      }),
    ).toEqual({ target: "#dev", label: "#dev" });

    // Falls back to addressing the conversation by UUID when its human target is not loaded yet.
    expect(
      resolveEventConversationLink({
        messageConversationId: CONV_DEV,
        traces: [stoppedElsewhere],
      }),
    ).toEqual({ target: CONV_DEV, label: `Conversation ${CONV_DEV.slice(0, 8)}` });
  });
});
