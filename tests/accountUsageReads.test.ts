/**
 * The server's reads of a Claude account's usage and the daemon that makes them, both as they are, on a computer that is
 * slow for a moment (T-2403). Both used to give up after 25 seconds. When the daemon had heard of the first read a little
 * late, the server's second request joined that read as it was ending, and failed with it: an account in order was passed
 * over for a quarter of an hour after a single slow read.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { createUsageReads } from "../packages/daemon/src/usageReads.ts";
import type { Database } from "../packages/server/src/db/client.ts";
import { runners } from "../packages/server/src/db/schema.ts";
import { createPgliteDatabase, seedWorkspace } from "../packages/server/src/db/testing.ts";
import { firstOf, standingsOf } from "../packages/server/src/runs/accountOrder.ts";
import { createAccountUsages } from "../packages/server/src/runs/accountUsage.ts";
import type { ClaudeAccountsOfRunner } from "../packages/server/src/runs/claudeAccounts.ts";
import { createRuntimeUsage } from "../packages/server/src/runs/runtimeUsage.ts";
import type { ClaudeAccountRef, RuntimeUsageRequestFrame } from "../packages/shared/src/protocol/index.ts";

/**
 * The work that takes real time: the daemon looks at the accounts' folders, and the server asks the database. The clock
 * stands still meanwhile. It once went on, and on a busy machine a time limit passed before a folder was read (T-2425).
 */
const realWork = vi.hoisted(() => {
  const underWay = new Set<Promise<unknown>>();
  return {
    counted:
      <Args extends unknown[], Result>(work: (...args: Args) => Promise<Result>) =>
      (...args: Args): Promise<Result> => {
        const done = work(...args);
        underWay.add(done);
        return done.finally(() => underWay.delete(done));
      },
    /** Settles when none is under way and whatever waited for it has gone on, to more of it or to a timer. */
    async done(): Promise<void> {
      // oxlint-disable-next-line no-await-in-loop -- What waited goes on before Node's next turn, and may begin more.
      do await new Promise((resolve) => setImmediate(resolve));
      while (underWay.size > 0);
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, readdir: realWork.counted(real.readdir) };
});
// Node's own are out of reach of the clock the test moves.
vi.mock("node:timers/promises", () => ({ setTimeout: (ms: number, value: unknown) => new Promise((resolve) => setTimeout(resolve, ms, value)) }));

const TEAM: ClaudeAccountRef = { name: "team", who: "keel" };
const SPARE: ClaudeAccountRef = { name: "spare", who: "keel-2" };
const ON: ClaudeAccountsOfRunner = { directory: "/accounts", accounts: { team: { who: TEAM.who, since: null }, spare: { who: SPARE.who, since: null } } };
const ONE_WAY_MS = 40;

let database: Database;
let runnerId: string;
let home: string;
let logged: string[];
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(() => database.close());
beforeEach(async () => {
  ({ runnerId } = await database.db.transaction(seedWorkspace));
  await database.db.update(runners).set({ config: { claude_accounts: ON } });
  home = await mkdtemp(join(tmpdir(), "pier-usage-reads-"));
  for (const name of ["team", "spare"]) await mkdir(join(home, "runtimes", "claude", name), { recursive: true });
  logged = [];
  const { $client: client } = database.db as unknown as { readonly $client: { query(...args: unknown[]): Promise<unknown> } };
  const query = client.query.bind(client);
  vi.spyOn(client, "query").mockImplementation(realWork.counted(query));
  vi.spyOn(console, "error").mockImplementation((said: unknown) => void logged.push(String(said)));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

/** Reads the first account of the order on a computer where each read takes as long as `takes` says, in turn. */
async function readWith(takes: readonly number[], { firstHeardLateBy }: { readonly firstHeardLateBy: number }) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const begun: number[] = [];
  const start = Date.now();
  let requests = 0;
  const daemon = createUsageReads({
    pierHome: home,
    send: (frame) => void setTimeout(() => usage.answered(runnerId, frame), ONE_WAY_MS),
    loadDriver: async () => ({
      open: () => Promise.reject(new Error("not used")),
      signedIn: async ({ env }) => ({ ok: true, who: env.CLAUDE_CONFIG_DIR?.endsWith("spare") === true ? SPARE.who : TEAM.who }),
      accountUsage: async () => {
        begun.push(Date.now() - start);
        await new Promise((resolve) => setTimeout(resolve, takes[begun.length - 1]));
        return { status: "available", rate_limited: false, windows: [{ id: "five_hour", label: "5 hours", used_ratio: 0.2 }] };
      },
    }),
  });
  const usage = createRuntimeUsage({
    db: database.db,
    isRunnerOnline: () => true,
    knowsClaudeAccounts: () => true,
    send: (_runnerId, frame) => {
      requests += 1;
      setTimeout(() => void daemon.answer(frame as RuntimeUsageRequestFrame), ONE_WAY_MS + (requests === 1 ? firstHeardLateBy : 0));
      return true;
    },
  });
  const known = createAccountUsages({ usage, isRunnerOnline: () => true, onRead: () => {} });
  const read = { over: false };
  void known.read(runnerId, TEAM).then(() => (read.over = true));
  for (await realWork.done(); !read.over; await realWork.done()) {
    if (vi.getTimerCount() === 0) throw new Error("The read waits for neither the clock nor any work this test knows of.");
    await vi.advanceTimersToNextTimerAsync();
  }
  const standing = () =>
    firstOf(standingsOf([TEAM, SPARE], { runnerId, on: ON, daemonKnows: true, limits: new Map(), usageOf: (account) => known.of(runnerId, account, ON), modelOf: () => null, now: new Date() }));
  return { begun, requests, standing };
}

it.each([0, 150])("reads again after one slow read, and stays on the account: the daemon hears of the first %i ms late", async (firstHeardLateBy) => {
  const { begun, requests, standing } = await readWith([30_000, 1_000], { firstHeardLateBy });
  expect([begun.length, requests]).toEqual([2, 2]);
  // The daemon's own word of it came before the server stopped waiting.
  expect(logged).toEqual([expect.stringContaining("Claude Code did not answer in time. It is read again")]);
  expect(standing()).toMatchObject({ ref: TEAM, standing: { kind: "usable" } });
});

it("goes on to the next account when the second read is too slow as well", async () => {
  const { begun, standing } = await readWith([30_000, 30_000], { firstHeardLateBy: 150 });
  expect(begun).toHaveLength(2);
  expect(standing()).toMatchObject({ ref: SPARE, standing: { kind: "to_read" } });
});
