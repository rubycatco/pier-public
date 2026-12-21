import { expect, it } from "vitest";

import type { InboxEntry } from "@pier/shared/protocol";
import { messageText } from "../messages/docReview.ts";
import { discussionOf } from "./discussion.ts";

it("keeps reviews in Comments, using only discussion unread and mentions for the chat badge", () => {
  const doc = { title: "Plan", status: "working", version: 1, open_comments: 2, needs_me: true } as const;
  const entry: InboxEntry = {
    conversation: { id: "one", kind: "doc", name: null, target: "D-1" },
    doc, unread: 4, unread_capped: false, mentioned: true, last_chat_at: null,
  };
  expect(discussionOf("one", false, { entries: [entry] })).toEqual({ visible: false, unread: undefined });
  const discussion = { unread: 1, mentioned: false, unread_capped: false };
  const news = { entries: [{ ...entry, doc: { ...doc, discussion } }] };
  expect(discussionOf("two", false, news).visible).toBe(false);
  expect(discussionOf("one", false, news)).toEqual({ visible: true, unread: { count: 1, capped: false, mentioned: false } });
  expect(discussionOf("one", true, undefined).visible).toBe(true);
  expect(discussionOf("one", undefined, undefined).visible).toBe(true);
});

it("keeps unmarked text intact and only omits what the server identified", () => {
  const body = "Example\n\n> pier doc show D-1\n\n```\npier doc show D-1\n```";
  const content = body + "\n\npier doc show D-1";
  expect(messageText({ content })).toBe(content);
  expect(messageText({ content, doc_review: { ref: "D-1", end: body.length } })).toBe(body);
});
