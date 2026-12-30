import { describe, expect, it } from "vitest";

import type { MessageDto, MessageTraceResponse, ReceiptDto, RunDto, WakeTraceDto } from "@pier/shared/protocol";

import {
  broadcastDecision,
  buildReceiptDetails,
  candidateRuns,
  deliverySummary,
  describeReceiptAvatars,
  formatInlineReceiptTitle,
  latestOwnReceiptMessageId,
  needsBroadcastTrace,
  ownMessageReceipts,
  receiptAvatars,
  runsThinkingOn,
  thinkingInThread,
  unansweredBroadcast,
} from "./receipts.ts";

const ME = "actor-marlow";
const OTHER_HUMAN = "actor-alice";

function receipt(
  handle: string,
  state: ReceiptDto["state"],
  options?: { readonly kind?: ReceiptDto["kind"]; readonly at?: string; readonly id?: string },
): ReceiptDto {
  return {
    actor_id: options?.id ?? `actor-${handle}`,
    handle,
    kind: options?.kind ?? "agent",
    state,
    ...(options?.at === undefined ? {} : { at: options.at }),
  };
}

function chatMessage(
  seq: number,
  options?: {
    readonly id?: string;
    readonly senderId?: string;
    readonly kind?: MessageDto["kind"];
    readonly byServer?: true;
    readonly receipts?: readonly ReceiptDto[];
  },
): MessageDto {
  return {
    id: options?.id ?? `msg-${seq}`,
    conversation_id: "conv-1",
    conv_seq: seq,
    sender_id: options?.senderId ?? ME,
    sender_handle: options?.senderId === OTHER_HUMAN ? "alice" : "marlow",
    kind: options?.kind ?? "chat",
    content: `message ${seq}`,
    mentions: [],
    created_at: "2026-12-09T09:41:00.000Z",
    ...(options?.byServer === true ? { by_server: true } : {}),
    ...(options?.receipts === undefined ? {} : { receipts: options.receipts }),
  };
}

describe("ownMessageReceipts", () => {
  it("keeps receipts only on the signed-in person's own non-server chat messages with recipients", () => {
    const r = [receipt("pick", "read")];
    expect(ownMessageReceipts(chatMessage(1, { receipts: r }), ME)).toEqual(r);
    expect(ownMessageReceipts(chatMessage(2, { senderId: OTHER_HUMAN, receipts: [receipt("marlow", "read", { id: ME, kind: "human" })] }), ME)).toBeUndefined();
    expect(ownMessageReceipts(chatMessage(3, { byServer: true, receipts: r }), ME)).toBeUndefined();
    expect(ownMessageReceipts(chatMessage(4, { kind: "event", receipts: r }), ME)).toBeUndefined();
    expect(ownMessageReceipts(chatMessage(5), ME)).toBeUndefined();
    expect(ownMessageReceipts(chatMessage(6, { receipts: [] }), ME)).toBeUndefined();
    expect(ownMessageReceipts(chatMessage(7, { receipts: [receipt("marlow", "read", { id: ME, kind: "human" })] }), ME)).toBeUndefined();
  });
});

describe("latestOwnReceiptMessageId", () => {
  it("picks the newest loaded own message with recipients and ignores plain broadcasts or others' messages", () => {
    const timeline = [
      chatMessage(1, { id: "m1", receipts: [receipt("pick", "read")] }),
      chatMessage(2, { id: "m2", receipts: [receipt("pick", "read")] }),
      // Plain broadcast without recipients does not displace m2.
      chatMessage(3, { id: "m3-broadcast" }),
      // Another human's message with receipts does not displace m2.
      chatMessage(4, { id: "m4-other", senderId: OTHER_HUMAN, receipts: [receipt("pick", "read")] }),
    ];
    expect(latestOwnReceiptMessageId(timeline, ME)).toBe("m2");
  });

  it("moves to a newer own message with recipients even when all of its recipients are still pending", () => {
    const timeline = [
      chatMessage(1, { id: "m1", receipts: [receipt("pick", "read")] }),
      chatMessage(2, { id: "m2", receipts: [receipt("v50", "pending")] }),
    ];
    expect(latestOwnReceiptMessageId(timeline, ME)).toBe("m2");
    // And on m2 itself, its one recipient shows dimmed: not received yet.
    expect(receiptAvatars(timeline[1]!.receipts!).map((avatar) => avatar.state)).toEqual(["pending"]);
  });
});

function run(id: string, handle: string, status: RunDto["status"], conversationId = "conv-1"): Pick<RunDto, "id" | "agent_handle" | "status" | "conversation"> {
  return {
    id,
    agent_handle: handle,
    status,
    conversation: { id: conversationId, kind: "channel", target: "#dev", name: "dev" },
  };
}

function delivery(
  runId: string,
  handle: string,
  options: { readonly step?: WakeTraceDto["step"]; readonly sources?: readonly string[]; readonly turnEnd?: string | null } = {},
): WakeTraceDto {
  return {
    id: `trace-${runId}-${options.step ?? "delivered"}-${options.turnEnd ?? "open"}`,
    at: "2026-12-16T02:00:00.000Z",
    step: options.step ?? "delivered",
    reason: null,
    agent_handle: handle,
    conversation_id: "conv-1",
    conversation_target: "#dev",
    run_id: runId,
    delivery_seq: 1,
    turn_seq: null,
    source_message_ids: options.sources ?? ["msg-7"],
    ...(options.turnEnd === undefined ? { given_to_turn_end_id: null } : { given_to_turn_end_id: options.turnEnd }),
    detail: {},
  };
}

const traceOf = (...traces: WakeTraceDto[]): MessageTraceResponse => ({
  message: { id: "msg-7", conversation_id: "conv-1", conv_seq: 7 },
  traces,
});

describe("a chat that woke nobody (T-1101)", () => {
  const sent = chatMessage(7);
  const at = Date.parse(sent.created_at);
  const broadcast: WakeTraceDto = {
    ...delivery("unused", "unused", { step: "broadcast_unread_only" }),
    run_id: null, agent_handle: null, delivery_seq: null,
  };
  const notice = delivery("busy", "pick", { step: "inbox_notice" });

  it("considers only the owner's latest unanswered chat, even after an event or server announcement", () => {
    const previous = chatMessage(6, { receipts: [receipt("pick", "read")] });
    expect(unansweredBroadcast([], ME)).toBeUndefined();
    expect(unansweredBroadcast([previous, sent, chatMessage(8, { kind: "event" }), chatMessage(9, { byServer: true })], ME)).toBe(sent);
    expect(unansweredBroadcast([sent, chatMessage(8, { senderId: OTHER_HUMAN })], ME)).toBeUndefined();
    expect(unansweredBroadcast([sent], OTHER_HUMAN)).toBeUndefined();
    expect(unansweredBroadcast([sent, chatMessage(8, { receipts: [] })], ME)?.conv_seq).toBe(8);
    for (const state of ["pending", "received", "read"] as const) {
      const forwarded = chatMessage(8, { receipts: [receipt("task-owner", state)] });
      expect(unansweredBroadcast([sent, forwarded], ME)).toBeUndefined();
    }
  });

  it("waits for this message's own decision and stops refreshing once it arrives or the message grows old", () => {
    for (const missing of [undefined, traceOf(), traceOf(notice), traceOf({ ...broadcast, source_message_ids: ["msg-8"] })]) {
      expect(broadcastDecision(sent.id, missing)).toBe("unknown");
      expect(needsBroadcastTrace(sent, missing, at + 500)).toBe(true);
    }
    expect(broadcastDecision("msg-8", traceOf(broadcast))).toBe("unknown");
    expect(needsBroadcastTrace(sent, undefined, at + 86_400_000)).toBe(true);
    expect(needsBroadcastTrace(sent, traceOf(), at + 86_400_000)).toBe(false);
    for (const confirmed of [traceOf(broadcast), traceOf(notice, broadcast), traceOf(broadcast, notice)]) {
      expect(broadcastDecision(sent.id, confirmed)).toBe("noWake");
      expect(needsBroadcastTrace(sent, confirmed, at + 500)).toBe(false);
    }
  });

  it("defers to a queued wake or actual delivery, including a Task's, regardless of trace order", () => {
    for (const step of ["waiting", "run_started", "delivered", "received"] as const) {
      const linked = { ...delivery("r", "pick", { step, sources: ["event", sent.id] }), conversation_id: "workroom" };
      for (const actual of [traceOf(linked), traceOf(broadcast, linked), traceOf(linked, broadcast)]) {
        expect(broadcastDecision(sent.id, actual)).toBe("other");
        expect(needsBroadcastTrace(sent, actual, at)).toBe(false);
      }
    }
  });

  it("keeps only the thinking avatar under the earlier message without losing any receipt details", () => {
    const previous = [receipt("max", "pending"), receipt("pick", "received"), receipt("tibo", "read"), receipt("qi", "received")];
    expect(receiptAvatars(previous, new Map([["tibo", "live"]]), true).map((avatar) => avatar.runId)).toEqual(["live"]);
    expect(receiptAvatars(previous, new Map(), true)).toEqual([]);
    // Only of those named: they have answered, the others have not (T-2149).
    const answered = new Set(["tibo", "pick"]);
    expect(receiptAvatars(previous, new Map(), answered).map(({ handle }) => handle)).toEqual(previous.map(({ handle }) => handle).filter((handle) => !answered.has(handle)));
    expect(receiptAvatars(previous, new Map([["tibo", "live"]]), answered).find(({ handle }) => handle === "tibo")?.runId).toBe("live");
    expect(buildReceiptDetails(previous)).toHaveLength(4);
  });
});

describe("candidateRuns", () => {
  it("names the Runs at work in the message's conversation of agents that received it, nothing else", () => {
    const receipts = [receipt("tibo", "received"), receipt("max", "pending"), receipt("pick", "read"), receipt("alice", "read", { kind: "human" })];
    const runs = [
      run("run-tibo", "tibo", "running"),
      run("run-max", "max", "running"),
      run("run-pick", "pick", "idle"),
      run("run-tibo-elsewhere", "tibo", "running", "conv-2"),
      run("run-qi", "qi", "running"),
    ];
    expect(candidateRuns(receipts, runs, "conv-1")).toEqual(["run-tibo"]);
    expect(candidateRuns(receipts, [run("run-pick", "pick", "starting")], "conv-1")).toEqual(["run-pick"]);
  });
});

describe("runsThinkingOn (T-929)", () => {
  it("lights an agent whose Run at work was given the message in a turn that has not ended", () => {
    expect(runsThinkingOn(traceOf(delivery("run-tibo", "tibo", { step: "run_started" })), ["run-tibo"])).toEqual(new Map([["tibo", "run-tibo"]]));
  });

  it("does not light it again for the next turn of the same Run, once the turn given the message ended", () => {
    // The turn given msg-7 ended; another agent spoke and the same Run is at work on that.
    const trace = traceOf(delivery("run-tibo", "tibo", { turnEnd: "trace-turn-end-1" }));
    expect(runsThinkingOn(trace, ["run-tibo"])).toEqual(new Map());
  });

  it("opens only the new Run after a failed one is retried", () => {
    const trace = traceOf(delivery("run-old", "tibo", { step: "run_started" }), delivery("run-new", "tibo", { step: "run_started" }));
    expect(runsThinkingOn(trace, ["run-new"])).toEqual(new Map([["tibo", "run-new"]]));
  });

  it("keeps the static receipt without evidence: no trace, a delivery of other messages, or an older server that does not say", () => {
    expect(runsThinkingOn(undefined, ["run-tibo"])).toEqual(new Map());
    expect(runsThinkingOn(traceOf(delivery("run-tibo", "tibo", { sources: ["msg-8"] })), ["run-tibo"])).toEqual(new Map());
    const { given_to_turn_end_id: _unsaid, ...older } = delivery("run-tibo", "tibo");
    expect(runsThinkingOn(traceOf(older), ["run-tibo"])).toEqual(new Map());
    expect(runsThinkingOn(traceOf(delivery("run-tibo", "tibo", { step: "waiting" })), ["run-tibo"])).toEqual(new Map());
  });
});

describe("thinkingInThread (T-948)", () => {
  it("lights a called agent at work in the message's thread, once it has the message", () => {
    const receipts = [receipt("max", "pending"), receipt("pick", "read"), receipt("tibo", "received"), receipt("alice", "read", { kind: "human" })];
    const inThread = new Map([["pick", "run-pick"], ["max", "run-max"], ["alice", "run-alice"], ["scout", "run-scout"]]);
    // Not max (not received yet), not alice (a person), not scout (nobody called it): those stay on the working line.
    expect(thinkingInThread(receipts, inThread)).toEqual(new Map([["pick", "run-pick"]]));
    expect(thinkingInThread(receipts, undefined)).toEqual(new Map());
    expect(thinkingInThread(receipts, new Map())).toEqual(new Map());
  });
});

describe("receiptAvatars", () => {
  it("gives every recipient an avatar in the server's order, thinking only where a Run holds the message", () => {
    const receipts = [receipt("max", "pending"), receipt("pick", "read"), receipt("tibo", "received"), receipt("alice", "read", { kind: "human" })];
    const avatars = receiptAvatars(receipts, new Map([["tibo", "run-tibo"], ["max", "run-max"]]));
    expect(avatars.map((avatar) => [avatar.handle, avatar.state, avatar.runId])).toEqual([
      // Not received yet: no evidence its runtime has the message, whatever the trace says.
      ["max", "pending", undefined],
      ["pick", "read", undefined],
      ["tibo", "thinking", "run-tibo"],
      ["alice", "read", undefined],
    ]);
    expect(describeReceiptAvatars(avatars)).toBe(
      "Receipts: @max has not received it yet, @pick has read it, @tibo is thinking, @alice has read it",
    );
    expect(receiptAvatars([receipt("tibo", "read")]).map((avatar) => avatar.state)).toEqual(["read"]);
  });
});

describe("per-message buildReceiptDetails (scenarios A and B)", () => {
  it("scenario A: two consecutive messages mentioning the same actor (first pending, second read) preserve each message's own receipt state", () => {
    const first = chatMessage(10, {
      id: "m10",
      receipts: [receipt("pick", "pending")],
    });
    const second = chatMessage(11, {
      id: "m11",
      receipts: [receipt("pick", "read", { at: "2026-12-09T09:42:00.000Z" })],
    });

    expect(latestOwnReceiptMessageId([first, second], ME)).toBe("m11");
    expect(receiptAvatars(second.receipts!).map((avatar) => avatar.label)).toEqual(["@pick has read it"]);

    const firstDetails = buildReceiptDetails(first.receipts!, () => "09:41");
    const secondDetails = buildReceiptDetails(second.receipts!, () => "09:42");

    expect(firstDetails).toEqual([
      {
        actorId: "actor-pick",
        handle: "pick",
        kind: "agent",
        state: "pending",
        statusLabel: "Not received yet",
        timeLabel: undefined,
        description: "@pick: Not received yet",
      },
    ]);
    expect(secondDetails).toEqual([
      {
        actorId: "actor-pick",
        handle: "pick",
        kind: "agent",
        state: "read",
        statusLabel: "Seen",
        timeLabel: "09:42",
        description: "@pick: Seen at 09:42",
      },
    ]);
  });

  it("scenario B: three recipients in read, received, and pending states are ordered and distinguished clearly", () => {
    const threeWay = [
      receipt("v50", "pending"),
      receipt("max", "received", { at: "2026-12-09T09:41:10.000Z" }),
      receipt("tibo", "read", { at: "2026-12-09T09:41:30.000Z" }),
      receipt("qi", "pending"),
    ];

    const details = buildReceiptDetails(threeWay, (iso) => iso.slice(11, 16));
    expect(details.map((d) => ({ handle: d.handle, state: d.state, statusLabel: d.statusLabel, timeLabel: d.timeLabel }))).toEqual([
      { handle: "tibo", state: "read", statusLabel: "Seen", timeLabel: "09:41" },
      { handle: "max", state: "received", statusLabel: "Received", timeLabel: "09:41" },
      { handle: "qi", state: "pending", statusLabel: "Not received yet", timeLabel: undefined },
      { handle: "v50", state: "pending", statusLabel: "Not received yet", timeLabel: undefined },
    ]);

    expect(formatInlineReceiptTitle(threeWay, (iso) => iso.slice(11, 16))).toBe(
      "@tibo: Seen at 09:41 · @max: Received at 09:41 · @qi: Not received yet · @v50: Not received yet",
    );
  });
});

it("distinguishes partial delivery from a complete receipt without implying that anyone has read it", () => {
  expect(deliverySummary([{ state: "pending" }])).toEqual({ label: "Pending", complete: false });
  expect(deliverySummary([{ state: "received" }])).toEqual({ label: "Received", complete: true });
  expect(deliverySummary([{ state: "pending" }, { state: "received" }, { state: "read" }]))
    .toEqual({ label: "2/3 received", complete: false });
  expect(deliverySummary([{ state: "read" }, { state: "received" }])).toEqual({ label: "2/2 received", complete: true });
});

it("gives the reason a message is still pending in place of the word, the tooltip and the avatar's name (T-1756)", () => {
  const wait = { label: "max · Computer offline", busy: false, target: null, text: "its computer is not connected", inTask: false };
  expect(deliverySummary([receipt("max", "pending")], wait)).toEqual({ label: "max · Computer offline", complete: false });
  // Several recipients keep the count: each one's reason is on its own row of the details.
  expect(deliverySummary([receipt("max", "pending"), receipt("tibo", "read")], wait)).toEqual({ label: "1/2 received", complete: false });

  const receipts = [receipt("max", "pending"), receipt("tibo", "pending")];
  const waits = new Map([["max", wait]]);
  expect(formatInlineReceiptTitle(receipts, undefined, waits)).toBe("@max: Not received yet, its computer is not connected · @tibo: Not received yet");
  expect(receiptAvatars(receipts, new Map(), false, waits).map((avatar) => avatar.label)).toEqual([
    "@max has not received it yet: its computer is not connected",
    "@tibo has not received it yet",
  ]);
});
