import { hashKey } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import type { ChannelsResponse, InboxResponse, MessageDto, TasksResponse } from "@pier/shared/protocol";

import type { Timeline } from "../messages/timeline.ts";
import { timelineKey } from "../messages/timelineStore.ts";
import { channelsToDrop, KEPT_CHANNELS, KEPT_ROWS, listsOf, partOf, shapeOf, timelineName } from "./parts.ts";

const message = (seq: number): MessageDto =>
  ({ id: `m${seq}`, conversation_id: "c1", conv_seq: seq, content: `text ${seq}`, mentions: [] }) as unknown as MessageDto;
const timeline = (kind: string, over: Partial<Timeline> = {}, archived_at: string | null = null): Timeline => ({
  conversation: { id: "c1", kind, name: "general", target: "#general", archived_at } as Timeline["conversation"],
  messages: [message(1), message(2)],
  hasEarlier: false,
  readSeqAtOpen: 1,
  ...over,
});

describe("what is kept of the page's lists", () => {
  it("leaves out the requests of the inbox, which hold whole messages, also from direct conversations", () => {
    const inbox = { entries: [], requests: [{ message: { content: "secret words" } }] } as unknown as InboxResponse;
    for (const key of [["inbox"], ["inbox", "threads"]]) expect(partOf(key, inbox)?.value).toEqual({ entries: [] });
    const activity = { pages: [inbox, inbox], pageParams: [undefined, "before"] };
    expect(partOf(["inbox", "activity"], activity)?.value).toEqual({ pages: [{ entries: [] }], pageParams: [undefined] });
  });

  it("leaves out what agents were doing on a Task", () => {
    const task = { ref: "T-1", title: "One", active_run: { id: "r" }, active_panel: { id: "p" }, queued_wake: { id: "w" } };
    for (const which of ["open", "closed", "waiting on me"]) {
      const part = partOf(["tasks", which], { tasks: [task], truncated: false } as unknown as TasksResponse);
      expect(part?.value).toEqual({ tasks: [{ ref: "T-1", title: "One" }], truncated: false });
    }
  });

  it("keeps the messages of channels only", () => {
    for (const kind of ["channel", "private"]) expect(partOf(["timeline", "#general"], timeline(kind))?.name).toBe(timelineName("c1"));
    for (const kind of ["dm", "thread", "task", "doc"]) expect(partOf(["timeline", "#general"], timeline(kind))).toBeUndefined();
    expect(partOf(["timeline", "#general"], timeline("channel", {}, "2026-12-01T00:00:00Z"))).toBeUndefined();
    expect(partOf(["timeline", "@alice"], { conversation: undefined, messages: [], hasEarlier: false, readSeqAtOpen: 0 })).toBeUndefined();
  });

  it("keeps no more rows of Activity than a first screen shows, and the whole of the lists that are counted", () => {
    const inbox = { entries: Array.from({ length: 70 }, (_, index) => ({ target: `#c${index}` })) } as unknown as InboxResponse;
    const first = { entries: inbox.entries.slice(0, KEPT_ROWS) };
    for (const key of [["inbox"], ["inbox", "threads"]]) expect(partOf(key, inbox)?.value).toEqual(inbox);
    expect(partOf(["inbox", "activity"], { pages: [inbox], pageParams: [undefined] })?.value).toEqual({ pages: [first], pageParams: [undefined] });
  });

  it("keeps the newest messages, all of them read, so that it marks nothing as new", () => {
    const messages = Array.from({ length: 70 }, (_, index) => message(index + 1));
    const kept = partOf(["timeline", "#general"], timeline("channel", { messages, readSeqAtOpen: 3 }))?.value as Timeline;
    expect(kept.messages).toHaveLength(KEPT_ROWS);
    expect(kept.messages.map(({ conv_seq }) => conv_seq)).toEqual(messages.slice(-KEPT_ROWS).map(({ conv_seq }) => conv_seq));
    expect(kept).toMatchObject({ hasEarlier: true, readSeqAtOpen: 70 });
  });

  it("keeps the previews of threads only under the messages it keeps", () => {
    const messages = Array.from({ length: 70 }, (_, index) => message(index + 1));
    const thread_summaries = [3, 50, 51, 70].map((seq) => ({ seq, target: `#general:${seq}`, replies: 1, latest_replies: [{ sender_handle: "alice", text: `reply ${seq}` }] }));
    const kept = partOf(["timeline", "#general"], timeline("channel", { messages, thread_summaries }))?.value as Timeline;
    expect(kept.thread_summaries).toEqual(thread_summaries.slice(2));
  });

  it("keeps nothing else", () => {
    for (const key of [["me"], ["runs"], ["wakes", "all"], ["docs", "list"], ["inbox", "docs"], ["inbox", "thread-history"], ["saved"],
      ["tasks", "one", "T-1"], ["tasks", "origin", "0", "m1"], ["channels", "manage"], ["actors", "in", "#general"], ["threads", "#general"], ["mobile-preview", "@alice"]]) {
      expect(partOf(key, { any: "thing" }), key.join()).toBeUndefined();
    }
    expect(partOf(["inbox"], undefined)).toBeUndefined();
  });

  it("finds a channel's messages under the name it had in the kept list, and not under one it does not know", () => {
    const channels = { channels: [{ id: "c1", target: "#general" }] } as unknown as ChannelsResponse;
    const parts = new Map<string, unknown>([[hashKey(["channels"]), channels], [timelineName("c1"), "one"], [timelineName("c2"), "two"]]);
    expect([...listsOf(parts)]).toEqual([[hashKey(["channels"]), channels], [hashKey(timelineKey("#general")), "one"]]);
  });

  it("drops the channels looked at longest ago, and those the reader no longer sees", () => {
    const kept = Array.from({ length: KEPT_CHANNELS + 2 }, (_, index) => ({ name: timelineName(`c${index}`), seen: index }));
    expect(channelsToDrop([...kept, { name: hashKey(["inbox"]), seen: 0 }], undefined)).toEqual([timelineName("c1"), timelineName("c0")]);
    const seen = { channels: kept.slice(0, 3).map(({ name }) => ({ id: name.slice("timeline ".length) })) } as unknown as ChannelsResponse;
    expect(channelsToDrop(kept, seen)).toHaveLength(KEPT_CHANNELS - 1);
    expect(channelsToDrop(kept.slice(0, 3), seen)).toEqual([]);
  });

  it("gives each kind of list the number of its own fields", () => {
    const known = { inbox: "aa", tasks: "bb" };
    expect(shapeOf("inbox", known)).not.toBe(shapeOf("tasks", known));
    expect(shapeOf("inbox", known)).toBe(shapeOf("inbox", { inbox: "aa" }));
  });
});
