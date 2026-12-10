import { describe, expect, it } from "vitest";

import type { MessageDto, ReceiptDto } from "@pier/shared/protocol";

import {
  buildReceiptDetails,
  formatInlineReceiptTitle,
  formatReceiptHandles,
  latestOwnReceiptMessageId,
  ownMessageReceipts,
  summarizeInlineReceipts,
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
    // And on m2 itself, inline summary is null so the stream stays quiet while all pending.
    expect(summarizeInlineReceipts(timeline[1]!.receipts!)).toBeNull();
  });
});

describe("summarizeInlineReceipts", () => {
  it("returns null when every recipient is still pending", () => {
    expect(
      summarizeInlineReceipts([
        receipt("v50", "pending"),
        receipt("alice", "pending", { kind: "human" }),
      ]),
    ).toBeNull();
  });

  it("formats seen and received clauses without counts or ticks", () => {
    expect(summarizeInlineReceipts([receipt("pick", "read")])).toEqual({
      text: "Seen by pick",
      seenHandles: ["pick"],
      receivedHandles: [],
    });

    expect(summarizeInlineReceipts([receipt("max", "received")])).toEqual({
      text: "Received by max",
      seenHandles: [],
      receivedHandles: ["max"],
    });

    // Three recipients in read / received / pending: omits pending and drops ambiguous "2 of 3".
    expect(
      summarizeInlineReceipts([
        receipt("tibo", "read"),
        receipt("max", "received"),
        receipt("v50", "pending"),
      ]),
    ).toEqual({
      text: "Seen by tibo · Received by max",
      seenHandles: ["tibo"],
      receivedHandles: ["max"],
    });
  });

  it("folds clauses with more than 3 handles into +N", () => {
    expect(formatReceiptHandles(["a", "b", "c"])).toBe("a, b, c");
    expect(formatReceiptHandles(["a", "b", "c", "d", "e"])).toBe("a, b, c +2");
    expect(
      summarizeInlineReceipts([
        receipt("max", "read"),
        receipt("pick", "read"),
        receipt("qi", "read"),
        receipt("sam", "read"),
        receipt("tibo", "read"),
      ])?.text,
    ).toBe("Seen by max, pick, qi +2");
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
    expect(summarizeInlineReceipts(second.receipts!)?.text).toBe("Seen by pick");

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
      receipt("alice", "pending", { kind: "human" }),
    ];

    const details = buildReceiptDetails(threeWay, (iso) => iso.slice(11, 16));
    expect(details.map((d) => ({ handle: d.handle, state: d.state, statusLabel: d.statusLabel, timeLabel: d.timeLabel }))).toEqual([
      { handle: "tibo", state: "read", statusLabel: "Seen", timeLabel: "09:41" },
      { handle: "max", state: "received", statusLabel: "Received", timeLabel: "09:41" },
      { handle: "alice", state: "pending", statusLabel: "Not seen yet", timeLabel: undefined },
      { handle: "v50", state: "pending", statusLabel: "Not received yet", timeLabel: undefined },
    ]);

    expect(formatInlineReceiptTitle(threeWay, (iso) => iso.slice(11, 16))).toBe(
      "@tibo: Seen at 09:41 · @max: Received at 09:41 · @alice: Not seen yet · @v50: Not received yet",
    );
  });
});
