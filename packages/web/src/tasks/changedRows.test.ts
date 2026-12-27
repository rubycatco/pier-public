import { describe, expect, it } from "vitest";

import type { TaskDto, TasksResponse } from "@pier/shared/protocol";

import { listRule, placeRows, type ChangedRows, type ListRule } from "./changedRows.ts";

const task = (number: number, more: Partial<TaskDto> = {}): TaskDto =>
  ({ ref: `T-${number}`, title: `Task ${number}`, status: "todo", labels: {}, origin_message_id: null, merged_prs: [], ...more }) as TaskDto;
const rows = (...changed: (TaskDto | string)[]): ChangedRows =>
  new Map(changed.map((each) => (typeof each === "string" ? [each, null] : [each.ref, each])));
const held = (tasks: readonly TaskDto[], truncated = false): TasksResponse => ({ tasks, truncated });
const unknown = (): undefined => undefined;
const numbers = (list: TasksResponse | undefined) => list && [...list.tasks.map(({ ref }) => Number(ref.slice(2))), ...(list.truncated ? ["more"] : [])];
const open: ListRule = listRule(["tasks", "open"], "alice")!;
const closed: ListRule = { ...listRule(["tasks", "closed"], "alice")!, limit: 2 };
const done = (number: number) => task(number, { status: "done" });
const holds = (key: readonly unknown[], each: TaskDto) => listRule(["tasks", ...key], "alice")?.holds(each);
const ask = (waiting_for: string, more: Partial<TaskDto> = {}) =>
  ({ waiting_on: "answer", waiting_for, waiting_for_kind: "human", waiting_later_until: null, ...more }) as Partial<TaskDto>;
const waits = (...asks: Partial<TaskDto>[]) => task(1, { status: "waiting", ...asks[0], asks: asks as unknown as TaskDto["asks"] });
const pr = (deployed?: boolean) => [{ repo: "example/pier", number: 1, url: "", merge_commit: "a", ...(deployed === undefined ? {} : { deployed }) }];

describe("listRule", () => {
  it("knows which Tasks each list holds", () => {
    expect([holds(["open"], task(1)), holds(["open"], done(1)), holds(["closed"], task(1, { status: "canceled" })), holds(["closed", "completion"], task(1))]).toEqual([true, false, true, false]);
    expect([holds(["outcome", "D-3"], task(1, { labels: { outcome: "D-3" } })), holds(["outcome", "D-3"], task(1, { labels: { outcome: "D-31" } }))]).toEqual([true, false]);
    expect([holds(["origin", 0, "m-1,m-2"], task(1, { origin_message_id: "m-2" })), holds(["origin", "threads", "m-1"], task(1, { origin_message_id: "m-2" })), holds(["origin", 0, "m-1"], task(1))]).toEqual([true, false, false]);
    expect([holds(["refs", "T-1,T-2"], task(2)), holds(["refs", "T-12"], task(1))]).toEqual([true, false]);
  });

  it("counts any one of the things a Task asks, those put off with Later too, and only what it asks this person", () => {
    expect(holds(["waiting on me"], waits(ask("bob"), ask("alice")))).toBe(true);
    expect(holds(["waiting on me"], waits(ask("alice", { waiting_later_until: "2026-12-30T00:00:00.000Z" })))).toBe(true);
    expect(holds(["waiting on me"], waits(ask("bob")))).toBe(false);
    expect(holds(["waiting on me"], { ...waits(ask("alice")), status: "in_progress" })).toBe(false);
  });

  it("takes for not live only what is done and said not to be, as the server's own list does", () => {
    const key = ["undeployed", "abc"];
    expect([
      holds(key, task(1, { status: "done", merged_prs: pr(false) })),
      holds(key, task(1, { status: "in_progress", merged_prs: pr(false) })),
      holds(key, task(1, { status: "done", merged_prs: pr(true) })),
      holds(key, task(1, { status: "done", merged_prs: pr() })),
    ]).toEqual([true, false, false, false]);
  });

  it("knows no rule for a block's own query, for any other list, nor for what waits on a reader not known yet", () => {
    expect([["view", "status=done"], ["marks"], ["one", "T-1"], ["new list"]].map((key) => listRule(["tasks", ...key], "alice"))).toEqual([undefined, undefined, undefined, undefined]);
    expect(listRule(["tasks", "waiting on me"], undefined)).toBeUndefined();
  });
});

describe("placeRows", () => {
  it("replaces a row, puts a new one in its place by number and takes out one that left or is no longer seen", () => {
    const list = held([task(100), task(20), task(9)]);
    expect(placeRows(list, rows(task(20, { title: "Renamed" })), open, unknown)?.tasks[1]?.title).toBe("Renamed");
    expect(numbers(placeRows(list, rows(task(10)), open, unknown))).toEqual([100, 20, 10, 9]);
    expect(numbers(placeRows(list, rows(done(20)), open, unknown))).toEqual([100, 9]);
    expect(numbers(placeRows(list, rows("T-20"), open, unknown))).toEqual([100, 9]);
  });

  it("cuts a list at its limit, one in and one out of the same batch included", () => {
    expect(numbers(placeRows(held([done(9), done(8)]), rows(done(10)), closed, unknown))).toEqual([10, 9, "more"]);
    expect(numbers(placeRows(held([done(9), done(8)]), rows(done(10), task(9)), closed, unknown))).toEqual([10, 8]);
    expect(numbers(placeRows(held([done(9), done(8)], true), rows(done(10), task(9)), closed, unknown))).toEqual([10, 8, "more"]);
  });

  it("has a list cut short read again when one leaves it, as the page does not know which Task moves up", () => {
    expect(placeRows(held([done(10), done(9)], true), rows(task(9)), closed, unknown)).toBeUndefined();
  });

  it("has it read again when the only Task past its end may have left, which would make it whole", () => {
    const list = held([done(10), done(9)], true);
    expect(placeRows(list, rows(task(8)), closed, unknown)).toBeUndefined();
    expect(placeRows(list, rows(task(8)), closed, () => done(8))).toBeUndefined();
    // It was open before and still is; or another closed one is past the end for certain.
    expect(numbers(placeRows(list, rows(task(8)), closed, () => task(8)))).toEqual([10, 9, "more"]);
    expect(numbers(placeRows(list, rows(task(8), done(7)), closed, unknown))).toEqual([10, 9, "more"]);
    expect(numbers(placeRows(list, rows(task(8), done(11)), closed, unknown))).toEqual([11, 10, "more"]);
  });

  it("leaves a list cut short as it is when a Task past its end changes and stays there", () => {
    expect(numbers(placeRows(held([done(10), done(9)], true), rows(done(3)), closed, unknown))).toEqual([10, 9, "more"]);
  });

  it("gives after every step of random changes what reading each list again whole would", () => {
    const KEYS = [["open"], ["closed"], ["closed", "completion"], ["waiting on me"], ["outcome", "D-1"], ["undeployed", "abc"], ["origin", 0, "m-1,m-2"], ["refs", "T-3,T-5,T-14"]];
    let placed = 0;
    let readAgain = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const random = seeded(seed);
      const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
      const world = new Map<string, TaskDto>();
      const lists = KEYS.map((key) => {
        const rule = listRule(["tasks", ...key], "alice")!;
        return { rule: rule.limit === undefined ? rule : { ...rule, limit: 2 + Math.floor(random() * 3) }, data: held([]) };
      });
      const whole = (rule: ListRule): TasksResponse => {
        const { limit = Infinity } = rule;
        const all = [...world.values()].filter((each) => rule.holds(each)).toSorted((one, other) => Number(other.ref.slice(2)) - Number(one.ref.slice(2)));
        return held(all.slice(0, limit), all.length > limit);
      };
      const change = (number: number): TaskDto => {
        const status = pick(["todo", "in_progress", "waiting", "done", "canceled"] as const);
        const asked = ask(pick(["alice", "bob"]));
        return task(number, {
          status,
          title: `Task ${number}, ${random()}`,
          labels: random() < 0.5 ? { outcome: "D-1" } : {},
          origin_message_id: pick([null, "m-1", "m-3"]),
          merged_prs: random() < 0.5 ? [{ repo: "example/pier", number, url: "", merge_commit: "a", deployed: random() < 0.5 }] : [],
          ...(status === "waiting" ? { ...asked, asks: [asked] as unknown as TaskDto["asks"] } : {}),
        });
      };
      for (let number = 1; number <= 10; number++) world.set(`T-${number}`, change(number));
      for (const list of lists) list.data = whole(list.rule);
      let next = 11;
      for (let step = 0; step < 30; step++) {
        const changed = new Map<string, TaskDto | null>();
        for (let count = 1 + Math.floor(random() * 3); count > 0; count--) {
          const number = random() < 0.2 ? next++ : 1 + Math.floor(random() * (next - 1));
          const row = random() < 0.1 ? null : change(number);
          changed.set(`T-${number}`, row);
          if (row === null) world.delete(`T-${number}`);
          else world.set(`T-${number}`, row);
        }
        const were = new Map(lists.flatMap(({ data }) => data.tasks.map((each) => [each.ref, each] as const)));
        for (const list of lists) {
          const now = placeRows(list.data, changed, list.rule, (ref) => were.get(ref));
          if (now === undefined) readAgain++;
          else {
            placed++;
            expect(now, `seed ${seed}, step ${step}`).toEqual(whole(list.rule));
          }
          list.data = whole(list.rule);
        }
      }
    }
    // With lists this short, one is cut nearly always; the page's own are read again far more seldom.
    expect(readAgain / (placed + readAgain)).toBeLessThan(0.25);
  });
});

/** The same numbers on every run (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}
