import { describe, expect, it } from "vitest";

import type { DocCommentDto, MessageDto, ReceiptDto } from "@pier/shared/protocol";

import { changesLabel, commentMessages, commentProgress, docNews, docVersionOf, editorsOf, needsEarlierMessages, seenAfterComparison, sentTogether } from "./docNews.ts";
import { threadsOf } from "./docPage.ts";

describe("changesLabel", () => {
  it.each([[0, "No changes to the text"], [1, "1 change"], [12, "12 changes"]])("%i is %s", (changes, label) => {
    expect(changesLabel(changes)).toBe(label);
  });
});

describe("docVersionOf", () => {
  it("reads the version from a Doc's own event only", () => {
    expect(docVersionOf({ kind: "event", content: "Changed D-12 to version 5: shorter" }, "D-12")).toBe(5);
    expect(docVersionOf({ kind: "event", content: "Changed D-12 to version 5" }, "D-1")).toBeUndefined();
    expect(docVersionOf({ kind: "chat", content: "Changed D-12 to version 5" }, "D-12")).toBeUndefined();
  });
});

const ME = "actor-luo";
const minute = (at: number) => `2026-12-26T17:${String(at).padStart(2, "0")}:00.000Z`;

const comment = (number: number, author: string, more: Partial<DocCommentDto> = {}): DocCommentDto => ({
  number,
  author,
  reply_to: null,
  state: "published",
  anchor: null,
  body: `c${number}`,
  version: 1,
  resolved: null,
  created_at: minute(number),
  ...more,
});

const message = (seq: number, handle: string, more: Partial<MessageDto> = {}): MessageDto => ({
  id: `msg-${seq}`,
  conversation_id: "conv-d1",
  conv_seq: seq,
  sender_id: `actor-${handle}`,
  sender_handle: handle,
  kind: "chat",
  content: "",
  mentions: [],
  created_at: minute(seq),
  ...more,
});

const receipt = (handle: string, state: ReceiptDto["state"] = "received"): ReceiptDto => ({ actor_id: `actor-${handle}`, handle, kind: "agent", state });
const review = (...comments: number[]) => ({ doc_review: { ref: "D-1", end: 0, comments } });
const version = (seq: number, handle: string, to: number) => message(seq, handle, { kind: "event", content: `Changed D-1 to version ${to}` });

const progressOf = (comments: readonly DocCommentDto[], messages: readonly MessageDto[]) =>
  threadsOf(comments).map((thread) => commentProgress(thread, commentMessages(messages), ME));

describe("commentProgress", () => {
  it("stands beside the reader's latest comment of an open thread, with those it was for", () => {
    const [progress] = progressOf(
      [comment(1, "luo"), comment(2, "luo", { reply_to: 1 })],
      [message(1, "luo", { ...review(1), receipts: [receipt("ruby", "read")] }), message(2, "luo", { ...review(2), receipts: [receipt("ruby"), receipt("tibo", "pending")] })],
    );
    expect(progress).toMatchObject({ number: 2, receipts: [{ handle: "ruby" }, { handle: "tibo" }] });
    expect(progress?.answered).toEqual(new Set());
  });

  it("names who answered since, and keeps the receipts of those who have not", () => {
    const [progress] = progressOf(
      [comment(1, "luo"), comment(2, "ruby", { reply_to: 1 })],
      [message(1, "luo", { ...review(1), receipts: [receipt("ruby", "read"), receipt("tibo", "pending")] }), message(2, "ruby", review(2))],
    );
    expect(progress?.receipts.map(({ handle }) => handle)).toEqual(["ruby", "tibo"]);
    expect(progress?.answered).toEqual(new Set(["ruby"]));
  });

  it("goes by when a comment was published, not when its draft was written", () => {
    // 2 was drafted before ruby's 3 and published after it.
    const [progress] = progressOf(
      [comment(1, "luo"), comment(2, "luo", { reply_to: 1 }), comment(3, "ruby", { reply_to: 1 })],
      [message(1, "luo", review(1)), message(2, "ruby", review(3)), message(5, "luo", { ...review(2), receipts: [receipt("ruby", "pending")] })],
    );
    expect(progress?.number).toBe(2);
    expect(progress?.answered).toEqual(new Set());
  });

  it("says nothing of a resolved thread, a draft, someone else's comment, or a comment whose message is not held", () => {
    expect(progressOf([comment(1, "luo", { resolved: { by: "luo", at: minute(9) } })], [message(1, "luo", review(1))])).toEqual([undefined]);
    expect(progressOf([comment(1, "luo", { state: "draft" })], [])).toEqual([undefined]);
    expect(progressOf([comment(1, "ruby")], [message(1, "ruby", review(1))])).toEqual([undefined]);
    expect(progressOf([comment(1, "luo")], [])).toEqual([undefined]);
  });

  it("has no recipients for a comment from before they were recorded, which is not the same as nobody woken", () => {
    expect(progressOf([comment(1, "luo")], [message(1, "luo", review(1))])[0]?.receipts).toEqual([]);
  });

  it("knows how many comments share one message", () => {
    const batch = message(1, "luo", review(1, 2, 3));
    expect(sentTogether(batch)).toBe(3);
    expect([...commentMessages([batch]).keys()]).toEqual([1, 2, 3]);
    expect(sentTogether(message(2, "luo"))).toBe(0);
  });
});

const held = (messages: readonly MessageDto[], hasEarlier = true) => ({ messages, hasEarlier });

const needs = (comments: readonly DocCommentDto[], { messages, hasEarlier }: ReturnType<typeof held>) =>
  needsEarlierMessages(threadsOf(comments), { messages, hasEarlier }, commentMessages(messages));

describe("needsEarlierMessages", () => {
  it("reads on for a comment from before the messages held, whoever wrote it and whoever has answered", () => {
    expect(needs([comment(3, "luo")], held([message(20, "ruby")]))).toBe(true);
    expect(needs([comment(3, "luo"), comment(4, "ruby", { reply_to: 3 })], held([message(20, "ruby")]))).toBe(true);
    // The answer is held, the comment it answers is not: someone else it was for may still be waiting.
    expect(needs([comment(3, "luo"), comment(20, "ruby", { reply_to: 3 })], held([message(20, "ruby", review(20))]))).toBe(true);
    // A resolved thread that is open on screen has its changes too.
    expect(needs([comment(3, "ruby", { resolved: { by: "luo", at: minute(9) } })], held([message(20, "ruby")]))).toBe(true);
  });

  it("stops at the first message, at the comment's own time, and once every comment has its message", () => {
    expect(needs([comment(3, "luo")], held([message(20, "ruby")], false))).toBe(false);
    expect(needs([comment(3, "luo")], held([message(2, "ruby")]))).toBe(false);
    expect(needs([comment(3, "luo")], held([message(3, "luo", review(3))]))).toBe(false);
    // Drafted long before it was published.
    expect(needs([comment(3, "luo")], held([message(20, "luo", review(3))]))).toBe(false);
    expect(needs([comment(3, "luo", { state: "draft" })], held([message(20, "ruby")]))).toBe(false);
    expect(needs([comment(3, "luo")], held([]))).toBe(false);
    expect(needs([], held([message(20, "ruby")]))).toBe(false);
  });
});

const editing = (ref: string) => [{ doc_ref: ref, title: "Plan" }];

describe("editorsOf", () => {
  it("names each agent whose Run changed this Doc and has not spoken of it, once", () => {
    expect(editorsOf([
      { agent_handle: "ruby", editing: editing("D-1") },
      { agent_handle: "ruby", editing: editing("D-1") },
      { agent_handle: "max", editing: editing("D-1") },
      { agent_handle: "tibo", editing: editing("D-2") },
      { agent_handle: "scout" },
    ], "D-1")).toEqual(["max", "ruby"]);
  });
});

const doc = (to: number) => ({ ref: "D-1", version: to, updated_at: minute(30) });

const news = (seen: number, to: number, ...messages: MessageDto[]) => docNews(seen, doc(to), messages, ME);

describe("docNews", () => {
  it("names who wrote the new version and what to compare it with", () => {
    expect(news(4, 5, version(30, "ruby", 5))).toEqual({ from: 4, to: 5, by: ["ruby"] });
  });

  it("spans two saves in a row from before the first", () => {
    expect(news(4, 6, version(29, "ruby", 5), version(30, "ruby", 6))).toEqual({ from: 4, to: 6, by: ["ruby"] });
  });

  it("starts at the first version that is someone else's, and names everyone from there on", () => {
    expect(news(4, 7, version(28, "luo", 5), version(29, "ruby", 6), version(30, "max", 7))).toEqual({ from: 5, to: 7, by: ["ruby", "max"] });
    expect(news(4, 6, version(29, "ruby", 5), version(30, "luo", 6))).toEqual({ from: 4, to: 6, by: ["ruby", "you"] });
  });

  it("is nothing for the reader's own versions, or when there is no new one", () => {
    expect(news(4, 5, version(30, "luo", 5))).toBeUndefined();
    expect(news(5, 5, version(30, "ruby", 5))).toBeUndefined();
  });

  it("waits for the event that says whose the latest version is", () => {
    expect(news(4, 5, message(20, "max"))).toBeUndefined();
    expect(news(4, 5)).toBeUndefined();
  });

  it("names nobody when one of the versions has no known writer", () => {
    expect(news(3, 5, version(30, "ruby", 5))).toEqual({ from: 3, to: 5, by: undefined });
    expect(news(4, 5, message(31, "max"))).toEqual({ from: 4, to: 5, by: undefined });
    expect(docNews(4, doc(5), undefined, ME)).toEqual({ from: 4, to: 5, by: undefined });
  });

  it("does not take another Doc's version for this one's", () => {
    const other = message(30, "ruby", { kind: "event", content: "Changed D-12 to version 5" });
    expect(news(4, 5, other)).toBeUndefined();
  });
});

describe("seenAfterComparison", () => {
  const changed = { from: 1, to: 3, by: ["ruby"] };

  it("is what the comparison went up to, when it starts at the first change or before", () => {
    expect(seenAfterComparison(1, changed, { from: 1, to: 3 })).toBe(3);
    // One more version came, and its changes are not drawn yet.
    expect(seenAfterComparison(1, { ...changed, to: 4 }, { from: 1, to: 3 })).toBe(3);
  });

  it("stays as it was when the comparison leaves out the first change, and never goes back", () => {
    expect(seenAfterComparison(1, changed, { from: 2, to: 3 })).toBe(1);
    // Dismissed at 5 while an older comparison was still on screen.
    expect(seenAfterComparison(5, { from: 5, to: 6, by: ["ruby"] }, { from: 2, to: 3 })).toBe(5);
  });
});
