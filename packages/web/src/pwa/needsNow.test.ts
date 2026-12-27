import { describe, expect, it } from "vitest";

import { inboxAttentionCount, type InboxResponse } from "@pier/shared/protocol";

import type { WaitingTaskLike } from "./harbourChime.ts";
import { needsNow } from "./needsNow.ts";
import type { Needs } from "./readNeeds.ts";

const small: Needs = {
  inbox: { entries: [], attention: { count: 2, capped: false }, asks: [] },
  tasks: [{ id: "t-1", status: "waiting", waiting_on: "answer", waiting_event_id: "e-1", waiting_since: "2026-12-26T08:00:00.000Z", waiting_later_until: null, workroom_conversation_id: "room-1" }],
};
const full: InboxResponse = { entries: [] };
const waiting: readonly WaitingTaskLike[] = [];
/** The full lists read at 100; hidden since 200 unless it says otherwise. */
const at = (more: { hiddenSince?: number | undefined; readAt?: number; needsStale?: boolean; inboxStale?: boolean; waitingStale?: boolean; data?: Needs | null | undefined }) =>
  needsNow({
    hiddenSince: "hiddenSince" in more ? more.hiddenSince : 200,
    needs: { data: "data" in more ? more.data : small, readAt: more.readAt ?? 210, stale: more.needsStale ?? false },
    inbox: { data: full, readAt: 100, stale: more.inboxStale ?? false },
    waiting: { data: waiting, readAt: 100, stale: more.waitingStale ?? false },
  });

/** Whether the small read says what the inbox, and the Tasks waiting on the reader, are once back in view. */
const back = (more: Parameters<typeof at>[0]) => {
  const now = at({ hiddenSince: undefined, ...more });
  return [now.inbox === small.inbox, now.waitingOnMeTasks === small.tasks];
};

describe("what waits on the reader now (T-2122)", () => {
  it("is what the small read says in a hidden tab", () => {
    const now = at({});
    expect([inboxAttentionCount(now.inbox), now.inboxUpdatedAt, now.waitingUpdatedAt, now.listedAt]).toEqual([2, 210, 210, { inbox: 100, tasks: 100 }]);
    expect(now.waitingOnMeTasks).toBe(small.tasks);
  });

  it("stays what the full lists said until the small read answers, when it is from the last time away, and when the server refused it", () => {
    for (const more of [{ data: undefined, readAt: 0 }, { readAt: 150 }, { data: null }]) {
      expect(at(more)).toEqual({ inbox: full, inboxUpdatedAt: 100, waitingOnMeTasks: waiting, waitingUpdatedAt: 100, listedAt: {} });
    }
  });

  it("back in view, stays the small read's until each full list is read again, unless that is no longer right either", () => {
    expect(back({ inboxStale: true, waitingStale: true })).toEqual([true, true]);
    expect(back({ inboxStale: true })).toEqual([true, false]);
    expect(back({})).toEqual([false, false]);
    expect(back({ inboxStale: true, waitingStale: true, needsStale: true })).toEqual([false, false]);
  });
});
