import { describe, expect, it } from "vitest";

import { MAX_SEEN_MESSAGE_IDS, type MessageDto } from "@pier/shared/protocol";

import { SeenCursors } from "./seenCursors.ts";

const CONVERSATION = "c0000000-0000-4000-8000-000000000000";
const conversation = { id: CONVERSATION, kind: "channel", name: "general", target: "#general" } as const;

const message = (seq: number): MessageDto => ({
  id: `m0000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  conversation_id: CONVERSATION,
  conv_seq: seq,
  sender_id: "a0000000-0000-4000-8000-000000000000",
  sender_handle: "owner",
  kind: "chat",
  content: `message ${seq}`,
  mentions: [],
  created_at: "2026-12-04T00:00:00.000Z",
});
const messages = (from: number, to: number): MessageDto[] =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index));

/** A page as the server returns it, with the agent's read cursor after the read. */
const page = (from: number, to: number, lastReadSeq: number) => ({
  conversation,
  messages: messages(from, to),
  last_seq: 100,
  last_read_seq: lastReadSeq,
});

const ids = (...seqs: number[]) => seqs.map((seq) => message(seq).id);

describe("what a Run has seen", () => {
  it("is nothing for a conversation it has not touched", () => {
    expect(new SeenCursors().cursorFor("#general")).toBeUndefined();
  });

  it("moves forward over pages that continue from it", () => {
    const seen = new SeenCursors();

    seen.recordRead("#general", page(1, 3, 3));
    seen.recordRead("#general", page(4, 6, 6));
    // Reading something old again changes nothing.
    seen.recordRead("#general", page(2, 3, 6));

    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 6, messageIds: [] });
  });

  it("starts where the agent's read cursor stands, not at the page it happened to read", () => {
    const seen = new SeenCursors();

    // An earlier Run read up to 40; this one looks back at an old page.
    seen.recordRead("#general", page(1, 5, 40));

    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 40, messageIds: [] });
  });

  it("remembers a page beyond a gap message by message, without covering the gap", () => {
    const seen = new SeenCursors();

    seen.recordRead("#general", page(1, 3, 3));
    seen.recordRead("#general", page(8, 9, 3));
    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 3, messageIds: ids(8, 9) });

    // Closing the gap lets the cursor run on, and the loose ids are no longer needed.
    seen.recordRead("#general", page(4, 8, 8));
    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 8, messageIds: ids(9) });
    seen.recordRead("#general", page(9, 9, 9));
    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 9, messageIds: [] });
  });

  it("counts the messages a refusal showed as seen, one by one", () => {
    const seen = new SeenCursors();
    const refusal = {
      error: { code: "UNSEEN_MESSAGES", message: "" },
      unseen: [message(5), message(7)],
      unseen_truncated: false,
      seen_up_to_seq: 3,
    } as const;

    seen.recordRefusal("#general", refusal);

    // 4 and 6 did not matter to the gate and were not shown: the cursor stays at 3.
    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 3, messageIds: ids(5, 7) });
  });

  it("knows a conversation by every name the Run has used for it", () => {
    const seen = new SeenCursors();

    seen.recordRead(CONVERSATION, page(1, 2, 2));
    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 2, messageIds: [] });

    seen.recordSent("@keel", { ...message(1), conversation_id: "d0000000-0000-4000-8000-000000000000" });
    expect(seen.cursorFor("@keel")).toBeUndefined();
  });

  it("forgets the oldest loose ids beyond what one request can carry", () => {
    const seen = new SeenCursors();
    seen.recordRead("#general", page(1, 1, 1));

    seen.recordRead("#general", { ...page(0, 0, 1), messages: messages(10, 10 + MAX_SEEN_MESSAGE_IDS) });

    const cursor = seen.cursorFor("#general");
    expect(cursor?.messageIds).toHaveLength(MAX_SEEN_MESSAGE_IDS);
    expect(cursor?.messageIds).not.toContain(message(10).id);
    expect(cursor?.messageIds).toContain(message(10 + MAX_SEEN_MESSAGE_IDS).id);
  });
});

/** A delivery as the server describes it to the daemon. */
const delivered = (seqs: number[], readSeq: number, continuous?: { from_seq: number; up_to_seq: number }) => ({
  conversation_id: CONVERSATION,
  target: "#general",
  read_seq: readSeq,
  messages: seqs.map((seq) => ({ id: message(seq).id, conv_seq: seq })),
  ...(continuous === undefined ? {} : { continuous }),
});

describe("what the server handed a Run without being asked", () => {
  it("counts single messages out of a backlog one by one, from where the agent had read", () => {
    const seen = new SeenCursors();

    seen.recordDelivered(delivered([7, 9], 4));

    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 4, messageIds: ids(7, 9) });
  });

  it("counts a stretch without gaps as everything up to its end, starting where the stretch starts", () => {
    const seen = new SeenCursors();

    // The agent's read cursor is at 2; an earlier session was given up to 5.
    seen.recordDelivered(delivered([6, 8], 2, { from_seq: 5, up_to_seq: 8 }));

    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 8, messageIds: [] });
  });

  it("does not let a stretch that starts beyond the Run's position cover the gap before it", () => {
    const seen = new SeenCursors();
    seen.recordRead("#general", page(1, 3, 3));

    seen.recordDelivered(delivered([6, 7], 3, { from_seq: 5, up_to_seq: 7 }));

    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 3, messageIds: ids(6, 7) });
  });

  it("extends a stretch that continues from the Run's position, and drops loose ids it now covers", () => {
    const seen = new SeenCursors();
    seen.recordDelivered(delivered([1, 2], 0, { from_seq: 0, up_to_seq: 2 }));
    seen.recordDelivered(delivered([4], 0));

    seen.recordDelivered(delivered([3, 4, 5], 0, { from_seq: 2, up_to_seq: 5 }));

    expect(seen.cursorFor("#general")).toEqual({ upToSeq: 5, messageIds: [] });
  });

  it("makes the conversation known by the name the delivery used", () => {
    const seen = new SeenCursors();

    seen.recordDelivered({ ...delivered([1], 0), target: "@owner" });

    expect(seen.cursorFor("@owner")).toEqual({ upToSeq: 0, messageIds: ids(1) });
    expect(seen.cursorFor("#general")).toBeUndefined();
  });

  describe("of the channel a thread is under", () => {
    it("is everything up to the message the thread hangs from, read in one go", () => {
      const seen = new SeenCursors();
      seen.recordRead("#general", page(12, 13, 11));
      expect([seen.parentSeenFrom("#general:12"), seen.parentSeenFrom("#general:13"), seen.parentSeenFrom("#general:14")]).toEqual([1, 1, undefined]);
    });

    it("starts after a gap, and goes back to where it was read through when the gap is filled", () => {
      const seen = new SeenCursors();
      seen.recordRead("#general", page(10, 12, 5));
      expect(seen.parentSeenFrom("#general:12")).toBe(10);
      expect(seen.parentSeenFrom("#general:9")).toBeUndefined();
      seen.recordRead("#general", page(6, 9, 5));
      expect(seen.parentSeenFrom("#general:12")).toBe(1);
    });

    it("is nothing for a channel it has not seen, and for what is no thread written by its channel", () => {
      const seen = new SeenCursors();
      expect(seen.parentSeenFrom("#general:12")).toBeUndefined();
      seen.recordRead("#general", page(1, 12, 12));
      for (const target of ["#general", "#general:12:3", "#other:12", "T-42:5", CONVERSATION]) expect(seen.parentSeenFrom(target)).toBeUndefined();
    });
  });
});
