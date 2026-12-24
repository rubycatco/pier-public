import { describe, expect, it } from "vitest";

import type { TaskAskDto } from "@pier/shared/protocol";

import { requestsNow } from "./requestNow.ts";

type Task = Parameters<typeof requestsNow>[0];

const one = { waiting_on: "approval", waiting_for: "ann", waiting_for_kind: "human", waiting_later_until: null, waiting_event_id: "a" } as const;
const task: Task = { status: "waiting", ...one };
const several = (...asks: Partial<TaskAskDto>[]): Task => ({ ...task, asks: asks.map((ask) => ({ ...one, ...ask }) as TaskAskDto) });
const stand = (now: Task, requests: readonly string[]) => {
  const { waits, later, others } = requestsNow(now, requests, "ann");
  return { waits: waits.map((ask) => ask.waiting_event_id), later, others };
};
const over = { waits: [], later: false, others: [] };

describe("requestsNow (T-1725)", () => {
  it("lets only the request that was opened be answered, and only while it waits on the reader now", () => {
    expect(stand(task, ["a"])).toEqual({ ...over, waits: ["a"] });
    expect(stand({ ...task, waiting_later_until: "2026-12-24T08:00:00Z" }, ["a"])).toEqual({ ...over, later: true });
    expect(stand({ ...task, status: "in_progress", waiting_on: null, waiting_event_id: null }, ["a"])).toEqual(over);
  });

  it("offers another request only when the reader can answer that one here", () => {
    expect(stand({ ...task, waiting_event_id: "b" }, ["a"])).toEqual({ ...over, others: ["b"] });
    expect(stand({ ...task, waiting_event_id: "b", waiting_for: "bob" }, ["a"])).toEqual(over);
    expect(stand({ ...task, waiting_event_id: null }, ["a"])).toEqual(over);
  });

  it("tells apart the several things one Task asks", () => {
    const now = several({ waiting_event_id: "a" }, { waiting_event_id: "b" }, { waiting_event_id: "c", waiting_for: "bob" }, { waiting_event_id: "d" });
    expect(stand(now, ["a", "b", "gone"])).toEqual({ waits: ["a", "b"], later: false, others: ["d"] });
    expect(stand(now, [])).toEqual({ ...over, others: ["a", "b", "d"] });
  });
});
