import { describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import { fetchOrder, freshestTasks } from "./freshest.ts";

const list = (dataUpdatedAt: number, ...tasks: { ref: string; title: string }[]) => ({ data: { tasks: tasks as unknown as TaskDto[] }, dataUpdatedAt });

describe("the Tasks several lists hold", () => {
  it("takes each from the list fetched last, whatever the order the lists come in", () => {
    const early = list(1, { ref: "T-1", title: "old" }, { ref: "T-2", title: "only here" });
    const late = list(2, { ref: "t-1", title: "new" });
    for (const lists of [[early, late], [late, early]]) {
      expect([...freshestTasks(lists)].map(([ref, { title }]) => [ref, title])).toEqual([["T-1", "new"], ["T-2", "only here"]]);
    }
    expect(freshestTasks([{ data: undefined, dataUpdatedAt: 0 }]).size).toBe(0);
  });

  it("keys a memo by which list came last, not by when each was fetched", () => {
    expect(fetchOrder([list(1), list(2)])).toBe(fetchOrder([list(5), list(9)]));
    expect(fetchOrder([list(1), list(2)])).not.toBe(fetchOrder([list(3), list(2)]));
  });
});
