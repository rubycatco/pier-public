import { randomUUID } from "node:crypto";

import { eq, sql, type SQL } from "drizzle-orm";

import { LIMIT_RESET_FEATURE, OWN_CLAUDE_ACCOUNT, type ClaudeAccountReport, type RunnersResponse, type LimitResetBody, type LimitResetOutcome, type LimitResetResponse, type RuntimeUsageDto, type RuntimeUsageResponse, type ServerFrame } from "@pier/shared/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { credentialLimits, runners, runtimeUsageSnapshots } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { ForbiddenError, LimitResetRefusedError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { createClaudeAccounts } from "./claudeAccounts.ts";
import { credentialKeyOf } from "./credentialLimits.ts";
import { createRuntimeUsage, RESET_ATTEMPTS_PER_WINDOW, type RuntimeUsage } from "./runtimeUsage.ts";

const CODEX: RuntimeUsageDto = {
  status: "available",
  plan: "pro",
  account: "owner@example.com",
  rate_limited: false,
  windows: [{ id: "codex:primary", label: "Codex · 1 week", used_ratio: 1, resets_at: "2026-12-14T08:00:00.000Z" }],
  credits: { available: true, unlimited: false, balance: "1234.57" },
  limit_resets: { available: 1, resets: [{ id: "credit-1", status: "available", title: "Full reset" }] },
};
const CLAUDE: RuntimeUsageDto = { status: "available", rate_limited: false, windows: [{ label: "Current session", used_ratio: 0.2 }] };

let database: Database;
let workspace: Workspace;
let owner: Actor;
const person = (id: string, role: Actor["role"]): Actor => ({ id, kind: "human", handle: "someone", role });

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  owner = person(workspace.ownerId, "owner");
});

/**
 * Runtime usage whose daemons are `connected`, on a clock the test moves. Requests sent to daemons are kept; with
 * `answer` set, a daemon answers each one at once, as a later turn of the event loop.
 */
function usageWith({ db = database.db, enabled = true, connected = [workspace.runnerId], readWaitMs = 1_000, resetWaitMs = 1_000, held = (_runnerId: string): boolean => false, knowsAccounts = true } = {}) {
  const sent: { runnerId: string; frame: ServerFrame }[] = [];
  const clock = { now: Date.parse("2026-12-07T10:00:00.000Z") };
  const freed: number[] = [];
  const answer: { usage?: (runtime: string, account?: string) => RuntimeUsageDto; reset?: (key: string) => LimitResetOutcome | undefined } = {
    usage: (runtime) => (runtime === "claude" ? CLAUDE : CODEX),
    reset: () => "reset",
  };
  /** Set by a test while the computer's runtime is being signed in to another account. `asked`: each time that is looked at. */
  const signIn: { underWay: boolean; asked?: () => void } = { underWay: false };
  const usage = createRuntimeUsage({
    runtimeEnabled: () => enabled,
    db,
    send: (runnerId, frame) => {
      if (!connected.includes(runnerId)) return false;
      sent.push({ runnerId, frame });
      setImmediate(() => {
        if (frame.type === "runtime:usage_request" && answer.usage !== undefined) {
          usage.answered(runnerId, { type: "runtime:usage", request_id: frame.request_id, runtime: frame.runtime, usage: answer.usage(frame.runtime, frame.claude_account?.name) });
        }
        const outcome = frame.type === "runtime:limit_reset" ? answer.reset?.(frame.idempotency_key) : undefined;
        if (frame.type === "runtime:limit_reset" && outcome !== undefined) {
          usage.resetAnswered(runnerId, { type: "runtime:limit_reset_result", request_id: frame.request_id, runtime: frame.runtime, outcome });
        }
      });
      return true;
    },
    isRunnerOnline: (runnerId) => connected.includes(runnerId),
    isRunnerHeld: held,
    knowsClaudeAccounts: () => knowsAccounts,
    onAccountFreed: () => freed.push(clock.now),
    isSigningIn: () => {
      signIn.asked?.();
      return signIn.underWay;
    },
    now: () => clock.now,
    readWaitMs,
    resetWaitMs,
  });
  const requests = (type: ServerFrame["type"]) => sent.filter(({ frame }) => frame.type === type).map(({ frame }) => frame);
  let seen: string | undefined;
  /** Spends one as the page does, on the account whose usage it shows, or showed before a reset was spent. */
  const spend = async (idempotency_key: string = randomUUID(), more: Partial<LimitResetBody> = {}): Promise<LimitResetResponse> => {
    seen = (await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).account_ref ?? seen;
    return usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key, account_ref: seen, ...more });
  };
  /** Settles once that many requests to spend one have reached the daemon. */
  const asked = (count: number) => expect.poll(() => requests("runtime:limit_reset").length).toBe(count);
  return { usage, sent, requests, clock, answer, freed, signIn, spend, asked };
}

describe("reading a runtime's usage on a computer", () => {
  it("starts no read or reset on a disabled runtime", async () => {
    await usageWith().usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    const { usage, sent, spend, clock } = usageWith({ enabled: false });
    clock.now += 60_000;
    await expect(usage.read(owner, workspace.runnerId, "codex", { refresh: true })).rejects.toThrow(/not taking work/);
    expect((await spend()).outcome).toBe("not_attempted");
    expect(sent).toEqual([]);
  });

  it("asks the computer's daemon the first time, and then shows that read, however old, until someone asks for another", async () => {
    const { usage, requests, clock } = usageWith();

    const read = await usage.read(owner, workspace.runnerId.toUpperCase(), "codex", { refresh: false });

    expect(read).toEqual({ runner_id: workspace.runnerId, runtime: "codex", usage: CODEX, read_at: "2026-12-07T10:00:00.000Z", can_redeem: true, account_ref: expect.any(String) });
    expect(requests("runtime:usage_request")).toEqual([{ type: "runtime:usage_request", request_id: expect.any(String), runtime: "codex" }]);

    for (const later of [59_000, 15 * 60_000, 3 * 86_400_000]) {
      clock.now += later;
      expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(read);
    }
    expect(requests("runtime:usage_request")).toHaveLength(1);

    expect((await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).read_at).not.toBe(read.read_at);
    expect(requests("runtime:usage_request")).toHaveLength(2);
  });

  it("keeps the last read in the database: a server started again shows it, with when it was read, and reads nothing", async () => {
    const before = usageWith();
    const read = await before.usage.read(owner, workspace.runnerId, "codex", { refresh: false });

    const after = usageWith();
    after.clock.now += 5 * 86_400_000;
    expect(await after.usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(read);
    expect(after.requests("runtime:usage_request")).toHaveLength(0);

    // A refresh reads, and that read is kept in turn.
    after.answer.usage = () => ({ ...CODEX, credits: { available: true, balance: "10" } });
    const fresh = await after.usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(fresh).toMatchObject({ usage: { credits: { balance: "10" } }, read_at: "2026-12-12T10:00:00.000Z" });
    const again = usageWith();
    expect(await again.usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(fresh);
    expect(again.requests("runtime:usage_request")).toHaveLength(0);
  });

  it("keeps the last read that got usage when a refresh gets none, and says why", async () => {
    const { usage, requests, clock, answer } = usageWith();
    const read = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });

    clock.now += 60_000;
    answer.usage = () => ({ status: "unavailable", reason: "Codex did not answer in time." });
    const failed = { status: "unavailable", reason: "Codex did not answer in time.", at: "2026-12-07T10:01:00.000Z" };
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).toEqual({ ...read, refresh_failed: failed });
    // Not tried again within half a minute of that refresh, and still shown so after a restart, without the reason.
    clock.now += 10_000;
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).toEqual({ ...read, refresh_failed: failed });
    expect(requests("runtime:usage_request")).toHaveLength(2);
    expect(await usageWith().usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(read);

    clock.now += 30_000;
    answer.usage = () => CODEX;
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).toEqual({ ...read, read_at: "2026-12-07T10:01:40.000Z" });
  });

  it("forgets the old account's read after a switch (T-649): here, in the database, and a read under way", async () => {
    const { usage, requests, answer, clock } = usageWith();
    await usage.read(owner, workspace.runnerId, "claude", { refresh: false });
    await usage.forget(workspace.runnerId, "claude");
    expect((await usageWith().usage.cached(owner)).filter((each) => each.runner_id === workspace.runnerId)).toEqual([]);

    answer.usage = () => ({ ...CLAUDE, account: "bob@example.com" });
    expect(await usage.read(owner, workspace.runnerId, "claude", { refresh: false })).toMatchObject({ usage: { account: "bob@example.com" } });
    expect(requests("runtime:usage_request")).toHaveLength(2);

    // A read asked for before the switch answers with the old account: whoever waited for it is not shown that.
    answer.usage = () => ({ ...CLAUDE, account: "ada@example.com" });
    clock.now += 60_000;
    const before = usage.read(owner, workspace.runnerId, "claude", { refresh: true });
    while (requests("runtime:usage_request").length < 3) await new Promise((resolve) => setImmediate(resolve));
    await usage.forget(workspace.runnerId, "claude");
    expect((await before).usage).toEqual({ status: "unavailable", reason: "The account was switched while this was read. Refresh to read the new one." });

    // Even when a read of the new account was asked for meanwhile, and waits behind the old one on the machine.
    delete answer.usage;
    clock.now += 60_000;
    const old = usage.read(owner, workspace.runnerId, "claude", { refresh: true });
    while (requests("runtime:usage_request").length < 4) await new Promise((resolve) => setImmediate(resolve));
    await usage.forget(workspace.runnerId, "claude");
    const fresh = usage.read(owner, workspace.runnerId, "claude", { refresh: false });
    // The database answers one query at a time, in turn: past these, that read has looked it up and is asked for.
    for (let turn = 0; turn < 5; turn += 1) await database.db.select().from(runners).limit(1);
    const reply = (account: string) => {
      const frame = requests("runtime:usage_request").at(-1) as Extract<ServerFrame, { type: "runtime:usage_request" }>;
      usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: frame.request_id, runtime: "claude", usage: { ...CLAUDE, account } });
    };
    reply("ada@example.com");
    expect((await old).usage.status).toBe("unavailable");
    while (requests("runtime:usage_request").length < 5) await new Promise((resolve) => setImmediate(resolve));
    reply("bob@example.com");
    expect((await fresh).usage).toMatchObject({ account: "bob@example.com" });
  });

  it("keeps a first read that got no usage, until a refresh gets some", async () => {
    const { usage, requests, clock, answer } = usageWith();
    answer.usage = () => ({ status: "reauth_required", reason: "Log in to Codex again." });
    expect((await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).usage).toEqual({ status: "reauth_required", reason: "Log in to Codex again." });
    clock.now += 86_400_000;
    expect((await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).usage.status).toBe("reauth_required");
    expect(requests("runtime:usage_request")).toHaveLength(1);

    answer.usage = () => CODEX;
    expect((await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).usage).toEqual(CODEX);
  });

  it("adds that the account waits for a limit, from Pier's own record, without reading the runtime", async () => {
    const { usage, requests, clock } = usageWith();
    clock.now = Date.now();
    const read = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    await limitWait();

    const shown = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    expect(shown).toEqual({
      ...read,
      limit: expect.objectContaining({ runner_id: workspace.runnerId, runtime: "codex", failure: "quota", reset_reported: true }),
    });
    expect(requests("runtime:usage_request")).toHaveLength(1);
    expect(await usage.read(owner, workspace.runnerId, "claude", { refresh: false })).not.toHaveProperty("limit");

    // Gone with the wait: a turn on the account ended well.
    await database.db.delete(credentialLimits).where(eq(credentialLimits.runnerId, workspace.runnerId));
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(read);
  });

  it("reads again when asked to refresh, but not within half a minute of the last read", async () => {
    const { usage, requests, clock } = usageWith();
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });

    clock.now += 29_000;
    await usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(requests("runtime:usage_request")).toHaveLength(1);

    clock.now += 2_000;
    await usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(requests("runtime:usage_request")).toHaveLength(2);
  });

  it("joins a read already under way, since each one starts the runtime on the computer", async () => {
    const { usage, requests } = usageWith();

    const reads = await Promise.all([
      usage.read(owner, workspace.runnerId, "codex", { refresh: true }),
      usage.read(owner, workspace.runnerId, "codex", { refresh: true }),
      usage.read(owner, workspace.runnerId, "claude", { refresh: false }),
    ]);

    expect(reads.map((read) => read.usage)).toEqual([CODEX, CODEX, CLAUDE]);
    expect(requests("runtime:usage_request").map((frame) => frame.type === "runtime:usage_request" && frame.runtime)).toEqual(["codex", "claude"]);
  });

  it("reads one runtime at a time on a computer, since each read starts one there", async () => {
    const { usage, answer, sent } = usageWith();
    delete answer.usage;
    const asked = () => sent.flatMap(({ frame }) => (frame.type === "runtime:usage_request" ? [frame] : []));
    const reads = [usage.read(owner, workspace.runnerId, "codex", { refresh: false }), usage.read(owner, workspace.runnerId, "claude", { refresh: false })];

    await expect.poll(() => asked().length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked()).toHaveLength(1);
    const [first] = asked();
    usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: first!.request_id, runtime: first!.runtime, usage: CODEX });

    await expect.poll(() => asked().length).toBe(2);
    const second = asked()[1]!;
    expect([first!.runtime, second.runtime]).toEqual(["codex", "claude"]);
    usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: second.request_id, runtime: second.runtime, usage: CLAUDE });
    expect((await Promise.all(reads)).map((read) => read.usage)).toEqual([CODEX, CLAUDE]);
  });

  it("is for the owner, whoever the computer's row names, who may spend its resets; never for an agent", async () => {
    const { usage, requests, spend } = usageWith();
    const agent: Actor = { id: workspace.agentId, kind: "agent", handle: "scout", role: "member" };

    await expect(usage.read(agent, workspace.runnerId, "codex", { refresh: true })).rejects.toThrow(
      "Only an owner, or an agent an owner made an admin, can read a computer's runtime usage.",
    );
    expect(requests("runtime:usage_request")).toEqual([]);

    // runners.owner_actor_id is still written, but no check reads it.
    await database.db.update(runners).set({ ownerActorId: workspace.agentId }).where(eq(runners.id, workspace.runnerId));
    const read = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    expect(read).toMatchObject({ can_redeem: true });
    expect(read).not.toHaveProperty("redeem_note");
    expect((await spend()).outcome).toBe("reset");
    await expect(usage.read(owner, randomUUID(), "codex", { refresh: false })).rejects.toThrow(RunnerNotFoundError);
    await expect(usage.read(owner, workspace.runnerId, "opencode", { refresh: false })).rejects.toThrow(/not "opencode"/);
  });

  it("says that Claude's resets are spent in Claude Code itself", async () => {
    const { usage } = usageWith();

    expect(await usage.read(owner, workspace.runnerId, "claude", { refresh: false })).toMatchObject({
      can_redeem: false,
      redeem_note: expect.stringMatching(/\/limit-reset/),
    });
  });

  it("shows the last read while the computer is away, and says so when there is none", async () => {
    const connected = [workspace.runnerId];
    const { usage, clock } = usageWith({ connected });
    const read = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });

    connected.length = 0;
    clock.now += 10 * 60_000;
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).toEqual(read);
    await expect(usage.read(owner, workspace.runnerId, "claude", { refresh: false })).rejects.toThrow(/is not connected/);
  });

  it("gives up on a daemon that does not answer, which an older daemon does not", async () => {
    const { usage, answer } = usageWith({ readWaitMs: 20 });
    delete answer.usage;

    await expect(usage.read(owner, workspace.runnerId, "codex", { refresh: false })).rejects.toThrow(RunnerUnavailableError);
    await expect(usage.read(owner, workspace.runnerId, "codex", { refresh: false })).rejects.toThrow(/older than this server/);
  });

  it("takes an answer only from the computer that was asked", async () => {
    const { usage, sent, answer } = usageWith({ readWaitMs: 50 });
    delete answer.usage;
    const reading = usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    await new Promise((resolve) => setImmediate(resolve));
    const [request] = sent;
    if (request?.frame.type !== "runtime:usage_request") throw new Error("no request");

    usage.answered(randomUUID(), { type: "runtime:usage", request_id: request.frame.request_id, runtime: "codex", usage: CLAUDE });
    await expect(reading).rejects.toThrow(RunnerUnavailableError);
  });

  it("is read by an admin agent too, to plan work by, from the same read as the owner's; only the owner is told whose account it is and offered a reset", async () => {
    const { usage, requests, clock } = usageWith();
    const admin: Actor = { id: workspace.agentId, kind: "agent", handle: "scout", role: "admin" };

    const byAdmin = await usage.read(admin, workspace.runnerId, "codex", { refresh: false });
    const byOwner = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    const { account_ref: _, usage: ofOwner, ...unnamed } = byOwner;
    const { account, ...anyones } = ofOwner as Extract<RuntimeUsageDto, { status: "available" }>;
    expect(account).toBeDefined();
    expect(byAdmin).toEqual({ ...unnamed, usage: anyones, can_redeem: false });
    expect(byOwner.can_redeem).toBe(true);
    expect(requests("runtime:usage_request")).toHaveLength(1);

    // Its refresh is held to the owner's limits: within 30 s it is given the last read, and later it reads anew.
    expect(await usage.read(admin, workspace.runnerId, "codex", { refresh: true })).toEqual(byAdmin);
    expect(requests("runtime:usage_request")).toHaveLength(1);
    clock.now += 31_000;
    expect((await usage.read(admin, workspace.runnerId, "codex", { refresh: true })).read_at).not.toBe(byAdmin.read_at);
    expect(requests("runtime:usage_request")).toHaveLength(2);

    // And it cannot spend the reset it is shown.
    await expect(usage.redeem(admin, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).rejects.toThrow(ForbiddenError);
  });
});

const signedIn = (name: string, who: string): ClaudeAccountReport => ({ name, who, email: `${who}@example.com` });
const cachedHere = async (usage: RuntimeUsage) => (await usage.cached(owner)).filter((each) => each.runner_id === workspace.runnerId);
const readClaude = (usage: RuntimeUsage, account?: string, refresh = false, by = owner) => usage.read(by, workspace.runnerId, "claude", { refresh, account });

describe("the usage of a computer's other Claude accounts (T-2321)", () => {
  const DIRECTORY = "/Users/ada/.pier/runtimes/claude";
  const ofTeam: RuntimeUsageDto = { ...CLAUDE, account: "keel@example.com", windows: [{ label: "Current session", used_ratio: 0.7 }] };
  const report = (...accounts: ClaudeAccountReport[]) => createClaudeAccounts(database.db).reported(workspace.runnerId, { directory: DIRECTORY, accounts }, new Date());

  beforeEach(async () => {
    await report(signedIn(OWN_CLAUDE_ACCOUNT, "ada"), signedIn("team", "keel"));
  });

  it("is read, kept and listed apart from the computer's own, which comes first and as an older server left it", async () => {
    const { usage, requests, answer } = usageWith();
    // The computer's own sign-in is no good here; the other is read all the same.
    answer.usage = (_runtime, account) => (account === "team" ? ofTeam : { status: "reauth_required", reason: "Sign in again." });
    const team = await readClaude(usage, "team");
    expect(team).toMatchObject({ runtime: "claude", account: "team", usage: ofTeam });
    expect((await readClaude(usage)).usage.status).toBe("reauth_required");
    expect(requests("runtime:usage_request")).toMatchObject([{ runtime: "claude", claude_account: { name: "team", who: "keel" } }, { runtime: "claude" }]);
    expect(requests("runtime:usage_request")[1]).not.toHaveProperty("claude_account");

    // As a server from before accounts writes: by the runner and the runtime alone.
    await database.db.execute(sql`insert into runtime_usage_snapshots (runner_id, runtime, usage, read_at) values (${workspace.runnerId}, 'claude', ${JSON.stringify(CLAUDE)}::jsonb, '2026-12-07T11:00:00Z')
      on conflict (runner_id, runtime) do update set usage = excluded.usage, read_at = excluded.read_at`);
    const restarted = usageWith();
    expect(await cachedHere(restarted.usage)).toEqual([
      { runner_id: workspace.runnerId, runtime: "claude", read_at: "2026-12-07T11:00:00.000Z", windows: CLAUDE.status === "available" ? CLAUDE.windows : [] },
      { runner_id: workspace.runnerId, runtime: "claude", account: "team", read_at: team.read_at, windows: ofTeam.windows },
    ]);
    expect(await readClaude(restarted.usage, "team")).toEqual(team);
    expect(restarted.sent).toEqual([]);
    // Naming the computer's own is the same as naming none.
    expect(await readClaude(restarted.usage, OWN_CLAUDE_ACCOUNT)).toEqual(await readClaude(restarted.usage));
  });

  it("is void once somebody else is signed in there: what was kept, what is in the database, and a read under way", async () => {
    const { usage, requests, answer, clock } = usageWith();
    answer.usage = () => ofTeam;
    await readClaude(usage, "team");
    delete answer.usage;
    clock.now += 60_000;
    const underWay = readClaude(usage, "team", true);
    await expect.poll(() => requests("runtime:usage_request").length).toBe(2);

    // Between the daemon's word of it and `forget`, too.
    await report(signedIn(OWN_CLAUDE_ACCOUNT, "ada"), signedIn("team", "eve"));
    expect(await cachedHere(usage)).toEqual([]);
    expect(await cachedHere(usageWith().usage)).toEqual([]);
    const joined = readClaude(usage, "team", true);
    const lookedUp = usageWith();
    lookedUp.answer.usage = () => ({ ...ofTeam, account: "eve@example.com" });
    expect((await readClaude(lookedUp.usage, "team")).usage).toMatchObject({ account: "eve@example.com" });

    const [, second] = requests("runtime:usage_request") as Extract<ServerFrame, { type: "runtime:usage_request" }>[];
    const answered = () => usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: second!.request_id, runtime: "claude", usage: ofTeam });
    // The database answers one query at a time, in turn: past these, the read has joined the one under way.
    for (let turn = 0; turn < 5; turn += 1) await database.db.select().from(runners).limit(1);
    answered();
    expect((await joined).usage).toMatchObject({ status: "unavailable", reason: expect.stringContaining("was switched") });
    await underWay;
    await usage.forget(workspace.runnerId, "claude", "team");
    expect((await cachedHere(usageWith().usage)).map((each) => each.account)).not.toContain("team");
  });

  it("is not asked of a daemon that would read the computer's own instead, nor of an account that is not there", async () => {
    const old = usageWith({ knowsAccounts: false });
    await expect(readClaude(old.usage, "team")).rejects.toThrow(/older than this server/);
    expect(old.sent).toEqual([]);
    expect((await readClaude(old.usage)).usage).toEqual(CLAUDE);

    const { usage, sent } = usageWith();
    await expect(readClaude(usage, "spare")).rejects.toThrow('The Claude account "spare" is not on this computer');
    await report(signedIn(OWN_CLAUDE_ACCOUNT, "ada"), { name: "fresh", problem: "signed_out" });
    await expect(readClaude(usage, "fresh")).rejects.toThrow('The Claude account "fresh" is signed out');
    await expect(usage.read(owner, workspace.runnerId, "codex", { refresh: false, account: "team" })).rejects.toThrow("Only Claude can have several accounts");
    expect(sent).toEqual([]);
  });

  it("names nobody to an admin agent: not in the usage, nor in why there is none", async () => {
    const admin: Actor = { id: workspace.agentId, kind: "agent", handle: "scout", role: "admin" };
    const { usage, answer, clock } = usageWith();
    answer.usage = () => ofTeam;
    expect(JSON.stringify(await readClaude(usage, "team", false, admin))).not.toContain("example.com");

    answer.usage = () => ({ status: "unavailable", reason: `Keel@Example.com could not be read in ${DIRECTORY}/team` });
    clock.now += 60_000;
    expect((await readClaude(usage, "team", true, admin)).refresh_failed?.reason).toBe("… could not be read in …/team");
    expect((await readClaude(usage, "team")).refresh_failed?.reason).toContain("Keel@Example.com");
    await usage.forget(workspace.runnerId, "claude", "team");
    expect((await readClaude(usage, "team", false, admin)).usage).toEqual({ status: "unavailable", reason: "… could not be read in …/team" });
  });
});

const limitWait = async (failure: "quota" | "rate_limited" = "quota"): Promise<void> => {
  const now = new Date();
  await database.db.insert(credentialLimits).values({
    credentialKey: credentialKeyOf(workspace.runnerId, "codex"),
    runnerId: workspace.runnerId,
    runtime: "codex",
    failure,
    reason: "You've hit your usage limit.",
    resetReported: true,
    limitedUntil: new Date(now.getTime() + 5 * 86_400_000),
    strikes: 1,
    since: now,
  });
};
const waitsForLimit = async (): Promise<boolean> =>
  (await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, credentialKeyOf(workspace.runnerId, "codex")))).length > 0;

describe("spending a limit reset", () => {
  it("asks the daemon under the page's key, and ends the agents' wait for the old reset", async () => {
    const { usage, requests, freed, answer, spend, clock } = usageWith();
    await limitWait();
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    clock.now += 1_000;
    const key = randomUUID();

    const spent = await spend(key.toUpperCase(), { reset_id: "credit-1" });

    expect(requests("runtime:limit_reset")).toEqual([
      { type: "runtime:limit_reset", request_id: expect.any(String), runtime: "codex", idempotency_key: key, reset_id: "credit-1" },
    ]);
    expect(spent).toEqual({ outcome: "reset", settled: true, message: "Codex's usage limits were reset, and one limit reset was spent." });
    answer.usage = () => ({ ...CODEX, windows: [{ label: "Codex · 1 week", used_ratio: 0 }], limit_resets: { available: 0, resets: [] } });
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).toMatchObject({ usage: { windows: [{ used_ratio: 0 }] }, can_redeem: false });
    expect(requests("runtime:usage_request")).toHaveLength(2);
    await expect.poll(waitsForLimit).toBe(false);
    expect(freed).toHaveLength(1);
  });

  it("spends nothing on a computer that takes no work, such as one paused, and may be tried again once it does", async () => {
    let paused = true;
    const { usage, requests, spend } = usageWith({ held: () => paused });
    const key = randomUUID();

    const refused = await spend(key);
    expect(refused).toMatchObject({ outcome: "not_attempted", settled: true });
    expect(refused.message).toContain("takes no work now");
    expect(requests("runtime:limit_reset")).toEqual([]);
    expect(usage.resetsInFlight(workspace.runnerId)).toBe(0);

    paused = false;
    expect(await spend(key)).toMatchObject({ outcome: "reset" });
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("keeps the last read after a reset, saying a reset was spent since, and keeps no read that was under way meanwhile", async () => {
    const { usage, answer, requests, sent, clock, spend } = usageWith();
    const read = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    delete answer.usage;
    clock.now += 31_000;
    const stale = usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    await new Promise((resolve) => setImmediate(resolve));

    clock.now += 1_000;
    await spend();
    // The read asked for before the reset answers after it, with the reset still held: it is not kept.
    const [, request] = sent.filter(({ frame }) => frame.type === "runtime:usage_request");
    if (request?.frame.type !== "runtime:usage_request") throw new Error("no second read");
    usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: request.frame.request_id, runtime: "codex", usage: CODEX });

    const spentNote = "A limit reset was spent since this was read. Refresh to see what the account holds now.";
    const { account_ref: _, ...unnamed } = read;
    const shown = { ...unnamed, can_redeem: false, redeem_note: spentNote };
    expect(await stale).toEqual(shown);
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(shown);

    // So after a restart, days later: nothing is read until someone asks.
    const after = usageWith();
    after.clock.now += 3 * 86_400_000;
    expect(await after.usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(shown);
    expect(after.requests("runtime:usage_request")).toHaveLength(0);
    expect(requests("runtime:usage_request")).toHaveLength(2);

    after.answer.usage = () => ({ ...CODEX, limit_resets: { available: 0 } });
    const fresh = await after.usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(fresh).toMatchObject({ usage: { limit_resets: { available: 0 } }, read_at: "2026-12-10T10:00:00.000Z", can_redeem: false });
    expect(fresh).not.toHaveProperty("redeem_note");
    expect(after.requests("runtime:usage_request")).toHaveLength(1);
    expect(await usageWith().usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toEqual(fresh);
  });

  it("reads again at once on a refresh after a reset, though the last read is not half a minute old", async () => {
    const { usage, answer, requests, clock, spend } = usageWith();
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    clock.now += 5_000;
    await spend();

    clock.now += 5_000;
    answer.usage = () => ({ ...CODEX, limit_resets: { available: 0 } });
    const fresh = await usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(fresh).toMatchObject({ usage: { limit_resets: { available: 0 } }, read_at: "2026-12-07T10:00:10.000Z", can_redeem: false });
    expect(fresh).not.toHaveProperty("redeem_note");
    expect(requests("runtime:usage_request")).toHaveLength(2);
    // And then not again within half a minute.
    await usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(requests("runtime:usage_request")).toHaveLength(2);
  });

  it("reads at once only once after a reset: a refresh after it that got no usage keeps the half minute", async () => {
    const { usage, answer, requests, clock, spend } = usageWith();
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    clock.now += 5_000;
    await spend();

    clock.now += 5_000;
    answer.usage = () => ({ status: "unavailable", reason: "Codex did not answer in time." });
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: true })).toMatchObject({
      refresh_failed: { status: "unavailable" },
      redeem_note: expect.stringMatching(/^A limit reset was spent since/),
    });
    clock.now += 5_000;
    await usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(requests("runtime:usage_request")).toHaveLength(2);
  });

  it("ends only the wait there was when the attempt was sent: one reached anew or extended since is kept", async () => {
    const { usage, sent, answer, freed, spend } = usageWith({ resetWaitMs: 20 });
    const key = credentialKeyOf(workspace.runnerId, "codex");
    const lateReset = async (change: () => Promise<unknown>): Promise<void> => {
      await limitWait();
      delete answer.reset;
      await spend();
      await change();
      const request = sent.filter(({ frame }) => frame.type === "runtime:limit_reset").at(-1);
      if (request?.frame.type !== "runtime:limit_reset") throw new Error("no request");
      usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: request.frame.request_id, runtime: "codex", outcome: "reset" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    };

    // Extended by a later reported reset while the answer was late.
    await lateReset(() =>
      database.db.update(credentialLimits).set({ limitedUntil: new Date(Date.now() + 6 * 86_400_000) }).where(eq(credentialLimits.credentialKey, key)),
    );
    expect(await waitsForLimit()).toBe(true);

    // Ended, and reached anew.
    await database.db.delete(credentialLimits);
    await lateReset(async () => {
      await database.db.delete(credentialLimits);
      await limitWait();
    });
    expect(await waitsForLimit()).toBe(true);
    expect(freed).toEqual([]);
  });

  it("keeps a short rate limit, and the wait when the runtime says only that the attempt went through earlier", async () => {
    const { answer, freed, spend } = usageWith();
    await limitWait("rate_limited");
    await spend();
    expect(await waitsForLimit()).toBe(true);

    await database.db.delete(credentialLimits);
    await limitWait();
    answer.reset = () => "already_redeemed";
    await spend();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await waitsForLimit()).toBe(true);
    expect(freed).toEqual([]);
  });

  it("answers the same key with the same outcome, and spends nothing more", async () => {
    const { requests, spend } = usageWith();
    const key = randomUUID();

    const first = await spend(key);
    const again = await spend(key);

    expect([first.outcome, again.outcome]).toEqual(["reset", "reset"]);
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("does not know the outcome when the daemon does not answer, and asks again under the same key on a retry", async () => {
    const { requests, answer, spend } = usageWith({ resetWaitMs: 20 });
    const key = randomUUID();
    delete answer.reset;

    const unknown = await spend(key);
    expect(unknown).toMatchObject({ outcome: "unknown", settled: false, message: expect.stringMatching(/cannot spend a second reset/) });

    // The page keeps the key while the outcome is unknown, and tries again with it.
    answer.reset = () => "already_redeemed";
    const retried: LimitResetResponse = await spend(key);

    expect(retried).toMatchObject({ outcome: "already_redeemed", settled: true });
    expect(requests("runtime:limit_reset").map((frame) => frame.type === "runtime:limit_reset" && frame.idempotency_key)).toEqual([key, key]);
  });

  it("does not ask again once the computer may be on another account, whose reset a retry could spend (T-749)", async () => {
    const { usage, requests, answer, spend } = usageWith({ resetWaitMs: 20 });
    const key = randomUUID();
    delete answer.reset;
    expect(await spend(key)).toMatchObject({ outcome: "unknown", settled: false });

    // Claude's switch is not Codex's: the attempt may still be asked again.
    await usage.forget(workspace.runnerId, "claude");
    expect(await spend(key)).toMatchObject({ outcome: "unknown" });
    expect(requests("runtime:limit_reset")).toHaveLength(2);

    await usage.forget(workspace.runnerId, "codex");
    answer.reset = () => "reset";
    await expect(spend(key)).rejects.toThrow(/switched to another Codex account since this attempt/);
    await expect(spend(key)).rejects.toBeInstanceOf(LimitResetRefusedError);
    expect(requests("runtime:limit_reset")).toHaveLength(2);

    // A new attempt, made looking at the new account, is that account's.
    expect(await spend()).toMatchObject({ outcome: "reset", settled: true });
  });

  it("keeps the new account's wait and usage when the old account's reset is heard of after the switch (T-749)", async () => {
    const { usage, sent, answer, freed, spend } = usageWith({ resetWaitMs: 20 });
    delete answer.reset;
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    await spend();
    const [request] = sent.filter(({ frame }) => frame.type === "runtime:limit_reset");
    if (request?.frame.type !== "runtime:limit_reset") throw new Error("no request");

    await usage.forget(workspace.runnerId, "codex");
    await limitWait();
    usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: request.frame.request_id, runtime: "codex", outcome: "reset" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await waitsForLimit()).toBe(true);
    expect(freed).toEqual([]);
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toMatchObject({ can_redeem: true });
  });

  it("spends nothing while the computer is being signed in to another account, and says when one is being spent (T-2265)", async () => {
    const { usage, requests, signIn, answer, spend } = usageWith({ resetWaitMs: 300 });
    signIn.underWay = true;
    await expect(spend()).rejects.toThrow(/A sign-in to Codex is under way/);
    expect(requests("runtime:limit_reset")).toEqual([]);

    signIn.underWay = false;
    delete answer.reset;
    const key = randomUUID();
    const spending = spend(key);
    await expect.poll(() => usage.resetBeingSpent(workspace.runnerId, "codex")).toBe(true);
    expect(usage.resetBeingSpent(workspace.runnerId, "claude")).toBe(false);
    expect(await spending).toMatchObject({ outcome: "unknown" });
    expect(usage.resetBeingSpent(workspace.runnerId, "codex")).toBe(false);

    // An attempt whose outcome is not known is not asked again while a sign-in is under way either.
    signIn.underWay = true;
    await expect(spend(key)).rejects.toBeInstanceOf(LimitResetRefusedError);
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("learns the outcome from an answer that comes after it stopped waiting", async () => {
    const { usage, sent, answer, requests, spend } = usageWith({ resetWaitMs: 20 });
    delete answer.reset;
    const key = randomUUID();
    await spend(key);
    const [request] = sent.filter(({ frame }) => frame.type === "runtime:limit_reset");
    if (request?.frame.type !== "runtime:limit_reset") throw new Error("no request");

    usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: request.frame.request_id, runtime: "codex", outcome: "reset" });

    expect(await spend(key)).toMatchObject({ outcome: "reset", settled: true });
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("takes an earlier request's late answer only when it says the reset was spent", async () => {
    const { usage, sent, answer, spend, asked } = usageWith({ resetWaitMs: 5_000 });
    delete answer.reset;
    const key = randomUUID();
    const resetRequests = () => sent.flatMap(({ frame }) => (frame.type === "runtime:limit_reset" ? [frame.request_id] : []));
    const reply = (requestId: string, outcome: LimitResetOutcome) =>
      usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: requestId, runtime: "codex", outcome });

    const first = spend(key);
    await asked(1);
    usage.disconnected(workspace.runnerId);
    expect((await first).outcome).toBe("unknown");

    const retry = spend(key);
    await asked(2);
    const [earlier, current] = resetRequests();
    // The first request, answered late, says nothing was tried: out of date, as the retry is under way.
    reply(earlier!, "not_attempted");
    reply(current!, "reset");
    expect((await retry).outcome).toBe("reset");
    // And a stale answer after that changes nothing.
    reply(earlier!, "nothing_to_reset");
    expect((await spend(key)).outcome).toBe("reset");
  });

  it("does not know the outcome when the computer disconnects meanwhile", async () => {
    const { usage, answer, spend, asked } = usageWith({ resetWaitMs: 5_000 });
    delete answer.reset;

    const spending = spend();
    await asked(1);
    usage.disconnected(workspace.runnerId);

    expect(await spending).toMatchObject({ outcome: "unknown", settled: false, message: expect.stringMatching(/disconnected/) });
  });

  it("takes no new attempt while one is under way, and at most a few in an hour", async () => {
    const { usage, answer, clock, spend, asked } = usageWith({ resetWaitMs: 5_000 });
    delete answer.reset;

    const first = spend();
    await asked(1);
    await expect(spend()).rejects.toThrow(LimitResetRefusedError);
    usage.disconnected(workspace.runnerId);
    await first;

    answer.reset = () => "reset";
    for (let attempt = 1; attempt < RESET_ATTEMPTS_PER_WINDOW; attempt += 1) {
      await spend();
    }
    await expect(spend()).rejects.toThrow(/At most 5 attempts/);
    clock.now += 61 * 60_000;
    expect((await spend()).outcome).toBe("reset");
  });

  it("is for the owner alone: not an agent, not an admin agent", async () => {
    const { usage, requests } = usageWith();
    const agent: Actor = { id: workspace.agentId, kind: "agent", handle: "scout", role: "member" };

    for (const who of [agent, { ...agent, role: "admin" } as const]) {
      await expect(usage.redeem(who, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).rejects.toThrow(ForbiddenError);
    }
    expect(requests("runtime:limit_reset")).toEqual([]);
  });

  it("is never asked of Claude, and nothing is sent to a computer that is not connected", async () => {
    const { usage, requests } = usageWith({ connected: [] });

    await expect(usage.redeem(owner, workspace.runnerId, "claude", { idempotency_key: randomUUID() })).rejects.toThrow(/\/limit-reset in Claude Code/);
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).rejects.toThrow(/is not connected. Nothing was spent/);
    expect(requests("runtime:limit_reset")).toEqual([]);
  });

  it("refuses a key that named an attempt on another runtime or computer", async () => {
    const { usage, spend } = usageWith();
    const key = randomUUID();
    await spend(key);
    const [other] = await database.db
      .insert(runners)
      .values({ name: "desk", kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId })
      .returning({ id: runners.id });

    await expect(usage.redeem(owner, other!.id, "codex", { idempotency_key: key })).rejects.toThrow(/another computer or runtime/);
  });
});

const look = (usage: RuntimeUsage, refresh = false) => usage.read(owner, workspace.runnerId, "codex", { refresh });
const redeem = (usage: RuntimeUsage, account_ref: string | undefined, idempotency_key: string = randomUUID()) =>
  usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key, account_ref });

/** The database, with some of what is asked of it answered as the test says. */
const databaseWith = (changed: Readonly<Record<string, unknown>>): Database["db"] =>
  new Proxy(database.db, { get: (target, name) => (typeof name === "string" && name in changed ? changed[name] : Reflect.get(target, name)) });

/** A reset is spent on the account whose usage the owner confirmed on, or none is (T-2284). */
describe("the account a limit reset was confirmed on", () => {
  const ADA: RuntimeUsageDto = { ...CODEX, account: "ada@example.com" };
  const BOB: RuntimeUsageDto = { ...CODEX, account: "bob@example.com" };
  const ANOTHER = /may be on another Codex account than the one this was confirmed on, so no reset was spent now/;
  /** A server whose computer is on Ada's account, which the owner looked at. */
  const onAda = async (options?: Parameters<typeof usageWith>[0]) => {
    const server = usageWith(options);
    server.answer.usage = () => ADA;
    const { account_ref: ada } = await look(server.usage);
    expect(ada).toEqual(expect.any(String));
    return { ...server, ada };
  };

  it("is refused once the computer was switched, before and after the new one is read, and also by a server started since", async () => {
    const before = await onAda();
    await before.usage.forget(workspace.runnerId, "codex");
    const restarted = usageWith();
    for (const server of [before, restarted]) {
      server.answer.usage = () => BOB;
      await expect(redeem(server.usage, before.ada)).rejects.toThrow(ANOTHER);
      await expect(redeem(server.usage, before.ada)).rejects.toBeInstanceOf(LimitResetRefusedError);
    }

    const bob = await look(before.usage);
    expect(bob).toMatchObject({ usage: { account: "bob@example.com" }, can_redeem: true });
    expect(bob.account_ref).not.toBe(before.ada);
    const again = usageWith();
    for (const server of [before, again]) await expect(redeem(server.usage, before.ada)).rejects.toThrow(ANOTHER);
    for (const server of [before, restarted, again]) expect(server.requests("runtime:limit_reset")).toEqual([]);

    // Confirmed anew, on what is shown now, by the server that never read it itself.
    expect((await redeem(again.usage, bob.account_ref)).outcome).toBe("reset");
    expect(again.requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("is the same however often its usage is read again, and after a restart", async () => {
    const { usage, clock, ada } = await onAda();
    clock.now += 60_000;
    expect(await look(usage, true)).toMatchObject({ account_ref: ada, read_at: "2026-12-07T10:01:00.000Z" });
    const restarted = usageWith();
    restarted.clock.now += 3_600_000;
    restarted.answer.usage = () => ADA;
    expect((await look(restarted.usage, true)).account_ref).toBe(ada);
    expect((await redeem(restarted.usage, ada)).outcome).toBe("reset");
  });

  it.each([
    ["email", BOB],
    ["plan", { ...ADA, plan: "team" }],
  ] as const)("is another when a refresh shows another %s, as after a sign-in on the computer itself", async (_what, now) => {
    const { usage, clock, answer, requests, ada } = await onAda();
    answer.usage = () => now;
    clock.now += 60_000;
    expect((await look(usage, true)).account_ref).not.toBe(ada);
    await expect(redeem(usage, ada)).rejects.toThrow(ANOTHER);
    expect(requests("runtime:limit_reset")).toEqual([]);
  });

  it("lets a retry through after a restart and a refresh, under its own key, and refuses it once the account is another", async () => {
    const { usage, answer, ada } = await onAda({ resetWaitMs: 20 });
    delete answer.reset;
    const key = randomUUID();
    expect((await redeem(usage, ada, key)).outcome).toBe("unknown");

    // The owner looks whether it was spent, and tries again: the server has forgotten the attempt.
    const restarted = usageWith();
    restarted.clock.now += 60_000;
    restarted.answer.usage = () => ADA;
    restarted.answer.reset = () => "already_redeemed";
    await look(restarted.usage, true);
    expect((await redeem(restarted.usage, ada, key)).outcome).toBe("already_redeemed");
    expect(restarted.requests("runtime:limit_reset")).toEqual([expect.objectContaining({ idempotency_key: key })]);

    await restarted.usage.forget(workspace.runnerId, "codex");
    const later = usageWith();
    await expect(redeem(later.usage, ada, key)).rejects.toThrow(/retrying an earlier attempt, whether that one spent a reset shows in the usage of the account it was made on/);
    expect(later.requests("runtime:limit_reset")).toEqual([]);
  });

  it("must be named by a new attempt, as a page from before does not, and not by the retry of one the server knows", async () => {
    const { usage, answer, requests, ada } = await onAda({ resetWaitMs: 20 });
    await expect(redeem(usage, undefined)).rejects.toThrow(/did not say which Codex account it showed, so no reset was spent now. Reload the page/);
    expect(requests("runtime:limit_reset")).toEqual([]);
    expect(usage.resetBeingSpent(workspace.runnerId, "codex")).toBe(false);

    delete answer.reset;
    const key = randomUUID();
    expect((await redeem(usage, ada, key)).outcome).toBe("unknown");
    answer.reset = () => "reset";
    expect((await redeem(usage, undefined, key)).outcome).toBe("reset");
    // Its outcome is told also when the computer is on another account by then.
    await usage.forget(workspace.runnerId, "codex");
    expect((await redeem(usage, undefined, key)).outcome).toBe("reset");
    expect(requests("runtime:limit_reset")).toHaveLength(2);
  });

  it("is not known of a read kept from before accounts had names: it is shown, and no reset is offered until a refresh", async () => {
    await database.db.insert(runtimeUsageSnapshots).values({ runnerId: workspace.runnerId, runtime: "codex", usage: ADA, readAt: new Date("2026-12-07T09:00:00.000Z") });
    const { usage, answer, requests } = usageWith();
    answer.usage = () => ADA;
    const kept = await look(usage);
    expect(kept).toMatchObject({ usage: ADA, can_redeem: false, redeem_note: expect.stringMatching(/^Refresh before a limit reset is spent here/) });
    expect(kept).not.toHaveProperty("account_ref");
    expect(requests("runtime:usage_request")).toEqual([]);

    // A refresh that reads nothing leaves it so.
    answer.usage = () => ({ status: "unavailable", reason: "Codex did not answer in time." });
    expect(await look(usage, true)).toMatchObject({ can_redeem: false, refresh_failed: { status: "unavailable" } });
    answer.usage = () => ADA;
    const later = usageWith();
    const fresh = await look(later.usage, true);
    expect(fresh).toMatchObject({ can_redeem: true, account_ref: expect.any(String) });
    expect(fresh).not.toHaveProperty("redeem_note");
  });

  it("goes when a daemon connects that may have switched Codex and not said so, and is not back once that one is updated (T-2300)", async () => {
    const before = await onAda();
    before.usage.ready(workspace.runnerId, []);
    await before.usage.forgotten(workspace.runnerId);
    const restarted = usageWith();
    for (const { usage, requests } of [before, restarted]) {
      usage.ready(workspace.runnerId, [LIMIT_RESET_FEATURE]);
      await expect(redeem(usage, before.ada)).rejects.toThrow(ANOTHER);
      expect(requests("runtime:limit_reset")).toEqual([]);
    }
    const { account_ref: anew } = await look(before.usage);
    expect((await redeem(before.usage, anew)).outcome).toBe("reset");
  });

  it("is named to nobody who cannot spend its resets, nor for a runtime Pier spends none of", async () => {
    const { usage } = await onAda();
    const admin: Actor = { id: workspace.agentId, kind: "agent", handle: "scout", role: "admin" };
    expect(await usage.read(admin, workspace.runnerId, "codex", { refresh: false })).not.toHaveProperty("account_ref");
    await usage.read(owner, workspace.runnerId, "claude", { refresh: false });
    const rows = await database.db.select().from(runtimeUsageSnapshots).where(eq(runtimeUsageSnapshots.runnerId, workspace.runnerId));
    expect(new Map(rows.map((row) => [row.runtime, Object.hasOwn(row.usage as object, "account_ref")]))).toEqual(new Map([["codex", true], ["claude", false]]));
  });

  it("is looked at once more right before the daemon is asked, and leaves nothing under way when it changed", async () => {
    const { usage, requests, signIn, answer, ada } = await onAda();
    // That a sign-in is over is heard of while the server asks the database which wait the reset is to end.
    signIn.asked = () => queueMicrotask(() => void usage.forget(workspace.runnerId, "codex"));
    await expect(redeem(usage, ada)).rejects.toThrow(ANOTHER);
    // So is a sign-in that waits for its code, of which a server that just started hears from the computer.
    signIn.asked = () => queueMicrotask(() => (signIn.underWay = true));
    answer.usage = () => BOB;
    const { account_ref: bob } = await look(usage);
    await expect(redeem(usage, bob)).rejects.toThrow(/A sign-in to Codex is under way/);
    signIn.underWay = false;
    delete signIn.asked;
    expect(requests("runtime:limit_reset")).toEqual([]);
    expect(usage.resetBeingSpent(workspace.runnerId, "codex")).toBe(false);

    expect((await redeem(usage, bob)).outcome).toBe("reset");
  });

  it("is not taken from the database when the switch is heard of while a server that just started looks it up", async () => {
    const { ada } = await onAda();
    const looked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    // The database has answered with Ada's read, and the server has yet to see it.
    const { usage, requests, answer } = usageWith({
      db: databaseWith({
        select: (...fields: []) => ({
          from: (table: typeof runtimeUsageSnapshots) =>
            table !== runtimeUsageSnapshots
              ? database.db.select(...fields).from(table)
              : {
                  where: async (condition: SQL) => {
                    const rows = await database.db.select(...fields).from(table).where(condition);
                    looked.resolve();
                    await gate.promise;
                    return rows;
                  },
                },
        }),
      }),
    });
    answer.usage = () => BOB;
    const spending = redeem(usage, ada);
    await looked.promise;
    await usage.forget(workspace.runnerId, "codex");
    gate.resolve();
    await expect(spending).rejects.toThrow(ANOTHER);
    expect(requests("runtime:limit_reset")).toEqual([]);
    expect((await look(usage)).usage).toMatchObject({ account: "bob@example.com" });
  });

  it.each([
    ["nobody read the new one", undefined],
    ["the new one was read later", 1_000],
    ["the new one was read by a clock that was set back", -1_000],
  ] as const)("is not taken from the database again when that could not drop it, which is made up for: %s", async (_when, later) => {
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let away = true;
    const db = databaseWith({
      delete: (table: typeof runtimeUsageSnapshots) => (away ? { where: () => Promise.reject(new Error("The database is away.")) } : database.db.delete(table)),
    });
    const { usage, requests, answer, clock, ada } = await onAda({ db });
    await usage.forget(workspace.runnerId, "codex");
    await expect(redeem(usage, ada)).rejects.toThrow(ANOTHER);
    answer.usage = () => BOB;
    clock.now += later ?? 0;
    const bob = later === undefined ? undefined : await look(usage);
    await expect(usage.forgotten(workspace.runnerId)).rejects.toThrow(/still in the database/);
    expect(failed).toHaveBeenCalledTimes(2);
    // Another computer has nothing to make up for.
    await usage.forgotten(randomUUID());
    failed.mockRestore();
    away = false;
    await usage.forgotten(workspace.runnerId);

    const restarted = usageWith();
    restarted.answer.usage = () => BOB;
    await expect(redeem(restarted.usage, ada)).rejects.toThrow(ANOTHER);
    expect([...requests("runtime:limit_reset"), ...restarted.requests("runtime:limit_reset")]).toEqual([]);
    // What was read since stays: confirmed on that, one is spent, also after once more.
    if (later === 1_000) {
      await usage.forgotten(workspace.runnerId);
      expect((await redeem(restarted.usage, bob?.account_ref)).outcome).toBe("reset");
    }
  });

  it("is not in the database once that is said, whichever of two changes it could not drop at first", async () => {
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gate = Promise.withResolvers<void>();
    let drops = 0;
    const db = databaseWith({
      delete: (table: typeof runtimeUsageSnapshots) => ({
        where: async (condition: SQL) => {
          drops += 1;
          if (drops === 2) throw new Error("The database is away.");
          await gate.promise;
          await database.db.delete(table).where(condition);
        },
      }),
    });
    const { usage, answer, requests } = await onAda({ db });
    // To Bob's account, whose usage is read at once, and on from there before the database has dropped Ada's.
    const toBob = usage.forget(workspace.runnerId, "codex");
    answer.usage = () => BOB;
    const reading = look(usage);
    await expect.poll(() => requests("runtime:usage_request").length).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const onward = usage.forget(workspace.runnerId, "codex");
    gate.resolve();
    await Promise.all([toBob, onward, reading]);
    failed.mockRestore();
    const stored = () => database.db.select().from(runtimeUsageSnapshots).where(eq(runtimeUsageSnapshots.runnerId, workspace.runnerId));
    expect(await stored()).toMatchObject([{ usage: { account: "bob@example.com" } }]);
    await usage.forgotten(workspace.runnerId);
    expect(await stored()).toEqual([]);
  });

  it("is compared after the look for a sign-in, which may find one over and the account another", async () => {
    const { usage, answer, requests, signIn, ada } = await onAda({ resetWaitMs: 20 });
    delete answer.reset;
    const key = randomUUID();
    expect((await redeem(usage, ada, key)).outcome).toBe("unknown");
    signIn.asked = () => void usage.forget(workspace.runnerId, "codex");
    await expect(redeem(usage, ada, key)).rejects.toThrow(/switched to another Codex account since this attempt/);
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("is not brought back by a restart when its read was still being written at the switch", async () => {
    const gate = Promise.withResolvers<void>();
    const { usage, answer, requests } = usageWith({
      db: databaseWith({
        insert: (table: typeof runtimeUsageSnapshots) => ({
          values: (values: never) => ({ onConflictDoUpdate: (update: never) => gate.promise.then(() => database.db.insert(table).values(values).onConflictDoUpdate(update)) }),
        }),
      }),
    });
    answer.usage = () => ADA;
    const reading = look(usage);
    await expect.poll(() => requests("runtime:usage_request").length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const forgotten = usage.forget(workspace.runnerId, "codex");
    gate.resolve();
    await forgotten;
    expect((await reading).usage).toMatchObject({ status: "unavailable", reason: expect.stringMatching(/switched while this was read/) });

    const restarted = usageWith();
    restarted.answer.usage = () => BOB;
    expect((await look(restarted.usage)).usage).toMatchObject({ account: "bob@example.com" });
  });
});

describe("over HTTP", () => {
  it("lists only saved windows, never starts a runtime and retires a spent snapshot", async () => {
    const { usage, sent, clock, answer, spend } = usageWith();
    const api = apiClient(createApp({ db: database.db, isDraining: () => false, runtimeUsage: usage }));
    const url = "/api/runners?usage=cached";
    const listed = async () => (await api.call<RunnersResponse>(workspace.owner.token, "GET", url))
      .body.usage!.filter((item) => item.runner_id === workspace.runnerId);
    expect((await api.call(workspace.agent.token, "GET", url)).status).toBe(403);
    expect(await listed()).toEqual([]);
    expect(sent).toHaveLength(0);
    const first = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    const summary = { runner_id: workspace.runnerId, runtime: "codex", read_at: first.read_at, windows: CODEX.windows };
    expect((await api.call(workspace.owner.token, "GET", "/api/runners")).body).not.toHaveProperty("usage");
    expect(await listed()).toEqual([summary]);
    expect(sent).toHaveLength(1);
    const restarted = usageWith({ connected: [] });
    await restarted.usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    expect(await restarted.usage.cached(owner)).toContainEqual(summary);
    expect(restarted.sent).toHaveLength(0);
    clock.now += 60_000;
    answer.usage = () => ({ status: "unavailable", reason: "The runtime timed out." });
    await usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    expect(await listed()).toEqual([{ ...summary, refresh_failed: true }]);
    await spend();
    expect(await listed()).toEqual([]);
    // A second reader may still have the same snapshot in memory when the first reader spends a reset.
    expect(await restarted.usage.cached(owner)).not.toContainEqual(summary);
    expect(await usageWith().usage.cached(owner)).not.toContainEqual(summary);
  });

  it("is read with GET and spent with POST, and refused with the codes a page acts on", async () => {
    const { usage } = usageWith();
    const api = apiClient(createApp({ db: database.db, isDraining: () => false, runtimeUsage: usage, isRunnerOnline: () => true }));
    const base = `/api/runners/${workspace.runnerId}/runtime-usage`;

    const read = await api.call<RuntimeUsageResponse>(workspace.owner.token, "GET", `${base}/codex?refresh=true`);
    expect([read.status, read.body.can_redeem]).toEqual([200, true]);

    const spent = await api.call<LimitResetResponse>(workspace.owner.token, "POST", `${base}/codex/limit-reset`, { body: { idempotency_key: randomUUID(), account_ref: read.body.account_ref } });
    expect([spent.status, spent.body.outcome]).toEqual([200, "reset"]);

    const notAKey = await api.call(workspace.owner.token, "POST", `${base}/codex/limit-reset`, { body: { idempotency_key: "again" } });
    expect([notAKey.status, notAKey.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    const claude = await api.call(workspace.owner.token, "POST", `${base}/claude/limit-reset`, { body: { idempotency_key: randomUUID() } });
    expect([claude.status, claude.error?.code]).toEqual([409, "LIMIT_RESET_REFUSED"]);
    const byAgent = await api.call(workspace.agent.token, "POST", `${base}/codex/limit-reset`, { body: { idempotency_key: randomUUID() } });
    expect([byAgent.status, byAgent.error?.code]).toEqual([403, "FORBIDDEN"]);
    const readByAgent = await api.call(workspace.agent.token, "GET", `${base}/codex`);
    expect([readByAgent.status, readByAgent.error?.code]).toEqual([403, "FORBIDDEN"]);
    const nowhere = await api.call(workspace.owner.token, "GET", `/api/runners/${randomUUID()}/runtime-usage/codex`);
    expect([nowhere.status, nowhere.error?.code]).toEqual([404, "NOT_FOUND"]);
    const badQuery = await api.call(workspace.owner.token, "GET", `${base}/codex?refresh=yes`);
    expect(badQuery.status).toBe(400);
  });
});
