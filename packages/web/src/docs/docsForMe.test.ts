import { describe, expect, it } from "vitest";

import type { InboxDocSummary, InboxEntry } from "@pier/shared/protocol";

import { hashForTarget } from "../routes.ts";
import { commentsForVisit, docsForMe, nextInDoc } from "./docsForMe.ts";

const said = { sender_handle: "marlow", kind: "chat", text: "@ada which one?", seq: 7, created_at: "2026-12-18T10:00:00.000Z" } as const;
const forMe = { number: 12, author: "keel", text: "Only on staging.", count: 2 };

function entry(ref: string, doc: Partial<InboxDocSummary>, extra: Partial<InboxEntry> = {}): InboxEntry {
  return {
    conversation: { id: `id-${ref}`, kind: "doc", name: null, target: ref },
    unread: 4,
    unread_capped: false,
    mentioned: true,
    needs_me: true,
    needs_me_message: said,
    last_chat_at: "2026-12-18T11:00:00.000Z",
    doc: { title: "Release plan", status: "working", version: 2, open_comments: 1, needs_me: false, ...doc },
    ...extra,
  };
}

describe("the Docs with something unread for the reader (T-2172)", () => {
  it("opens one at the first comment for the reader, and says who wrote it and how many there are", () => {
    expect(docsForMe([entry("D-4", { needs_me: true, for_me: forMe })])).toMatchObject([
      { target: "D-4", about: "comment", href: "#/d/D-4?comment=12", topic: "Release plan", latest: { sender: "keel", text: "Only on staging." }, unread: 2, lastChatAt: said.created_at },
    ]);
  });

  it("opens the Doc itself when no review says which comment it is, as those from before the numbers were kept", () => {
    expect(docsForMe([entry("D-4", { needs_me: true })])).toMatchObject([{ about: "comment", href: "#/d/D-4", latest: undefined, unread: 1 }]);
  });

  it("opens the Discussion at the message that mentions the reader when only that is left", () => {
    const [doc] = docsForMe([entry("D-4", { discussion: { unread: 3, unread_capped: true, mentioned: true } })]);
    expect(doc).toMatchObject({ about: "mention", href: `${hashForTarget("D-4")}?m=7`, latest: { sender: "marlow", text: "@ada which one?" }, unread: 3, capped: true });
  });

  it("takes no Doc whose text alone changed, none put off, no other conversation, and each one once", () => {
    const comment = entry("D-4", { needs_me: true, for_me: forMe });
    const changed = entry("D-5", {}, { needs_me: undefined, needs_me_message: undefined });
    const putOff = entry("D-6", { needs_me: true, for_me: forMe }, { later_until: "2026-12-20T09:00:00.000Z" });
    const channel: InboxEntry = { ...comment, conversation: { id: "c", kind: "channel", name: "general", target: "#general" } };
    expect(docsForMe([comment, changed, putOff, channel, comment]).map(({ target }) => target)).toEqual(["D-4"]);
    expect(docsForMe(undefined)).toEqual([]);
  });
});

describe("what an open Doc offers next (T-2172)", () => {
  const [mention] = docsForMe([entry("D-4", {})]);
  const [unread] = docsForMe([entry("D-4", { needs_me: true, for_me: forMe })]);

  it("keeps the comments for the reader while the Doc is open, though showing them reads them all", () => {
    const first = commentsForVisit([], [12, 9]);
    expect(first).toEqual([12, 9]);
    expect(commentsForVisit(first, [])).toBe(first);
    expect(commentsForVisit(first, undefined)).toBe(first);
    expect(commentsForVisit(first, [9, 15])).toEqual([12, 9, 15]);
  });

  it("goes through them in the order they were published, then to the mention, and to nothing else before both are read", () => {
    expect(nextInDoc([12, 9], new Set([12]), unread)).toEqual({ kind: "comment", number: 9, left: 1 });
    // Opened at its top, or at a comment that is not for the reader: from the first one.
    expect(nextInDoc([12, 9], new Set([3]), mention)).toEqual({ kind: "comment", number: 12, left: 2 });
    expect(nextInDoc([12, 9], new Set([12, 9]), unread)).toEqual({ kind: "unread" });
    expect(nextInDoc([12, 9], new Set([12, 9]), mention)).toEqual({ kind: "mention", doc: mention });
    expect(nextInDoc([12, 9], new Set([12, 9]), undefined)).toBeUndefined();
    expect(nextInDoc([], new Set(), undefined)).toBeUndefined();
  });
});
