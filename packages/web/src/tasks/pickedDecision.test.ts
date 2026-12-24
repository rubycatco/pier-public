import { describe, expect, it, vi } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { createOwnReplies } from "./ownReplies.ts";
import { newestCopy, pickInView, withPicked } from "./pickedDecision.ts";

const at = (second: number) => new Date(Date.UTC(2026, 11, 23, 12, 0, second)).toISOString();
const asked = (n: number, over: Partial<TaskDto> = {}) => ({
  id: `task-${n}`, ref: `T-${n}`, status: "waiting", waiting_on: "answer", waiting_for: "tao", waiting_for_kind: "human",
  waiting_event_id: `event-${n}`, updated_at: at(1), ...over,
}) as TaskDto;
const read = (dataUpdatedAt: number, ...tasks: TaskDto[]) => ({ data: { tasks }, dataUpdatedAt });
const refs = (tasks: readonly TaskDto[]) => tasks.map(({ ref }) => ref);

describe("newestCopy", () => {
  it("takes the copy changed last, even when an older one arrived after it", () => {
    const before = asked(2, { waiting_event_id: "event-old", updated_at: at(0) });
    const after = asked(2, { status: "in_progress", updated_at: at(9) });
    expect(newestCopy(asked(2), [read(50, after), read(99, before)])).toBe(after);
    expect(newestCopy(asked(2), [read(99, before)])).toEqual(asked(2));
  });

  it("takes the copy fetched last among equals, and the reader's own when no list has the Task", () => {
    const later = asked(2, { waiting_later_until: at(30) });
    expect(newestCopy(asked(2), [read(10, asked(2)), read(20, later)])).toBe(later);
    const chosen = asked(2);
    expect(newestCopy(chosen, [read(10, asked(1)), { data: undefined, dataUpdatedAt: 0 }])).toBe(chosen);
  });
});

describe("withPicked", () => {
  it("adds the chosen Task where it stood, or keeps the place the list has for it", () => {
    expect(refs(withPicked([asked(1)], asked(2), 1, "tao"))).toEqual(["T-1", "T-2"]);
    expect(refs(withPicked([], asked(2), 4, "tao"))).toEqual(["T-2"]);
    const again = asked(2, { waiting_event_id: "event-new" });
    const list = withPicked([asked(2), asked(1)], again, 1, "tao");
    expect(refs(list)).toEqual(["T-2", "T-1"]);
    expect(list[0]).toBe(again);
  });

  it("drops the chosen Task once it waits for nobody or somebody else, though the list still has it", () => {
    for (const over of [{ status: "in_progress" }, { waiting_for: "sam" }] as Partial<TaskDto>[]) {
      expect(refs(withPicked([asked(1), asked(2)], asked(2, over), 1, "tao"))).toEqual(["T-1"]);
    }
  });
});

describe("pickInView", () => {
  it("goes by whose the Task is now and by its Home, and leaves a message out of a channel's Board", () => {
    const now = asked(2, { assignee: "sam", home: null });
    expect(pickInView(now, { assignee: "@sam", home: "all" }, false)).toBe(true);
    expect(pickInView(now, { assignee: "@ana", home: "all" }, false)).toBe(false);
    expect(pickInView(now, { assignee: "all", home: "#general" }, true)).toBe(false);
    expect([pickInView(undefined, { assignee: "@ana", home: "all" }, false), pickInView(undefined, { assignee: "all", home: "#general" }, true)]).toEqual([true, false]);
  });
});

describe("own replies", () => {
  it("notes a reply while it is sent and after, by the request it answers, and nothing of one refused", async () => {
    const replies = createOwnReplies();
    const heard = vi.fn();
    replies.subscribe(heard);
    const answer = Promise.withResolvers<never>();
    const refusal = Promise.withResolvers<never>();
    const api = replies.note({
      answerTask: () => answer.promise, decideTask: () => refusal.promise, decideRequest: async () => ({}), setLater: async () => ({}),
    } as unknown as Api);

    const answering = api.answerTask("T-1", { answer: "Ship", waiting_event_id: "event-1" });
    expect(replies.get("event-1")).toBe("sending");
    answer.resolve(undefined as never);
    await answering;
    expect(replies.get("event-1")).toBe("sent");
    expect(heard).toHaveBeenCalledTimes(2);

    const deciding = api.decideTask("T-2", "approve", { waiting_event_id: "event-2" });
    expect(replies.get("event-2")).toBe("sending");
    refusal.reject(new Error("Asked again since."));
    await expect(deciding).rejects.toThrow("Asked again since.");
    expect(replies.get("event-2")).toBeUndefined();

    await api.decideRequest("message-3", "decline", {});
    await api.setLater("conversation-4", { for: "1h", waiting_event_id: "event-4" });
    expect([replies.get("message-3"), replies.get("event-4"), replies.get(null)]).toEqual(["sent", "sent", undefined]);
    await api.setLater("thread", { for: "someday", seq: 6 }, ["first", "second"]);
    expect([replies.get("first"), replies.get("second")]).toEqual(["sent", "sent"]);
    replies.forgetSent("first");
    expect(replies.get("first")).toBeUndefined();
    replies.forgetSent("event-4");
    expect(replies.get("event-4")).toBeUndefined();
  });
});
