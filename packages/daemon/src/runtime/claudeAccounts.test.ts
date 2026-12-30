import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCOUNT_NOT_SAID, CLAUDE_ACCOUNT_CHANGED, type ClaudeAccountRef, type RuntimeCatalogDto, type RuntimeUsageDto } from "@pier/shared/protocol";

import { followClaudeAccounts, onClaudeAccount, type ClaudeAccounts } from "./claudeAccounts.ts";
import type { RuntimeDriver, SignedIn } from "./runtimeSession.ts";

/** The pauses before Claude Code is asked again, none of which is waited for here. */
const paused = vi.hoisted(() => [] as number[]);
vi.mock("node:timers/promises", async (original) => {
  const real = await original<typeof import("node:timers/promises")>();
  return { ...real, setTimeout: (ms: number, ...more: unknown[]) => (ms === 3_000 ? (paused.push(ms), Promise.resolve()) : (real.setTimeout as (...args: unknown[]) => Promise<unknown>)(ms, ...more)) };
});

let home: string;
let accounts: ClaudeAccounts | undefined;
beforeEach(async () => {
  paused.length = 0;
  home = await mkdtemp(join(tmpdir(), "pier-accounts-"));
  await mkdir(join(home, "runtimes", "claude", "team-1"), { recursive: true });
});
afterEach(async () => {
  accounts?.close();
  await rm(home, { recursive: true, force: true });
});

it("keeps an account's last list of models when a listing fails, for the same account only, and never its sign-in (T-2321)", async () => {
  const LIST: RuntimeCatalogDto = { status: "ok", models: [{ id: "sonnet" }] };
  let who: SignedIn = { ok: true, who: "bob" };
  let list: () => Promise<RuntimeCatalogDto> = async () => LIST;
  const driver: RuntimeDriver = { open: () => Promise.reject(new Error("not used")), signedIn: async () => who, listModels: () => list() };
  accounts = followClaudeAccounts({ pierHome: home, loadDriver: async () => driver, changed: () => {}, fitted: (catalog) => catalog, listTimeoutMs: 20 });
  const team = async () => (await accounts?.report())?.accounts[1];

  expect(await team()).toEqual({ name: "team-1", who: "bob", catalog: LIST });
  list = () => Promise.reject(new Error("crashed"));
  expect(await team()).toEqual({ name: "team-1", who: "bob", catalog: LIST });
  list = () => new Promise(() => {});
  expect(await team()).toEqual({ name: "team-1", who: "bob", catalog: LIST });

  who = { ok: false, problem: "unknown", reason: "It did not say." };
  expect(await team()).toEqual({ name: "team-1", problem: "unknown" });
  who = { ok: true, who: "eve" };
  expect(await team()).toEqual({ name: "team-1", who: "eve", catalog: { status: "unavailable", reason: "It took too long to list its models." } });
});

it("opens no review on a sign-in that somebody else made while it was being prepared", async () => {
  let who = "ada";
  const opened: string[] = [];
  const driver: RuntimeDriver = {
    open: () => Promise.reject(new Error("not used")),
    signedIn: async () => ({ ok: true, who }),
    runIsolatedPanel: async ({ openInLogin }) => {
      // Looking for Claude Code and making its sandbox take a while: long enough to sign in to another account there.
      who = "eve";
      await openInLogin?.(async () => opened.push(who)).catch(() => {});
      return { ok: false, outcome: "failed", reason: "It did not open.", usage: null, usageByModel: [] };
    },
  };
  const review = onClaudeAccount(driver, home, { name: "computer", who: "ada" }).runIsolatedPanel?.({
    directory: home,
    env: {},
    systemPrompt: "Review it.",
    prompt: "The change.",
    outputSchema: {},
    timeoutMs: 10_000,
  });

  expect(await review).toMatchObject({ outcome: "failed", failure: CLAUDE_ACCOUNT_CHANGED, reason: "Another account is signed in to the computer's own Claude sign-in now." });
  expect(opened).toEqual([]);
});

describe("Claude Code that does not say who is signed in, as on a busy computer (T-2403)", () => {
  const TEAM: ClaudeAccountRef = { name: "team-1", who: "bob" };
  const BOB: SignedIn = { ok: true, who: "bob" };
  const SILENT: SignedIn = { ok: false, problem: "unknown", reason: ACCOUNT_NOT_SAID };
  const USAGE: RuntimeUsageDto = { status: "available", rate_limited: false, windows: [] };
  const ANSWERS: [string, SignedIn][] = [
    ["somebody else is", { ok: true, who: "eve" }],
    ["nobody is", { ok: false, problem: "signed_out", reason: "Nobody is signed in to it." }],
    ["a key is used instead", { ok: false, problem: "overridden", reason: "Claude Code would use ANTHROPIC_API_KEY instead of the account signed in." }],
  ];

  /** Says `said` in turn, the last of them from then on. */
  function claude(...said: SignedIn[]) {
    const did = { asked: 0, opened: 0, read: 0 };
    const driver: RuntimeDriver = {
      open: () => ((did.opened += 1), Promise.reject(new Error("opened"))),
      signedIn: async () => said[Math.min((did.asked += 1), said.length) - 1]!,
      accountUsage: async () => ((did.read += 1), USAGE),
    };
    const on = onClaudeAccount(driver, home, TEAM);
    return { did, driver, usage: () => on.accountUsage!({ timeoutMs: 10 }), open: () => on.open({ cwd: home, env: {} } as Parameters<RuntimeDriver["open"]>[0], () => {}) };
  }

  it("is asked once more after 3 seconds, before a session and on both sides of a read of the usage", async () => {
    const session = claude(SILENT, BOB);
    await expect(session.open()).rejects.toThrow("opened");
    expect([session.did, paused]).toEqual([{ asked: 2, opened: 1, read: 0 }, [3_000]]);

    const read = claude(SILENT, BOB, SILENT, BOB);
    expect(await read.usage()).toEqual(USAGE);
    expect(read.did).toMatchObject({ asked: 4, read: 1 });
  });

  it("runs nothing on the account when it does not say then either", async () => {
    const { did, open, usage } = claude(SILENT);
    await expect(open()).rejects.toMatchObject({ failure: CLAUDE_ACCOUNT_CHANGED, message: expect.stringContaining(ACCOUNT_NOT_SAID) });
    expect(did).toEqual({ asked: 2, opened: 0, read: 0 });
    expect(await usage()).toEqual({ status: "unavailable", reason: `Pier could not confirm the Claude account team-1: ${ACCOUNT_NOT_SAID}` });
    expect(did).toEqual({ asked: 4, opened: 0, read: 0 });
  });

  it.each(ANSWERS)("is not asked again once it says that %s, which the server is told apart from a read that failed", async (_what, answer) => {
    const { did, open, usage } = claude(answer);
    await expect(open()).rejects.toMatchObject({ failure: CLAUDE_ACCOUNT_CHANGED });
    expect(await usage()).toMatchObject({ status: "reauth_required" });
    expect([did, paused]).toEqual([{ asked: 2, opened: 0, read: 0 }, []]);
  });

  it("does not make an account it named before one that cannot be used, nor has the accounts listed again for it", async () => {
    const { did, driver } = claude(BOB, BOB, SILENT, BOB, BOB, SILENT);
    const changed = vi.fn();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      accounts = followClaudeAccounts({ pierHome: home, loadDriver: async () => driver, changed, fitted: (catalog) => catalog, listTimeoutMs: 1_000, lookMs: 60_000 });
      // The computer's own and team-1.
      expect((await accounts.report()).accounts.map(({ who, problem }) => who ?? problem)).toEqual(["bob", "bob"]);
      vi.advanceTimersByTime(5 * 60_000);
      // Each is asked about once more by now: the first time it did not say, and the second time it did.
      await vi.waitFor(() => expect(did.asked).toBe(5));
      expect(changed).not.toHaveBeenCalled();
      expect(paused).toEqual([3_000]);

      // From here on it says nothing: known for certain only after the second time.
      vi.advanceTimersByTime(5 * 60_000);
      await vi.waitFor(() => expect(changed).toHaveBeenCalled());
      expect(did.asked).toBe(7);
      expect((await accounts.report()).accounts.map(({ who, problem }) => who ?? problem)).toEqual(["unknown", "unknown"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
