import { describe, expect, it } from "vitest";

import type { ConversationDto } from "@pier/shared/protocol";

import { askingSeq, discussionAfter, discussionDraft, discussPlace, requestCitation, withDiscussion } from "./discussRequest.ts";

const channel: ConversationDto = { id: "c-1", kind: "channel", name: "general", target: "#general" };

describe("discussPlace", () => {
  it("is the Task's Home channel, its draft kept under the channel's id", () => {
    expect(discussPlace({ home: channel })).toEqual({ target: "#general", draftKey: "c-1", conversation: channel });
    const secret = { ...channel, kind: "private", target: "#secret" } as const;
    expect(discussPlace({ home: secret })?.draftKey).toBe("c-1");
  });

  it("is a direct conversation, kept under the other's handle", () => {
    const dm: ConversationDto = { id: "d-1", kind: "dm", name: null, target: "@ada" };
    expect(discussPlace({ home: dm })).toEqual({ target: "@ada", draftKey: "@ada", conversation: dm });
  });

  it("is nowhere for a Task everyone sees, an archived Home, or one the owner may only read", () => {
    expect(discussPlace({ home: null })).toBeUndefined();
    expect(discussPlace({ home: { ...channel, target: "c-1", archived_at: "2026-12-01T00:00:00Z" } })).toBeUndefined();
    expect(discussPlace({ home: { id: "d-2", kind: "dm", name: null, target: "d-2", between: ["ada", "bob"] } })).toBeUndefined();
  });
});

describe("discussionDraft", () => {
  const task = { ref: "T-7", waiting_by: "keel", waiting_note: "Which build should I ship? I recommend A.\n\nDetails follow." };

  it("cites the asking event, quotes the request's opening and names the asker last", () => {
    expect(discussionDraft(task, 9)).toBe("T-7:9\n> Which build should I ship? I recommend A.\n\n@keel ");
  });

  it("cites the Task when the event's number is unknown, and names nobody when nobody is known to have asked", () => {
    expect(discussionDraft({ ...task, waiting_by: null }, undefined)).toBe("T-7\n> Which build should I ship? I recommend A.\n\n");
  });

  it("quotes a long opening as the waiting card cuts it, and a request without words as its address alone", () => {
    const long = discussionDraft({ ...task, waiting_note: "word ".repeat(100) }, 1);
    expect(long.split("\n")[1]).toMatch(/^> (word ){20,}word…$/);
    expect(discussionDraft({ ...task, waiting_note: null, waiting_by: null }, 3)).toBe("T-7:3\n\n");
  });
});

describe("withDiscussion", () => {
  it("keeps a draft already begun and puts the quote after it", () => {
    expect(withDiscussion("", "T-7:9\n\n")).toBe("T-7:9\n\n");
    expect(withDiscussion("half a thought  \n", "T-7:9\n\n")).toBe("half a thought\n\nT-7:9\n\n");
  });

  it("does not quote the same request twice", () => {
    const once = "T-7:9\n> Which build?\n\n@keel why not B?";
    expect(withDiscussion(once, "T-7:9\n> Which build?\n\n@keel ")).toBe(once);
    expect(withDiscussion(once, "T-7:12\n> Asked again\n\n")).toBe(`${once}\n\nT-7:12\n> Asked again\n\n`);
  });

  it("names the Task alone without a number", () => {
    expect(requestCitation("T-7", undefined)).toBe("T-7");
  });
});

/** A workroom of `count` messages, the asking event at `asked`, read as the page reads it: newest first, `size` at a time. */
const workroom = (count: number, asked: number, size = 3) => {
  const reads: (number | undefined)[] = [];
  const read = async (before: number | undefined) => {
    reads.push(before);
    const end = (before ?? count + 1) - 1;
    const seqs = Array.from({ length: Math.min(size, end) }, (_, index) => end - index).toReversed();
    return seqs.map((seq) => ({ id: seq === asked ? "asked" : `m${seq}`, conv_seq: seq }));
  };
  return { read, reads };
};

describe("askingSeq", () => {
  it("finds the event in the latest page, or pages back past a long talk", async () => {
    const recent = workroom(10, 9);
    expect(await askingSeq("asked", recent.read)).toBe(9);
    expect(recent.reads).toEqual([undefined]);
    const talked = workroom(12, 4);
    expect(await askingSeq("asked", talked.read)).toBe(4);
    expect(talked.reads).toEqual([undefined, 10, 7]);
  });

  it("stops at the workroom's start, and after five pages", async () => {
    const gone = workroom(5, 99);
    expect(await askingSeq("asked", gone.read)).toBeUndefined();
    expect(gone.reads).toEqual([undefined, 3]);
    const far = workroom(100, 1);
    expect(await askingSeq("asked", far.read)).toBeUndefined();
    expect(far.reads).toHaveLength(5);
  });
});

it("shows only chat after the current question, never earlier replies, events or projections", () => {
  const messages = ["chat", "event", "chat", "projection", "event", "chat"].map((kind, conv_seq) => ({ kind, conv_seq }));
  expect(discussionAfter(messages, undefined)).toEqual([]);
  expect(discussionAfter(messages, 1)).toEqual([messages[2], messages[5]]);
  expect(discussionAfter(messages, 4)).toEqual([messages[5]]);
});
