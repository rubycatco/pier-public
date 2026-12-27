import { describe, expect, it } from "vitest";

import { addChange, bothChanges } from "./changeEvents.ts";
import type { ChangeEvent } from "./eventSocket.ts";

const named = (...task_refs: string[]): ChangeEvent => ({ type: "task:updated", task_refs });
const any: ChangeEvent = { type: "task:updated" };
const line = (wakes_changed?: false, conversation_id = "c-1"): ChangeEvent => ({ type: "conv:updated", conversation_id, ...(wakes_changed === undefined ? {} : { wakes_changed }) });
const batchOf = (...events: ChangeEvent[]) => {
  const batch = new Map<string, ChangeEvent>();
  for (const event of events) addChange(batch, event);
  return [...batch.values()];
};

describe("two events that are one (T-2122)", () => {
  it("name every Task that either names", () => {
    expect(batchOf(named("T-1", "T-2"), named("T-2", "T-3"))).toEqual([named("T-1", "T-2", "T-3")]);
  });

  it("name none once either does not", () => {
    for (const events of [[any, named("T-1")], [named("T-1"), any]]) expect(batchOf(...events)).toEqual([any]);
    expect(bothChanges(named("T-1"), any)).toEqual(any);
  });

  it("leave the wakes alone only when both say so, and only of one conversation", () => {
    expect(bothChanges(line(false), line(false))).toEqual(line(false));
    expect([bothChanges(line(), line(false)), bothChanges(line(false), line())]).toEqual([line(), line()]);
    expect(batchOf(line(false), line(undefined, "c-2"))).toEqual([line(false), line(undefined, "c-2")]);
  });
});
