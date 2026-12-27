import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskDto, TasksResponse, WebServerFrame } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { currentFetchCause } from "../api/fetchCause.ts";
import { CLOSED_TASKS_FETCHED } from "../tasks/board.ts";
import { listRule } from "../tasks/changedRows.ts";
import { connectEvents, type SocketListener } from "./eventSocket.ts";
import { createTaskRows } from "./taskRows.ts";
import { createLiveSyncController, LIVE_SYNC_BATCH_MS } from "./useLiveSync.ts";

const numberOf = ({ ref }: TaskDto): number => Number(ref.slice(2));
const task = (number: number, more: Partial<TaskDto> = {}): TaskDto =>
  ({ ref: `T-${number}`, title: `Task ${number}`, status: "todo", labels: {}, origin_message_id: null, merged_prs: [], workroom_conversation_id: `room-${number}`, ...more }) as TaskDto;

/** What one request takes: how long until the server reads its rows, how long until the answer is there, whether it fails. */
interface Trip {
  readonly reads: number;
  readonly lands: number;
  readonly fails?: boolean;
}

const atOnce = (): Trip => ({ reads: 0, lands: 0 });

/** A server that holds Tasks, a page that shows lists of them, and the socket between the two. */
function world(tasks: readonly TaskDto[]) {
  const held = new Map(tasks.map((each) => [each.ref, each]));
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } });
  queries.setQueryData(["me"], { actor: { handle: "alice" } });
  let nextTrip = atOnce;
  let visible = true;
  /** Each request as `<what> <the cause it said>`. */
  const asked: string[] = [];
  const answer = async <T,>(what: string, read: () => T): Promise<T> => {
    asked.push(`${what} ${currentFetchCause() ?? "-"}`);
    const { reads, lands, fails } = nextTrip();
    if (reads > 0) await new Promise((resolve) => setTimeout(resolve, reads));
    const rows = read();
    if (lands > 0) await new Promise((resolve) => setTimeout(resolve, lands));
    if (fails === true) throw new Error("The request failed.");
    return rows;
  };
  /** The list as the server would answer it now. `view` is a block's own query, which the page cannot judge. */
  const whole = (key: QueryKey): TasksResponse => {
    const rule = listRule(key, "alice") ?? { holds: ({ title }: TaskDto) => title.length % 2 === 0 };
    const { limit = Infinity } = rule;
    const all = [...held.values()].filter((each) => rule.holds(each)).toSorted((one, other) => numberOf(other) - numberOf(one));
    return { tasks: all.slice(0, limit), truncated: all.length > limit };
  };
  const api = {
    tasksByRefs: (refs: readonly string[]) =>
      answer(`rows ${refs.join()}`, () => ({ tasks: refs.flatMap((ref) => held.get(ref) ?? []), truncated: false })),
  } as unknown as Api;
  const sync = createLiveSyncController({ api, queries, isVisible: () => visible, onUnauthenticated: () => undefined });
  sync.readRowsWith(createTaskRows);
  let page: SocketListener | undefined;
  const socket = connectEvents({
    url: "ws://pier.test",
    token: "t",
    open: (_url, listener) => {
      page = listener;
      return { send: () => undefined, close: () => undefined };
    },
    onReady: () => undefined,
    onEvent: (event) => sync.apply(event),
    onLiveness: () => undefined,
    onUnauthenticated: () => undefined,
  });
  page?.opened();
  return {
    held,
    queries,
    asked,
    whole,
    sync,
    now: (key: QueryKey) => queries.getQueryData<TasksResponse>(key),
    refs: (key: QueryKey) => queries.getQueryData<TasksResponse>(key)?.tasks.map(({ ref }) => ref),
    trips(next: () => Trip) {
      nextTrip = next;
    },
    /** Reads the list and shows it, or keeps it as a page does one it showed before. */
    async show(key: QueryKey, onScreen = true) {
      const observer = new QueryObserver(queries, { queryKey: key, queryFn: () => answer(key.slice(1).join("/"), () => whole(key)) });
      const stop = observer.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      if (onScreen) stops.push(stop);
      else stop();
    },
    put(...changed: TaskDto[]) {
      for (const each of changed) held.set(each.ref, each);
    },
    hear: (...frames: (WebServerFrame | object)[]) => frames.forEach((frame) => page?.said(JSON.stringify(frame))),
    hide(hidden: boolean) {
      visible = !hidden;
      if (visible) sync.refresh({ cause: "resume" });
    },
    end() {
      socket.close();
      sync.dispose();
    },
  };
}

const stops: (() => void)[] = [];
const batch = () => vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
const named = (...task_refs: string[]) => ({ type: "task:updated", task_refs });
const OPEN = ["tasks", "open"];
const CLOSED = ["tasks", "closed"];
const ORIGIN = ["tasks", "origin", 0, "m-1"];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the Tasks an event names", () => {
  it("are read once for every list held, on screen or not, and no list is read again", async () => {
    const page = world([task(1, { origin_message_id: "m-1" }), task(2)]);
    await page.show(OPEN);
    await page.show(CLOSED);
    await page.show(ORIGIN, false);
    page.asked.length = 0;

    page.put(task(1, { status: "done", origin_message_id: "m-1" }), task(3));
    page.hear(named("T-1"), named("t-3"));
    await batch();

    expect(page.asked).toEqual(["rows T-1,T-3 task"]);
    expect([page.refs(OPEN), page.refs(CLOSED), page.now(ORIGIN)?.tasks[0]?.status]).toEqual([["T-3", "T-2"], ["T-1"], "done"]);
    page.end();
  });

  it("are any Task when the event names none, too many or what is no Task: all is read again, wakes too", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    for (const frame of [{ type: "task:updated" }, named(), named("T-1", "D-2"), { type: "task:updated", task_refs: "T-1" }, named(...Array.from({ length: 101 }, (_, index) => `T-${index + 1}`))]) {
      page.queries.setQueryData(["wakes", "all"], { wakes: [] });
      page.asked.length = 0;
      page.hear(frame);
      await batch();
      expect([page.asked, page.queries.getQueryState(["wakes", "all"])?.isInvalidated]).toEqual([["open task"], true]);
    }
    // Two events of a batch that name too many between them, too.
    page.asked.length = 0;
    page.hear(named(...Array.from({ length: 60 }, (_, index) => `T-${index + 1}`)), named(...Array.from({ length: 60 }, (_, index) => `T-${index + 61}`)));
    await batch();
    expect(page.asked).toEqual(["open task"]);
    page.end();
  });

  it("tell whoever shows several lists that one changed, by the time it was read (T-1525)", async () => {
    const page = world([task(1, { status: "done", origin_message_id: "m-1" })]);
    await page.show(ORIGIN);
    const before = page.queries.getQueryState(ORIGIN)!.dataUpdatedAt;
    vi.setSystemTime(before - LIVE_SYNC_BATCH_MS);
    page.put(task(1, { status: "done", origin_message_id: "m-1", title: "Renamed" }));
    page.hear(named("T-1"));
    await batch();
    expect([page.now(ORIGIN)?.tasks[0]?.title, page.queries.getQueryState(ORIGIN)!.dataUpdatedAt > before]).toEqual(["Renamed", true]);
    page.end();
  });

  it("have a list the page cannot judge read again whole, and only that one", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    await page.show(["tasks", "view", "group=home"]);
    page.asked.length = 0;
    page.hear(named("T-1"));
    await batch();
    expect(page.asked).toEqual(["rows T-1 task", "view/group=home task"]);
    page.end();
  });

  it("do not make a list look right that failed or is known to be stale: it is read again", async () => {
    const page = world([task(1), task(2)]);
    await page.show(OPEN);
    page.trips(() => ({ reads: 0, lands: 0, fails: true }));
    await page.queries.refetchQueries({ queryKey: OPEN });
    await page.show(ORIGIN, false);
    page.trips(atOnce);
    expect(page.queries.getQueryState(OPEN)?.status).toBe("error");
    page.held.delete("T-2");
    page.asked.length = 0;
    page.hear(named("T-1"));
    await batch();
    expect(page.asked).toEqual(["rows T-1 task", "open task"]);
    expect([page.refs(OPEN), page.queries.getQueryState(ORIGIN)?.status]).toEqual([["T-1"], "error"]);
    page.end();
  });

  it("have every list read again, and no rows, when there are more than one request may ask about", async () => {
    const page = world([task(1), task(2)]);
    await page.show(OPEN);
    await page.show(ORIGIN);
    page.asked.length = 0;
    const many = Array.from({ length: 101 }, (_, index) => `T-${index + 1}`);
    page.hear(named(...many.slice(0, 60)), named(...many.slice(60)));
    await batch();
    expect(page.asked).toEqual(["open task", "origin/0/m-1 task"]);
    page.end();
  });

  it("have every list read again when their rows cannot be read", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    page.asked.length = 0;
    const trips: Trip[] = [{ reads: 0, lands: 0, fails: true }];
    page.trips(() => trips.shift() ?? atOnce());
    page.put(task(1, { title: "Renamed" }));
    page.hear(named("T-1"));
    await batch();
    expect([page.asked, page.now(OPEN)?.tasks[0]?.title]).toEqual([["rows T-1 task", "open task"], "Renamed"]);
    page.end();
  });

  it("wait for the request on its way, all of them for one more", async () => {
    const page = world([task(1), task(2), task(3)]);
    await page.show(OPEN);
    page.asked.length = 0;
    page.trips(() => ({ reads: 0, lands: 200 }));
    page.hear(named("T-1"));
    await batch();
    for (const number of [1, 2, 3]) {
      page.put(task(number, { title: "Later" }));
      page.hear(named(`T-${number}`));
      await batch();
    }
    expect(page.asked).toEqual(["rows T-1 task"]);
    await vi.advanceTimersByTimeAsync(400);
    expect(page.asked).toEqual(["rows T-1 task", "rows T-1,T-2,T-3 task"]);
    expect(page.now(OPEN)?.tasks.map(({ title }) => title)).toEqual(["Later", "Later", "Later"]);
    page.end();
  });
});

describe("a row and a whole list on their way together", () => {
  it("reads once more a list whose read set out before the change, and leaves one that set out after", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    page.asked.length = 0;
    page.trips(() => ({ reads: 0, lands: 100 }));
    void page.queries.refetchQueries({ queryKey: OPEN });
    page.put(task(1, { title: "Renamed" }));
    page.hear(named("T-1"));
    await vi.advanceTimersByTimeAsync(300);
    expect(page.asked).toEqual(["open -", "rows T-1 task", "open followup.task"]);
    expect(page.now(OPEN)?.tasks[0]?.title).toBe("Renamed");

    page.asked.length = 0;
    page.put(task(1, { title: "Again" }));
    page.hear(named("T-1"));
    await batch();
    void page.queries.refetchQueries({ queryKey: OPEN });
    await vi.advanceTimersByTimeAsync(300);
    expect(page.asked).toEqual(["rows T-1 task", "open -"]);
    expect(page.now(OPEN)?.tasks[0]?.title).toBe("Again");
    page.end();
  });

  it("does not put an older row over a list read since", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    page.put(task(1, { title: "Second" }));
    const trips: Trip[] = [{ reads: 0, lands: 200 }];
    page.trips(() => trips.shift() ?? atOnce());
    page.hear(named("T-1"));
    await batch();
    page.put(task(1, { title: "Third" }));
    await page.queries.refetchQueries({ queryKey: OPEN });
    await vi.advanceTimersByTimeAsync(300);
    expect(page.now(OPEN)?.tasks[0]?.title).toBe("Third");
    page.end();
  });

  it("does not put an older row over a list read since, though the list was being read when the Task was named", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    page.asked.length = 0;
    const trips: Trip[] = [{ reads: 0, lands: 100 }, { reads: 0, lands: 200 }];
    page.trips(() => trips.shift() ?? atOnce());
    // Hidden, the row is asked for later than the Task is named: by then that read of the list has ended.
    void page.queries.refetchQueries({ queryKey: OPEN });
    page.hide(true);
    page.put(task(1, { title: "Second" }));
    page.hear(named("T-1"));
    await vi.advanceTimersByTimeAsync(100);
    page.hide(false);
    page.put(task(1, { title: "Third" }));
    await page.queries.refetchQueries({ queryKey: OPEN });
    await vi.advanceTimersByTimeAsync(300);
    expect([page.asked, page.now(OPEN)?.tasks[0]?.title]).toEqual([["open -", "rows T-1 resume", "open -"], "Third"]);
    page.end();
  });

  it("does not take another list's word for how a Task was when a list cut short was read", async () => {
    const closed = Array.from({ length: CLOSED_TASKS_FETCHED }, (_, index) => task(index + 2, { status: "done" }));
    const page = world([task(1), ...closed]);
    await page.show(OPEN);
    await page.show(CLOSED);
    // T-1 is closed and opened again before the page hears of it, and the closed ones are read in between.
    page.put(task(1, { status: "done" }));
    await page.queries.refetchQueries({ queryKey: CLOSED });
    expect(page.now(CLOSED)?.truncated).toBe(true);
    page.put(task(1));
    page.hear(named("T-1"));
    await batch();
    expect(page.now(CLOSED)).toEqual(page.whole(CLOSED));
    expect(page.now(CLOSED)?.truncated).toBe(false);
    page.end();
  });

  it("drops the answer from before the reader lost sight of a channel, though it comes last", async () => {
    const hidden = task(5, { title: "Private" });
    const depends = (title: string) => task(6, { blocked_by: [{ ref: "T-5", title }] } as unknown as Partial<TaskDto>);
    const page = world([hidden, depends("Private")]);
    await page.show(OPEN);
    const wakes = vi.fn(async () => ({ wakes: [] }));
    stops.push(new QueryObserver<{ wakes: unknown[] }>(page.queries, { queryKey: ["wakes", "all"], queryFn: wakes, initialData: { wakes: ["private"] } }).subscribe(() => undefined));
    const trips: Trip[] = [{ reads: 0, lands: 500 }];
    page.trips(() => trips.shift() ?? atOnce());
    page.hear(named("T-5", "T-6"));
    await batch();
    // The reader is taken out of the channel: which Tasks they see changed, so none is named.
    page.held.delete("T-5");
    page.put(depends(""));
    page.hear({ type: "task:updated" });
    await batch();
    const seen = page.whole(OPEN);
    expect(page.now(OPEN)).toEqual(seen);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.now(OPEN)).toEqual(seen);
    expect([JSON.stringify(page.queries.getQueryCache().getAll().map(({ state }) => state.data)).includes("rivate"), wakes.mock.calls.length]).toEqual([false, 1]);
    page.end();
  });

  it("drops the answer from before the connection was lost or another person signed in", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    page.trips(() => ({ reads: 0, lands: 200 }));
    page.put(task(1, { title: "Late" }));
    page.hear(named("T-1"));
    await batch();
    page.sync.setLiveness("offline");
    await vi.advanceTimersByTimeAsync(300);
    expect(page.now(OPEN)?.tasks[0]?.title).toBe("Task 1");
    page.end();
  });
});

describe("a hidden tab", () => {
  it("only notes which Tasks were named, and reads them together once on return, a stale list whole and not twice", async () => {
    const page = world([task(1), task(2)]);
    await page.show(OPEN);
    await page.show(CLOSED);
    page.asked.length = 0;
    page.hide(true);
    page.put(task(1, { status: "done" }), task(3));
    page.hear(named("T-1"));
    await batch();
    page.hear(named("T-3"), { type: "run:status" });
    await batch();
    expect(page.asked).toEqual([]);
    page.hide(false);
    await batch();
    // A turn may have ended meanwhile, so the open list is read whole; the closed one takes the rows.
    expect(page.asked).toEqual(["rows T-1,T-3 resume", "open resume"]);
    expect([page.refs(OPEN), page.refs(CLOSED)]).toEqual([["T-3", "T-2"], ["T-1"]]);
    await batch();
    expect(page.asked).toHaveLength(2);
    page.end();
  });

  it("reads all again instead once any Task may have changed", async () => {
    const page = world([task(1)]);
    await page.show(OPEN);
    page.asked.length = 0;
    page.hide(true);
    page.hear(named("T-1"));
    await batch();
    page.hear({ type: "task:updated" });
    await batch();
    page.hide(false);
    await batch();
    expect(page.asked).toEqual(["open resume"]);
    page.end();
  });
});

describe("random changes, with slow and failing requests", () => {
  const KEYS: QueryKey[] = [OPEN, CLOSED, ["tasks", "closed", "completion"], ["tasks", "waiting on me"], ["tasks", "outcome", "D-1"], ["tasks", "undeployed", "abc"], ORIGIN, ["tasks", "refs", "T-3,T-5,T-14"], ["tasks", "view", "group=home"]];

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("never leave a list that is not marked stale different from what the server has (%i)", async (part) => {
    for (let seed = part * 1_000; seed < part * 1_000 + 8; seed++) {
      const random = seeded(seed);
      const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
      const change = (number: number): TaskDto => {
        const status = pick(["todo", "in_progress", "waiting", "done", "done", "canceled"] as const);
        const asks = { waiting_on: "answer", waiting_for: pick(["alice", "bob"]), waiting_for_kind: "human" } as const;
        return task(number, {
          status,
          title: `Task ${number} ${Math.floor(random() * 1_000)}`,
          labels: random() < 0.5 ? { outcome: "D-1" } : {},
          origin_message_id: pick([null, "m-1", "m-3"]),
          merged_prs: [{ repo: "example/pier", number, url: "", merge_commit: "a", deployed: random() < 0.5 }],
          ...(status === "waiting" ? asks : {}),
        });
      };
      // About as many closed ones as that list holds, so that it is now cut and now not.
      let next = 1;
      const page = world(Array.from({ length: CLOSED_TASKS_FETCHED * 2 }, () => change(next++)));
      for (const key of KEYS) await page.show(key, random() < 0.7);
      const say = (frame: object): void => void setTimeout(() => page.hear(frame), Math.floor(random() * 30));
      page.trips(() => ({ reads: Math.floor(random() * 120), lands: Math.floor(random() * 120), fails: random() < 0.1 }));
      const honest = (when: string): void => {
        for (const key of KEYS) {
          const { isInvalidated, status, data } = page.queries.getQueryState<TasksResponse>(key)!;
          if (!isInvalidated && status === "success") same(data, page.whole(key), `seed ${seed}, ${when}, ${key.join("/")}`);
        }
      };
      for (let round = 0; round < 6; round++) {
        for (let step = 0; step < 5; step++) {
          const does = random();
          if (does < 0.7) {
            const refs = Array.from({ length: 1 + Math.floor(random() * 3) }, () => (random() < 0.15 ? next++ : 1 + Math.floor(random() * (next - 1))));
            for (const number of refs) if (random() < 0.08) page.held.delete(`T-${number}`); else page.put(change(number));
            say(named(...new Set(refs.map((number) => `T-${number}`))));
          } else if (does < 0.78) {
            // Someone took the reader out of a channel, or let them in.
            for (let count = 0; count < 3; count++) page.held.delete(`T-${1 + Math.floor(random() * next)}`);
            say({ type: "task:updated" });
          } else if (does < 0.88) {
            void page.queries.refetchQueries({ queryKey: pick(KEYS) });
          } else page.hide(random() < 0.5);
          await vi.advanceTimersByTimeAsync(Math.floor(random() * 90));
        }
        page.hide(false);
        await vi.advanceTimersByTimeAsync(3_000);
        honest(`round ${round}`);
      }
      // What failed is marked, and is right again once the page looks once more.
      page.trips(() => ({ reads: 1, lands: 1 }));
      page.hide(false);
      await vi.advanceTimersByTimeAsync(3_000);
      for (const key of KEYS) if (page.queries.getQueryCache().find({ queryKey: key })?.isActive()) same(page.now(key), page.whole(key), `seed ${seed}, ${key.join("/")}`);
      page.end();
      for (const stop of stops.splice(0)) stop();
      page.queries.clear();
    }
  });
});

/** `toEqual` for thousands of long lists: only one that differs is walked, to say where. */
function same(now: unknown, wanted: unknown, where: string): void {
  if (JSON.stringify(now) !== JSON.stringify(wanted)) expect(now, where).toEqual(wanted);
}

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
