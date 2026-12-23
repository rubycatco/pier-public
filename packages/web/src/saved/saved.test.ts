import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import type { ConversationDto, MessageDto, SavedIdsResponse, SavedItem } from "@pier/shared/protocol";

import { hashForTarget } from "../routes.ts";
import { pagesWithout, SAVED_IDS_KEY, updateSavedIds, SAVED_EXCERPT_LENGTH, savedExcerpt, savedItemHref, savedPlaceLabel, withoutSaved, withSaved } from "./saved.ts";

const conversation = (values: Partial<ConversationDto> = {}): ConversationDto => ({
  id: "c1",
  kind: "channel",
  name: "dev",
  target: "#dev",
  ...values,
});
const message = (values: Partial<MessageDto> = {}): MessageDto => ({
  id: "m1",
  conversation_id: "c1",
  conv_seq: 12,
  sender_id: "a1",
  sender_handle: "scout",
  kind: "chat",
  content: "keep this",
  mentions: [],
  created_at: "2026-12-12T10:00:00.000Z",
  ...values,
});
const item = (values: Partial<SavedItem> = {}): SavedItem => ({
  id: "s1",
  saved_at: "2026-12-12T11:00:00.000Z",
  conversation: conversation(),
  message: message(),
  ...values,
});

describe("savedItemHref", () => {
  it("opens the message in its conversation, or its thread when it has replies", () => {
    expect(savedItemHref(item())).toBe("#/c/dev?m=12");
    expect(savedItemHref(item({ message: message({ thread_replies: 3 }) }))).toBe(hashForTarget("#dev:12"));
    expect(savedItemHref(item({ conversation: conversation({ kind: "dm", target: "@scout" }), message: message({ thread_replies: 1 }) }))).toBe(
      hashForTarget("@scout:12"),
    );
  });

  it("brings a saved reply into view in its thread, and a Task's message in the Task", () => {
    expect(savedItemHref(item({ conversation: conversation({ kind: "thread", target: "#dev:4" }), message: message({ conv_seq: 2 }) }))).toBe(
      `${hashForTarget("#dev:4")}?m=2`,
    );
    expect(savedItemHref(item({ conversation: conversation({ kind: "task", target: "T-42" }), message: message({ thread_replies: 2 }) }))).toBe(
      "#/t/T-42?m=12",
    );
  });

  it("leads nowhere once the message is out of sight", () => {
    expect(savedItemHref({ id: "s1", saved_at: "2026-12-12T11:00:00.000Z" })).toBeUndefined();
  });
});

describe("savedPlaceLabel", () => {
  it("names an archived channel by its name rather than its id", () => {
    const id = "0b0a3c64-5b39-4d9e-9a28-4f1f0bfe4a11";
    expect(savedPlaceLabel(conversation())).toBe("#dev");
    expect(savedPlaceLabel(conversation({ target: id, archived_at: "2026-12-01T00:00:00.000Z" }))).toBe("#dev");
    expect(savedPlaceLabel(conversation({ kind: "thread", target: `${id}:4` }))).toBe("#dev:4");
    expect(savedPlaceLabel(conversation({ target: id, name: null }))).toBe("Archived conversation");
  });
});

describe("savedExcerpt", () => {
  it("trims and cuts long text", () => {
    expect(savedExcerpt("  short \n")).toBe("short");
    expect(savedExcerpt("x".repeat(SAVED_EXCERPT_LENGTH + 10))).toBe(`${"x".repeat(SAVED_EXCERPT_LENGTH)}…`);
  });
});

describe("the caches of saves", () => {
  it("reloads all saved ids if the first read is pending, and only patches an existing map", async () => {
    const queries = new QueryClient();
    const first = Promise.withResolvers<SavedIdsResponse>();
    const complete = { saved: { m1: "s1", m2: "s2" } };
    let reads = 0;
    const stop = new QueryObserver(queries, {
      queryKey: SAVED_IDS_KEY,
      queryFn: async () => ++reads === 1 ? first.promise : complete,
    }).subscribe(() => undefined);
    try {
      await updateSavedIds(queries, ids => withSaved(ids, { id: "s2", message_id: "m2", saved_at: "2026-12-12T11:00:00.000Z" }));
      first.resolve({ saved: { m1: "s1" } });
      await first.promise;
      expect(queries.getQueryData(SAVED_IDS_KEY)).toEqual(complete);
      await updateSavedIds(queries, ids => withoutSaved(ids, "s2"));
      expect(queries.getQueryData(SAVED_IDS_KEY)).toEqual({ saved: { m1: "s1" } });
      expect(reads).toBe(2);
    } finally {
      stop();
    }
  });

  it("adds and removes a save by its id, in the map and in the pages", () => {
    const ids = withSaved({ saved: {} }, { id: "s1", message_id: "m1", saved_at: "2026-12-12T11:00:00.000Z" });
    expect(ids).toEqual({ saved: { m1: "s1" } });
    expect(withSaved(ids, { id: "s2", message_id: "m2", saved_at: "2026-12-12T11:01:00.000Z" })).toEqual({ saved: { m1: "s1", m2: "s2" } });
    expect(withoutSaved(ids, "s1")).toEqual({ saved: {} });

    const pages = { pages: [{ items: [item(), item({ id: "s2" })], next_cursor: "1_x" }, { items: [item({ id: "s3" })] }], pageParams: [] };
    expect(pagesWithout(pages, "s2")?.pages.map((page) => page.items.map((each) => each.id))).toEqual([["s1"], ["s3"]]);
  });
});
