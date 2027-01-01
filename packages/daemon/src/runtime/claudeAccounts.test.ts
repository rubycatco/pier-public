import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCOUNT_NOT_SAID, CLAUDE_ACCOUNT_CHANGED, CLAUDE_ACCOUNT_UNCONFIRMED, type ClaudeAccountRef, type RunnerModelsFrame, type RuntimeCatalogDto, type RuntimeUsageDto } from "@pier/shared/protocol";

import { fitted, reportRuntimeModels, runtimeModelsLister } from "../runtimeModels.ts";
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

it("keeps an account's last list of models when a listing fails, for the same account only (T-2321)", async () => {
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

  who = { ok: false, problem: "signed_out", reason: "Nobody is signed in to it." };
  expect(await team()).toEqual({ name: "team-1", problem: "signed_out" });
  who = { ok: true, who: "eve" };
  expect(await team()).toEqual({ name: "team-1", who: "eve", catalog: { status: "unavailable", reason: "It took too long to list its models." } });
});

it.each<[string, SignedIn, string, string]>([
  ["on a sign-in that somebody else made", { ok: true, who: "eve" }, CLAUDE_ACCOUNT_CHANGED, "Another account is signed in to the computer's own Claude sign-in now."],
  ["once Claude Code does not say whose it is", { ok: false, problem: "unknown", reason: ACCOUNT_NOT_SAID }, CLAUDE_ACCOUNT_UNCONFIRMED, `Pier could not confirm the computer's own Claude sign-in: ${ACCOUNT_NOT_SAID}`],
])("opens no review %s while it was being prepared", async (_when, found, failure, reason) => {
  let who: SignedIn = { ok: true, who: "ada" };
  const opened: SignedIn[] = [];
  const driver: RuntimeDriver = {
    open: () => Promise.reject(new Error("not used")),
    signedIn: async () => who,
    runIsolatedPanel: async ({ openInLogin }) => {
      // Looking for Claude Code and making its sandbox take a while: long enough to sign in to another account there.
      who = found;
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

  expect(await review).toMatchObject({ outcome: "failed", failure, reason });
  expect(opened).toEqual([]);
});

const BOB: SignedIn = { ok: true, who: "bob" };

/** The computer's own and `team-1`, both bob's at first; `now` is what Claude Code says from when it is set, and `lists` of models. */
async function followed() {
  const code = { now: BOB as SignedIn | Promise<SignedIn>, asked: 0, lists: { status: "ok", models: [{ id: "bobs" }] } as RuntimeCatalogDto, listed: 0 };
  const driver: RuntimeDriver = {
    open: () => Promise.reject(new Error("not used")),
    signedIn: async () => ((code.asked += 1), code.now),
    listModels: async () => ((code.listed += 1), code.lists),
  };
  const changed = vi.fn();
  accounts = followClaudeAccounts({ pierHome: home, loadDriver: async () => driver, changed, fitted: (catalog) => catalog, listTimeoutMs: 1_000, lookMs: 60_000 });
  const report = async () => (await accounts!.report()).accounts.map(({ who, problem }) => who ?? problem);
  const team = async () => (await accounts!.report()).accounts[1];
  /** That many minutes later, one look after another, each of which asks `asks` times. */
  const later = async (minutes: number, asks: number): Promise<void> => {
    for (let minute = 1; minute <= minutes; minute += 1) {
      const before = code.asked;
      vi.advanceTimersByTime(60_000);
      // oxlint-disable-next-line no-await-in-loop -- each look has to be over before the next.
      await (asks === 0 ? new Promise((resolve) => setTimeout(resolve, 5)) : vi.waitFor(() => expect(code.asked).toBe(before + asks), { interval: 2 }));
    }
  };
  expect(await report()).toEqual(["bob", "bob"]);
  return { code, changed, report, team, later };
}

/** A look asks about the computer's own, and is not answered before `answer` is called. */
async function lookThatWaits({ code, later }: Awaited<ReturnType<typeof followed>>) {
  let answer!: (found: SignedIn) => void;
  code.now = new Promise((resolve) => (answer = resolve));
  await later(4, 0);
  await later(1, 1);
  return async (found: SignedIn) => {
    answer(found);
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
}

const SONNET: RuntimeCatalogDto = { status: "ok", models: [{ id: "sonnet" }] };
/** Of one account: what Claude Code says in turn, the last of it from then on, and its models. */
const signedInTo = (): { says: SignedIn[]; asked: number; list: RuntimeCatalogDto; listed: number } => ({ says: [BOB], asked: 0, list: SONNET, listed: 0 });

/** The accounts as the daemon has them, connected, in what it sends of all runtimes. */
function daemon() {
  const at = { computer: signedInTo(), team: signedInTo() };
  const there = (env?: Readonly<Record<string, string | null>>) => (env?.CLAUDE_CONFIG_DIR === undefined ? at.computer : at.team);
  const driver: RuntimeDriver = {
    open: () => Promise.reject(new Error("not used")),
    signedIn: async ({ env }) => {
      const { says } = there(env);
      there(env).asked += 1;
      return says.length > 1 ? says.shift()! : says[0]!;
    },
    listModels: async (_cwd, env) => ((there(env).listed += 1), there(env).list),
  };
  const loadDriver = (kind: string) => (kind === "claude" ? Promise.resolve(driver) : Promise.reject(new Error("not installed")));
  const sent: RunnerModelsFrame[] = [];
  accounts = followClaudeAccounts({ pierHome: home, loadDriver, changed: () => models.again(), fitted, listTimeoutMs: 1_000, lookMs: 60_000 });
  const models = reportRuntimeModels({ list: runtimeModelsLister(loadDriver, home, 1_000, accounts.report), connected: () => true, send: (frame) => sent.push(frame), everyMs: 30 * 60_000 });
  return {
    at,
    /** What was sent last, and how much was sent. */
    last: () => ({ frames: sent.length, own: sent.at(-1)?.runtimes.claude, accounts: sent.at(-1)?.claude_accounts?.accounts }),
    async connects() {
      const before = sent.length;
      models.welcomed();
      await vi.waitFor(() => expect(sent).toHaveLength(before + 1), { interval: 2 });
    },
    /** That many minutes later, in each of which Claude Code is asked `asks` times, by the look and by a list that follows. */
    async minutes(count: number, asks: number) {
      for (let minute = 1; minute <= count; minute += 1) {
        const before = at.computer.asked + at.team.asked;
        vi.advanceTimersByTime(60_000);
        // oxlint-disable-next-line no-await-in-loop -- one look after another.
        await vi.waitFor(() => expect(at.computer.asked + at.team.asked).toBe(before + asks), { interval: 2 });
        // oxlint-disable-next-line no-await-in-loop -- what is not to follow would have by then.
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

describe("Claude Code that does not say who is signed in, as on a busy computer (T-2403)", () => {
  const TEAM: ClaudeAccountRef = { name: "team-1", who: "bob" };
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
    // Told apart from an account that is known to be another's: the turn is only put off (T-2713).
    await expect(open()).rejects.toMatchObject({ failure: CLAUDE_ACCOUNT_UNCONFIRMED, message: expect.stringContaining(ACCOUNT_NOT_SAID) });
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

  describe("of the accounts that are followed", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }));
    afterEach(() => void vi.useRealTimers());

    it("goes by its last answer for 15 minutes, asking each minute, and is not made any newer by being gone by", async () => {
      const { code, changed, report, later } = await followed();
      code.now = SILENT;
      await later(4, 0);
      // From the fifth minute on, each of the two is asked about twice a minute.
      await later(6, 4);
      expect(await report()).toEqual(["bob", "bob"]);
      await later(4, 4);
      expect(changed).not.toHaveBeenCalled();
      await later(1, 2);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect(await report()).toEqual(["unknown", "unknown"]);
      // One that is given up is taken back as soon as it is named again.
      code.now = BOB;
      await later(1, 1);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
      expect(await report()).toEqual(["bob", "bob"]);
    });

    it("counts the 15 minutes from its last answer, not from the first time it gave none", async () => {
      const { code, changed, report, later } = await followed();
      await later(4, 0);
      await later(1, 2);
      code.now = SILENT;
      vi.setSystemTime(Date.now() + 14 * 60_000);
      expect(await report()).toEqual(["bob", "bob"]);
      vi.setSystemTime(Date.now() + 60_000);
      expect(await report()).toEqual(["unknown", "unknown"]);
      expect(changed).not.toHaveBeenCalled();
    });

    it.each(ANSWERS)("never goes back to who it was before once it said that %s", async (_what, answer) => {
      const { code, changed, report, later } = await followed();
      code.now = answer;
      await later(4, 0);
      await later(1, 1);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      // The list that follows is made while it says nothing: what the look found counts, for the account it was found of.
      code.now = SILENT;
      expect(await report()).toEqual([answer.ok ? answer.who : "unknown", "bob"]);
      code.now = answer;
      expect(await report()).toEqual(Array.from({ length: 2 }, () => (answer.ok ? answer.who : answer.problem)));
    });

    it.each(ANSWERS)("does not go back to who it was before by an answer to an earlier question, once it said that %s", async (_what, answer) => {
      const all = await followed();
      const { code, changed, report } = all;
      const answerTheLook = await lookThatWaits(all);
      code.now = answer;
      const now = answer.ok ? answer.who : answer.problem;
      expect(await report()).toEqual([now, now]);
      await answerTheLook(BOB);
      code.now = SILENT;
      const after = answer.ok ? answer.who : "unknown";
      expect(await report()).toEqual([after, after]);
      // The list has said it already.
      expect(changed).not.toHaveBeenCalled();
    });

    it("keeps nothing of a folder that went while a look asked about it", async () => {
      const all = await followed();
      const { code, report } = all;
      const answerTheLook = await lookThatWaits(all);
      const folder = join(home, "runtimes", "claude", "team-1");
      await rm(folder, { recursive: true });
      expect(await report()).toEqual([]);
      await answerTheLook(BOB);
      await mkdir(folder);
      code.now = SILENT;
      expect(await report()).toEqual(["unknown", "unknown"]);
    });

    it("takes it for an answer when it says only as it lists its models that nobody is signed in", async () => {
      const { code, team } = await followed();
      code.lists = { status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true };
      expect(await team()).toEqual({ name: "team-1", problem: "signed_out" });
      code.now = SILENT;
      expect(await team()).toEqual({ name: "team-1", problem: "unknown" });
      expect(code.listed).toBe(2);
    });

    it("has only a list of models made while it said whose the account is", async () => {
      const { code, team } = await followed();
      const bobs = code.lists;
      code.now = SILENT;
      code.lists = { status: "ok", models: [{ id: "perhaps-eves" }] };
      expect(await team()).toEqual({ name: "team-1", who: "bob", catalog: bobs });
      expect(code.listed).toBe(1);
      code.now = BOB;
      expect(await team()).toEqual({ name: "team-1", who: "bob", catalog: code.lists });
    });
  });

  describe("in what the daemon sends of all runtimes", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }));
    afterEach(() => void vi.useRealTimers());

    it("does not take the computer's own for signed in when its list of models says that nobody is", async () => {
      const { at, last, connects } = daemon();
      await connects();
      expect(last().accounts).toEqual([{ name: "computer", who: "bob" }, { name: "team-1", who: "bob", catalog: SONNET }]);
      // The list was begun first, so that it is bob's is the later answer of the two.
      at.computer.list = { status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true };
      await connects();
      expect(last().accounts?.[0]).toEqual({ name: "computer", who: "bob" });
      at.computer.says = [SILENT];
      await connects();
      expect(last()).toMatchObject({ own: at.computer.list, accounts: [{ name: "computer", problem: "signed_out" }, { name: "team-1", who: "bob" }] });
      expect(last().accounts?.[0]).not.toHaveProperty("who");
      // Nor again, once it says nothing at all.
      at.computer.list = SONNET;
      await connects();
      expect(last().accounts?.[0]).toEqual({ name: "computer", problem: "unknown" });
    });

    it("has the models of an account that was not listed as soon as it is said whose it is, and lists none until then", async () => {
      const { at, last, connects, minutes } = daemon();
      // As it starts, nobody can say; a minute later the look hears that it is bob's, and the list that follows hears nothing.
      at.team.says = [SILENT, SILENT, BOB, SILENT];
      await connects();
      expect(last().accounts?.[1]).toEqual({ name: "team-1", problem: "unknown" });
      await minutes(1, 4);
      await vi.waitFor(() => expect(last().frames).toBe(2));
      expect(last().accounts?.[1]).toEqual({ name: "team-1", who: "bob", catalog: { status: "unavailable", reason: ACCOUNT_NOT_SAID } });
      await minutes(3, 2);
      expect([at.computer.listed, at.team.listed, last().frames]).toEqual([2, 0, 2]);
      at.team.says = [BOB];
      await minutes(1, 3);
      await vi.waitFor(() => expect(last().frames).toBe(3));
      expect(last().accounts?.[1]).toEqual({ name: "team-1", who: "bob", catalog: SONNET });
      // Listed once, and from then on asked about every 5 minutes as before.
      await minutes(4, 0);
      await minutes(1, 2);
      expect([at.computer.listed, at.team.listed, last().frames]).toEqual([3, 1, 3]);
    });
  });
});
