import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LeaseHolder, LeaseStore } from "./lease.ts";
import { startLeadership } from "./leadership.ts";

/** A lease in memory, with the database's clock being the test's. */
function memoryStore(clock: () => number, ttlMs: number) {
  const row = { term: 0, url: "", expiresAt: -Infinity };
  let renewals: Array<(ok: boolean) => void> | undefined;
  let readsHang = false;
  const store: LeaseStore & { row: typeof row; holdRenewals(): void; answerRenewals(ok: boolean): void; hangReads(): void } = {
    row,
    holdRenewals: () => (renewals = []),
    hangReads: () => void (readsHang = true),
    answerRenewals(ok) {
      for (const answer of renewals ?? []) answer(ok);
      renewals = undefined;
    },
    async elect(url) {
      if (row.expiresAt >= clock()) return undefined;
      Object.assign(row, { term: row.term + 1, url, expiresAt: clock() + ttlMs });
      return row.term;
    },
    async renew(term, url) {
      // Held: the database takes no write until the test answers, with what it then finds.
      if (renewals !== undefined) return new Promise<boolean>((resolve) => renewals!.push(resolve));
      const valid = row.term === term && row.url === url && row.expiresAt > clock();
      if (valid) row.expiresAt = clock() + ttlMs;
      return valid;
    },
    async release(term) {
      if (row.term === term) row.expiresAt = -Infinity;
    },
    async read(): Promise<LeaseHolder> {
      if (readsHang) return new Promise<LeaseHolder>(() => {});
      return { term: row.term, url: row.url, live: row.expiresAt > clock() };
    },
    async confirm(term) {
      return row.term === term && row.expiresAt > clock();
    },
    close: async () => {},
  };
  return store;
}

const times = { ttlMs: 20_000, renewEveryMs: 5_000, lookEveryMs: 1_000, marginMs: 2_000 };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("leadership", () => {
  it("elects the first, and the second stands by knowing who leads", async () => {
    const store = memoryStore(() => Date.now(), times.ttlMs);
    const elected: number[] = [];
    const a = startLeadership({ store, url: "http://a", times, now: Date.now, onElected: (term) => void elected.push(term), onLost: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    const b = startLeadership({ store, url: "http://b", times, now: Date.now, onElected: () => {}, onLost: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    expect(a.standing).toBe("primary");
    expect(a.term()).toBe(1);
    expect(b.standing).toBe("standby");
    expect(b.leader()).toEqual({ term: 1, url: "http://a" });
    expect(elected).toEqual([1]);
    // Renewed as time goes on, so B never gets in.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.term()).toBe(1);
    expect(b.standing).toBe("standby");
  });

  it("lets go once its deadline passes without a renewal, and drops the late answer (T-849:22)", async () => {
    const store = memoryStore(() => Date.now(), times.ttlMs);
    const lost: string[] = [];
    const a = startLeadership({ store, url: "http://a", times, now: Date.now, onElected: () => {}, onLost: (why) => lost.push(why) });
    await vi.advanceTimersByTimeAsync(10);
    store.holdRenewals();
    store.hangReads();
    // The database answers nothing: 18 s after the last renewal sent, it is no longer the primary by its own clock.
    await vi.advanceTimersByTimeAsync(17_000);
    expect(a.term()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(a.term()).toBeUndefined();
    expect(a.standing).toBe("lost");
    expect(lost).toHaveLength(1);
    // The renewal comes through after all: nothing comes back to life.
    store.answerRenewals(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(a.standing).toBe("lost");
    expect(lost).toHaveLength(1);
  });

  it("is lost when a renewal finds its term gone", async () => {
    const store = memoryStore(() => Date.now(), times.ttlMs);
    const lost: string[] = [];
    const a = startLeadership({ store, url: "http://a", times, now: Date.now, onElected: () => {}, onLost: (why) => lost.push(why) });
    await vi.advanceTimersByTimeAsync(10);
    // A database that lost the renewal in a crash: the lease ran out there, and B was elected.
    store.row.expiresAt = Date.now() - 1;
    await store.elect("http://b");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.standing).toBe("lost");
    expect(lost).toEqual(["the lease was taken over or ran out"]);
    expect(await a.confirm()).toBe(false);
  });

  it("hands over at once on release, and the one released never takes it back", async () => {
    const store = memoryStore(() => Date.now(), times.ttlMs);
    const a = startLeadership({ store, url: "http://a", times, now: Date.now, onElected: () => {}, onLost: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    const b = startLeadership({ store, url: "http://b", times, now: Date.now, onElected: () => {}, onLost: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    await a.release();
    expect(a.standing).toBe("retired");
    expect(a.term()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.standing).toBe("primary");
    expect(b.term()).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.leader()).toEqual({ term: 2, url: "http://b" });
    expect(a.standing).toBe("retired");
  });

  it("confirms with the database before a frame that changes a machine (T-849:26)", async () => {
    const store = memoryStore(() => Date.now(), times.ttlMs);
    const a = startLeadership({ store, url: "http://a", times, now: Date.now, onElected: () => {}, onLost: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    expect(await a.confirm()).toBe(true);
    store.row.term = 7;
    expect(await a.confirm()).toBe(false);
    expect(a.standing).toBe("lost");
  });
});
