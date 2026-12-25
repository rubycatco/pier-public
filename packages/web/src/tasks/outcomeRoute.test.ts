import { describe, expect, it } from "vitest";

import { outcomeSummary, type OutcomeRow, type TaskDto, type TaskStatus } from "@pier/shared/protocol";

import { firstSentence, outcomeRoute, routeView, standing, type RouteView } from "./outcomeRoute.ts";

const ME = "ada";
/** The text's width on a wide screen, and on a phone. */
const WIDE = 688;
const PHONE = 358;

type Made = Partial<TaskDto> & { readonly needs?: readonly TaskDto[] };
const task = (number: number, status: TaskStatus = "todo", { needs = [], ...overrides }: Made = {}): TaskDto =>
  ({
    ref: `T-${number}`,
    title: `Task ${number}`,
    status,
    waiting_on: status === "waiting" ? "external" : null,
    waiting_note: null,
    waiting_for: null,
    waiting_for_kind: null,
    waiting_since: null,
    decisions: [],
    assignee: "keel",
    depends_on: needs.map(({ ref, title, status: now }) => ({ ref, title, status: now })),
    updated_at: `2026-12-01T10:00:00.${String(number % 1000).padStart(3, "0")}Z`,
    ...overrides,
  }) as TaskDto;

const asksMe = { waiting_on: "answer", waiting_for: ME, waiting_for_kind: "human" } as const;
const rowsOf = (tasks: readonly TaskDto[]) => outcomeSummary(tasks, ME).rows;
const routeOf = (tasks: readonly TaskDto[]) => outcomeRoute(rowsOf(tasks), ME);
const refs = (rows: readonly OutcomeRow[]) => rows.map((row) => row.task.ref.slice(2)).join(" ");
/** `1-2 3-4 | 5`: a dash is a line, `|` stands between chains, and a dash in front leads from what is done. */
const drawn = (view: RouteView) => (view.doneLeads ? "-" : "") + view.chains.map((each) => each.map(refs).join("-")).join(" | ");

const shownRefs = (chains: RouteView["chains"]) => new Set(chains.flat(2).map((row) => row.task.ref));

/** Seven Tasks in one chain, two pairs of them side by side, as in D-274. */
function inOneChain(first: TaskStatus = "waiting"): TaskDto[] {
  const a = task(1647, first);
  const [b, c] = [task(1648, "todo", { needs: [a] }), task(1649, "todo", { needs: [a] })];
  const d = task(1650, "todo", { needs: [b, c] });
  const e = task(1651, "todo", { needs: [d] });
  return [task(1653, "todo", { needs: [e] }), task(1652, "todo", { needs: [e] }), e, d, c, b, a];
}

/** Twelve done, ten under way and eleven that have not started, in several chains, as in D-231. */
function many(): TaskDto[] {
  const done = Array.from({ length: 12 }, (_, index) => task(1200 + index, "done"));
  const underWay = Array.from({ length: 10 }, (_, index) => task(1300 + index, index === 4 ? "waiting" : "in_progress"));
  const later = Array.from({ length: 11 }, (_, index) => task(1400 + index, "todo", { needs: index < 3 ? [underWay[index]!, underWay[0]!] : [] }));
  return [...done, ...underWay, ...later];
}

describe("the order of a Doc's Tasks", () => {
  it("puts what others need first and what can be done at once side by side, whatever was changed last", () => {
    const route = routeOf(inOneChain());
    expect(route.chains.map((each) => each.map(refs))).toEqual([["1647", "1648 1649", "1650", "1651", "1652 1653"]]);
    expect(drawn(routeView(route, WIDE))).toBe("1647-1648 1649-1650-1651-1652 1653");
    expect(refs(route.now)).toBe("1647");
  });

  it("claims no order where nothing says one: loose Tasks stay apart from a chain", () => {
    expect(drawn(routeView(routeOf([task(3), task(1), task(2)]), WIDE))).toBe("1 | 2 | 3");
    const start = task(5, "in_progress");
    const route = routeOf([task(1), start, task(9, "todo", { needs: [start] }), task(6, "waiting")]);
    // What has work under way comes first, then by number.
    expect(drawn(routeView(route, WIDE))).toBe("5-9 | 6 | 1");
  });

  it("orders nothing that goes round in a circle, and still orders the rest", () => {
    const [a, b] = [task(1), task(2)];
    const [first, second] = [task(3), task(4)];
    const circle = [{ ...a, depends_on: [b] }, { ...b, depends_on: [a] }] as TaskDto[];
    expect(drawn(routeView(routeOf([...circle, { ...second, depends_on: [first] } as TaskDto, first]), WIDE))).toBe("1 | 2 | 3-4");
  });

  it("leaves a Task of another Doc out of the route and says that it is needed", () => {
    const elsewhere = task(900, "in_progress");
    const canceled = task(7, "canceled");
    const tasks = [task(1), task(2, "todo", { needs: [elsewhere] }), task(3, "todo", { needs: [canceled] }), canceled];
    const route = routeOf(tasks);
    const open = new Set(["T-1", "T-2", "T-3"]);
    expect(drawn(routeView(route, WIDE))).toBe("1 | 2 | 3");
    expect(refs(route.canceled)).toBe("7");
    expect(route.chains.flat(2).map((row) => standing(row, ME, open))).toEqual([null, "needs T-900", "needs T-7"]);
    // Nothing is under way, so the one that can start is next.
    expect(route.next?.task.ref).toBe("T-1");
  });

  it("leads a line from what is done only when the whole route starts there", () => {
    const [first, second] = [task(1, "done"), task(2, "done")];
    const third = task(3, "in_progress", { needs: [first, second] });
    const chained = [first, second, third, task(4, "todo", { needs: [third] })];
    expect(drawn(routeView(routeOf(chained), WIDE))).toBe("-3-4");
    expect(drawn(routeView(routeOf([...chained, task(5)]), WIDE))).toBe("3-4 | 5");
    expect(drawn(routeView(routeOf([first, task(3)]), WIDE))).toBe("3");
    expect(routeOf([first, second])).toMatchObject({ chains: [], now: [], next: undefined });
  });

  it("names first what waits on the reader, then what waits and holds up most, then work in progress", () => {
    const asked = task(1, "waiting", asksMe);
    const later = task(2, "waiting", { ...asksMe, waiting_later_until: "2026-12-30T00:00:00.000Z" });
    const holding = task(3, "waiting");
    const [half, end] = [task(4, "todo", { needs: [holding] }), task(5, "todo")];
    const working = task(8, "in_progress");
    const tasks = [working, later, holding, half, { ...end, depends_on: [half] } as TaskDto, asked, task(9, "waiting")];
    expect(refs(routeOf(tasks).now)).toBe("1 3 2 9 8");
  });
});

describe("what of the route fits in two rows", () => {
  it("folds what has not started when there are several chains, and keeps all that is under way", () => {
    const view = routeView(routeOf(many()), WIDE);
    expect(view).toMatchObject({ hidden: 11, hiddenLabel: "later", hiddenJoined: false });
    expect(drawn(view)).toBe("1300 | 1301 | 1302 | 1303 | 1304 | 1305 | 1306 | 1307 | 1308 | 1309");
  });

  it("cuts the far end off one chain on a phone, with a line to what is left out", () => {
    const view = routeView(routeOf(inOneChain()), PHONE);
    expect(view).toMatchObject({ hidden: 2, hiddenLabel: "later", hiddenJoined: true });
    expect(drawn(view)).toBe("1647-1648 1649-1650-1651");
  });

  it("counts the Tasks of one stage as one piece that touches, and wraps it by itself only where no row holds it", () => {
    const start = task(1000);
    const mates = (count: number) => [start, ...Array.from({ length: count }, (_, index) => task(1001 + index, "todo", { needs: [start] }))];
    // A stub of four digits is 74.6px wide, and 28px lead to a stage: the pair takes 176.2px, with one edge for both.
    // At 177 each is on a row of its own. At 176 the pair wraps too, which would make three.
    expect(routeView(routeOf(mates(2)), 177).hidden).toBe(0);
    expect(routeView(routeOf(mates(2)), 176).hidden).toBeGreaterThan(0);
    // Nine beside each other are wider than the text, and more than a row of their own.
    expect(routeView(routeOf(mates(8)), WIDE).hidden).toBe(0);
    expect(routeView(routeOf(mates(9)), WIDE).hidden).toBeGreaterThan(0);
  });

  it("counts one Task done as wide as its stub, which is wider than a fold", () => {
    const tasks = inOneChain("done").map((each) => (each.ref === "T-1653" ? { ...each, status: "in_progress" as const } : each));
    // The far end is under way, so nothing can be cut off it, and the whole would take three rows.
    expect(routeView(routeOf(tasks), PHONE).hidden).toBeGreaterThan(0);
    expect(routeView(routeOf(tasks), WIDE).hidden).toBe(0);
  });

  it("keeps the stage under way of a chain, however far along it is", () => {
    const [first, ...rest] = Array.from({ length: 9 }, (_, index) => index);
    const tasks: TaskDto[] = [task(1000 + first!)];
    for (const index of rest) tasks.push(task(1000 + index, index === 7 ? "in_progress" : "todo", { needs: [tasks.at(-1)!] }));
    const view = routeView(routeOf(tasks), PHONE);
    expect(drawn(view)).toContain("1007");
    expect(view.hidden).toBeGreaterThan(0);
    // What it needs has no room, so its line names it, as the list does not have to.
    const [now] = routeOf(tasks).now;
    expect(standing(now!, ME, shownRefs(view.chains))).toBe("needs T-1006");
    expect(standing(now!, ME, shownRefs(routeOf(tasks).chains))).toBeNull();
  });

  it("drops the least worth a look where not even the work under way fits, and counts them all", () => {
    const tasks = [...many(), task(1500, "waiting", asksMe)];
    const view = routeView(routeOf(tasks), PHONE);
    const shown = view.chains.flat(2).map((row) => row.task.ref);
    expect(shown).toContain("T-1500");
    expect(shown).toContain("T-1304");
    expect(view.hiddenLabel).toBe("more");
    expect(shown.length + view.hidden).toBe(22);
  });
});

/** Twelve waiting Tasks, too many for a phone: what has not started is left out. */
const crowd = () => Array.from({ length: 12 }, (_, index) => task(2000 + index, "waiting"));

describe("a chain with Tasks left out of its middle", () => {
  it("draws no line between two Tasks that only share what is left out", () => {
    const start = task(1000);
    const between = task(1001, "todo", { needs: [start] });
    const [one, other] = [task(1002, "waiting", { needs: [start], ...asksMe }), task(1003, "waiting", { needs: [between], ...asksMe })];
    expect(drawn(routeView(routeOf([start, between, one, other, ...crowd()]), PHONE))).toMatch(/^1002 \| 1003 \| /);
    // A line stays where one shown needs another shown.
    const direct = task(1003, "waiting", { needs: [one], ...asksMe });
    expect(drawn(routeView(routeOf([start, one, direct, ...crowd()]), PHONE))).toMatch(/^1002-1003 \| /);
  });

  it("leads from what is done once at most", () => {
    const chain = [task(1000, "done")];
    for (let index = 1; index < 16; index += 1) chain.push(task(1000 + index, index % 2 === 1 ? "waiting" : "todo", { needs: [chain.at(-1)!] }));
    const view = routeView(routeOf(chain), PHONE);
    expect(view.chains.length).toBeGreaterThan(1);
    expect(view.doneLeads).toBe(false);
  });
});

describe("why a Task is where it is", () => {
  it("takes the first sentence, not the dots inside a version or a link's marks", () => {
    expect(firstSentence("等 2.4.0 发布满 3 天：2026-01-05 09:30 UTC。之后合并 PR #12。")).toBe("等 2.4.0 发布满 3 天：2026-01-05 09:30 UTC");
    expect(firstSentence("PR #34 随下一次部署上线；再看结果。")).toBe("PR #34 随下一次部署上线");
    expect(firstSentence("Merge [PR #81](https://example.com/81)? It is **green**.\n\nMore.")).toBe("Merge PR #81?");
    expect(firstSentence("  ")).toBeNull();
    expect(firstSentence(null)).toBeNull();
  });

  it("says the question to the reader, whom else it waits on, and nothing for a Task that waits for its turn", () => {
    const tasks = [
      task(1, "waiting", { ...asksMe, waiting_note: "Deploy now? The build is ready." }),
      task(2, "waiting", { waiting_on: "answer", waiting_for: "tibo", waiting_for_kind: "agent", waiting_note: "Is the plan right?" }),
      task(3, "waiting"),
      task(4),
    ];
    const said = new Map(rowsOf(tasks).map((row) => [row.task.ref, standing(row, ME, new Set())]));
    expect(Object.fromEntries(said)).toEqual({
      "T-1": "Deploy now?", "T-2": "waits on @tibo for an answer: Is the plan right?", "T-3": "waits on something outside Pier", "T-4": null,
    });
  });
});
