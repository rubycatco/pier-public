import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RepoItemDto, RepoItemsFrame, RepoItemsRequestFrame } from "@pier/shared/protocol";

import { daemonItems, requestsFor } from "./daemonItems.ts";
import { BELL_DELAY_MS, BELL_GAP_MS, createBell, createItemReader, ITEM_KEPT_MS, itemKey, type ItemRead } from "./itemReader.ts";

const item = (number: number, extra: Partial<RepoItemDto> = {}): RepoItemDto => ({
  number, kind: "pull", state: "open", title: `Change ${number}`, author: "ada", association: "MEMBER", labels: [],
  created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-31T10:00:00.000Z", ...extra,
});
const read = (number: number, extra: Partial<RepoItemDto> = {}): ItemRead => ({ item: item(number, extra), public: false });

/** A source whose answers come when the test says, each question on its own. */
function heldSource() {
  const asked: { readonly keys: string[]; readonly answer: (found: Record<string, ItemRead>) => void; readonly fail: () => void }[] = [];
  const source = (repos: ReadonlyMap<string, readonly number[]>): Promise<ReadonlyMap<string, ItemRead>> => {
    const held = Promise.withResolvers<ReadonlyMap<string, ItemRead>>();
    asked.push({
      keys: [...repos].flatMap(([repo, numbers]) => numbers.map((number) => itemKey(repo, number))),
      answer: (found) => held.resolve(new Map(Object.entries(found))),
      fail: () => held.reject(new Error("no")),
    });
    return held.promise;
  };
  return { source, asked };
}

const A = "acme/shop#101";
const B = "acme/shop#102";

beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-12-31T12:00:00.000Z") }));
afterEach(() => void vi.useRealTimers());

describe("what is read of GitHub and kept", () => {
  it("asks once for what two want at the same time, and not again while it is kept", async () => {
    const { source, asked } = heldSource();
    const reader = createItemReader({ source });
    const both = Promise.all([reader.read([A]), reader.read([A, B])]);
    expect(asked.map((each) => each.keys)).toEqual([[A], [B]]);
    asked[0]!.answer({ [A]: read(101) });
    asked[1]!.answer({ [B]: "absent" });
    await both;
    expect(reader.known([A, B, "acme/shop#103"])).toEqual(new Map<string, ItemRead>([[A, read(101)], [B, "absent"]]));
    await reader.read([A, B]);
    expect(asked).toHaveLength(2);
    vi.advanceTimersByTime(ITEM_KEPT_MS);
    expect(reader.known([A, B]).size).toBe(0);
    void reader.read([A]);
    expect(asked).toHaveLength(3);
  });

  it("counts how old an answer is from the question", async () => {
    const { source, asked } = heldSource();
    const reader = createItemReader({ source });
    const reading = reader.read([A]);
    vi.advanceTimersByTime(20_000);
    asked[0]!.answer({ [A]: read(101) });
    await reading;
    vi.advanceTimersByTime(ITEM_KEPT_MS - 20_000);
    expect(reader.known([A]).size).toBe(0);
  });

  it("keeps nothing of what could not be read, so the next one to look asks again", async () => {
    const { source, asked } = heldSource();
    const reader = createItemReader({ source });
    const left = reader.read([A, B]);
    asked[0]!.answer({ [A]: read(101) });
    expect(await left).toBe(false);
    expect([...reader.known([A, B]).keys()]).toEqual([A]);
    const failed = reader.read([B]);
    asked[1]!.fail();
    await expect(failed).rejects.toThrow("no");
    void reader.read([B]);
    expect(asked.map((each) => each.keys)).toEqual([[A, B], [B], [B]]);
  });

  it("neither keeps an answer asked for before GitHub rang, nor gives it to who asks after", async () => {
    const { source, asked } = heldSource();
    const reader = createItemReader({ source });
    const before = reader.read([A]);
    expect(reader.outdate()).toBe(true);
    // Asked for once more: the one on its way may say what was so before.
    const after = reader.read([A, B]);
    expect(asked.map((each) => each.keys)).toEqual([[A], [A, B]]);
    asked[0]!.answer({ [A]: read(101) });
    // It was answered all the same: GitHub could be asked.
    expect(await before).toBe(true);
    expect(reader.known([A]).size).toBe(0);
    asked[1]!.answer({ [A]: read(101, { state: "merged" }), [B]: read(102) });
    expect(await after).toBe(true);
    expect(reader.known([A]).get(A)).toEqual(read(101, { state: "merged" }));
    // An old question that ends late takes nothing from the new one either.
    expect(reader.outdate()).toBe(true);
    expect(reader.outdate()).toBe(false);
  });
});

describe("when GitHub rings", () => {
  it("is heard a little after the ring, however often it rings, and once more after the last", () => {
    const heard: number[] = [];
    const start = Date.now();
    const bell = createBell(() => heard.push(Date.now() - start));
    bell.ring();
    vi.advanceTimersByTime(BELL_DELAY_MS - 1);
    expect(heard).toEqual([]);
    // Rung a moment before it is heard: GitHub may not have caught up with that one yet.
    bell.ring();
    vi.advanceTimersByTime(1);
    expect(heard).toEqual([BELL_DELAY_MS]);
    vi.advanceTimersByTime(10 * BELL_GAP_MS);
    expect(heard).toEqual([BELL_DELAY_MS, BELL_DELAY_MS + BELL_GAP_MS]);
  });

  it("is never put off by ringing on, nor heard twice within the gap", () => {
    const heard: number[] = [];
    const start = Date.now();
    const bell = createBell(() => heard.push(Date.now() - start));
    for (let at = 0; at < 120; at += 1) {
      bell.ring();
      vi.advanceTimersByTime(1_000);
    }
    expect(heard).toEqual([10_000, 40_000, 70_000, 100_000]);
    vi.advanceTimersByTime(10 * BELL_GAP_MS);
    expect(heard).toHaveLength(5);
    bell.ring();
    bell.stop();
    vi.advanceTimersByTime(10 * BELL_GAP_MS);
    expect(heard).toHaveLength(5);
  });
});

describe("reading with the daemons", () => {
  type Answer = RepoItemsFrame["repos"][number];
  type Asked = RepoItemsRequestFrame["repos"];
  function daemons(answers: Record<string, (repo: Asked[number]) => Answer | Error>) {
    const asked: [string, Asked][] = [];
    return {
      asked,
      source: daemonItems({
        repoItemsReaders: () => Object.keys(answers).toSorted(),
        readRepoItems: async (runnerId, { repos }) => {
          asked.push([runnerId, repos]);
          const given = repos.map((each) => answers[runnerId]!(each));
          const failed = given.find((each) => each instanceof Error);
          if (failed !== undefined) throw failed;
          return { type: "repo:items", request_id: "r", repos: given as Answer[] };
        },
      }),
    };
  }
  const whole = ({ repo, numbers }: Asked[number]): Answer => ({ repo, public: true, items: numbers.map((number) => item(number)), absent: [] });
  const nothing = ({ repo }: Asked[number]): Answer => ({ repo, items: [], absent: [], error: "not here", missing: true });

  it("asks the next one only for what the first could not read", async () => {
    const { source, asked } = daemons({
      a: (each) => (each.repo === "acme/shop" ? { repo: each.repo, public: false, items: [item(101)], absent: [102], error: "Something went wrong" } : nothing(each)),
      b: whole,
    });
    const found = await source(new Map([["acme/shop", [101, 102, 103]], ["acme/spec", [7]]]));
    expect(asked).toEqual([
      ["a", [{ repo: "acme/shop", numbers: [101, 102, 103] }, { repo: "acme/spec", numbers: [7] }]],
      ["b", [{ repo: "acme/shop", numbers: [103] }, { repo: "acme/spec", numbers: [7] }]],
    ]);
    expect(found.get(A)).toEqual(read(101));
    expect(found.get(B)).toBe("absent");
    expect(found.get("acme/spec#7")).toEqual({ item: item(7), public: true });
  });

  it("asks the one that answered last first, and leaves out what nobody could read", async () => {
    const { source, asked } = daemons({ a: () => new Error("its daemon did not answer in time"), b: (each) => (each.repo === "acme/gone" ? nothing(each) : whole(each)) });
    await source(new Map([["acme/shop", [101]]]));
    expect((await source(new Map([["acme/gone", [1]]]))).size).toBe(0);
    expect(asked.map(([runnerId]) => runnerId)).toEqual(["a", "b", "b", "a"]);
    expect((await daemons({}).source(new Map([["acme/shop", [101]]]))).size).toBe(0);
  });

  it("asks no more in one request than one may hold", () => {
    const numbers = Array.from({ length: 120 }, (_, at) => at + 1);
    expect(requestsFor(new Map([["acme/shop", numbers]])).flat().map((each) => each.numbers.length)).toEqual([50, 50, 20]);
    const many = new Map(Array.from({ length: 23 }, (_, at) => [`acme/r${at}`, [1]] as const));
    expect(requestsFor(many).map((each) => each.length)).toEqual([10, 10, 3]);
  });
});
