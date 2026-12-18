/** How a process that runs with others starts, on a lease in memory. What several do together: tests/e2e/ha.realPg.test.ts. */

import { createServer, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase } from "../db/testing.ts";
import { startHaServer, type HaServerOptions } from "./haServer.ts";
import type { LeaseStore } from "./lease.ts";

/** A lease that whoever asks first gets, until `over` says that the term has ended. */
function lease(): LeaseStore & { term: number; over: boolean } {
  return {
    term: 0,
    over: false,
    async elect() {
      return this.over || this.term > 0 ? undefined : (this.term += 1);
    },
    async renew() {
      return !this.over;
    },
    async release() {
      this.over = true;
    },
    async read() {
      return { term: this.term, url: "http://127.0.0.1:9", live: this.term > 0 && !this.over };
    },
    async confirm() {
      return !this.over;
    },
    close: async () => {},
  };
}

let database: Database;
beforeEach(async () => {
  database = await createPgliteDatabase();
});
afterEach(() => database.close());

const options = (store: LeaseStore, port: number): HaServerOptions => ({
  db: database.db,
  port,
  hostname: "127.0.0.1",
  internalUrl: "http://127.0.0.1:9",
  lease: store,
  times: { lookEveryMs: 10 },
});

it("never takes the lease when it cannot listen on its port", async () => {
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  try {
    const store = lease();
    const attach = vi.fn<() => void>();
    const starting = startHaServer(options(store, (other.address() as AddressInfo).port), { attach });
    await expect(starting).rejects.toMatchObject({ code: "EADDRINUSE" });
    // Several looks at the lease later, had it been looking.
    await sleep(100);
    expect(store.term).toBe(0);
    expect(attach).not.toHaveBeenCalled();
  } finally {
    other.close();
  }
});

it("winds down and says so when its term ends the moment it is elected", async () => {
  const store = lease();
  const lost: string[] = [];
  const failures: unknown[] = [];
  const server = await startHaServer({ ...options(store, 0), onLost: (reason) => lost.push(reason) }, {
    // Told of the election before anything else happens, it finds the term over at once: as early as a loss can come.
    attach: (leadership) =>
      void leadership.onChange(() => {
        if (leadership.standing !== "primary") return;
        store.over = true;
        leadership.confirm().catch((error: unknown) => failures.push(error));
      }),
  });
  await vi.waitFor(() => expect([...failures, ...lost]).toEqual(["the database says its term is over"]), 4_000);
  expect(server.leadership.standing).toBe("lost");
  // Wound down: it takes no connection any more.
  await expect(fetch(`${server.url}/healthz`)).rejects.toThrow();
});
