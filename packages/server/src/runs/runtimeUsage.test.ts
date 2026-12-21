import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import type { RunnersResponse, LimitResetOutcome, LimitResetResponse, RuntimeUsageDto, RuntimeUsageResponse, ServerFrame } from "@pier/shared/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { credentialLimits, runners } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { ForbiddenError, LimitResetRefusedError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { credentialKeyOf } from "./credentialLimits.ts";
import { createRuntimeUsage, RESET_ATTEMPTS_PER_WINDOW } from "./runtimeUsage.ts";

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
function usageWith({ enabled = true, connected = [workspace.runnerId], readWaitMs = 1_000, resetWaitMs = 1_000, held = (_runnerId: string): boolean => false } = {}) {
  const sent: { runnerId: string; frame: ServerFrame }[] = [];
  const clock = { now: Date.parse("2026-12-07T10:00:00.000Z") };
  const freed: number[] = [];
  const answer: { usage?: (runtime: string) => RuntimeUsageDto; reset?: (key: string) => LimitResetOutcome | undefined } = {
    usage: (runtime) => (runtime === "claude" ? CLAUDE : CODEX),
    reset: () => "reset",
  };
  /** Set by a test while the computer's runtime is being switched to another account. */
  const switching = { now: false };
  const usage = createRuntimeUsage({
    runtimeEnabled: () => enabled,
    db: database.db,
    send: (runnerId, frame) => {
      if (!connected.includes(runnerId)) return false;
      sent.push({ runnerId, frame });
      setImmediate(() => {
        if (frame.type === "runtime:usage_request" && answer.usage !== undefined) {
          usage.answered(runnerId, { type: "runtime:usage", request_id: frame.request_id, runtime: frame.runtime, usage: answer.usage(frame.runtime) });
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
    onAccountFreed: () => freed.push(clock.now),
    isSwitching: () => switching.now,
    now: () => clock.now,
    readWaitMs,
    resetWaitMs,
  });
  const requests = (type: ServerFrame["type"]) => sent.filter(({ frame }) => frame.type === type).map(({ frame }) => frame);
  return { usage, sent, requests, clock, answer, freed, switching };
}

describe("reading a runtime's usage on a computer", () => {
  it("starts no read or reset on a disabled runtime", async () => {
    const { usage, sent } = usageWith({ enabled: false });
    await expect(usage.read(owner, workspace.runnerId, "codex", { refresh: true })).rejects.toThrow(/not taking work/);
    expect((await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).outcome).toBe("not_attempted");
    expect(sent).toEqual([]);
  });

  it("asks the computer's daemon the first time, and then shows that read, however old, until someone asks for another", async () => {
    const { usage, requests, clock } = usageWith();

    const read = await usage.read(owner, workspace.runnerId.toUpperCase(), "codex", { refresh: false });

    expect(read).toEqual({ runner_id: workspace.runnerId, runtime: "codex", usage: CODEX, read_at: "2026-12-07T10:00:00.000Z", can_redeem: true });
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
    const { usage, requests } = usageWith();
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
    expect((await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).outcome).toBe("reset");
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

  it("is read by an admin agent too, to plan work by, from the same read as the owner's; only the owner is offered a reset", async () => {
    const { usage, requests, clock } = usageWith();
    const admin: Actor = { id: workspace.agentId, kind: "agent", handle: "scout", role: "admin" };

    const byAdmin = await usage.read(admin, workspace.runnerId, "codex", { refresh: false });
    const byOwner = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    expect(byAdmin).toEqual({ ...byOwner, can_redeem: false });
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
    const { usage, requests, freed, answer } = usageWith();
    await limitWait();
    const key = randomUUID();
    answer.usage = () => ({ ...CODEX, windows: [{ label: "Codex · 1 week", used_ratio: 0 }], limit_resets: { available: 0, resets: [] } });

    const spent = await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key.toUpperCase(), reset_id: "credit-1" });

    expect(requests("runtime:limit_reset")).toEqual([
      { type: "runtime:limit_reset", request_id: expect.any(String), runtime: "codex", idempotency_key: key, reset_id: "credit-1" },
    ]);
    expect(spent).toEqual({ outcome: "reset", settled: true, message: "Codex's usage limits were reset, and one limit reset was spent." });
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toMatchObject({ usage: { windows: [{ used_ratio: 0 }] }, can_redeem: false });
    expect(requests("runtime:usage_request")).toHaveLength(1);
    await expect.poll(waitsForLimit).toBe(false);
    expect(freed).toHaveLength(1);
  });

  it("spends nothing on a computer that takes no work, such as one paused, and may be tried again once it does", async () => {
    let paused = true;
    const { usage, requests } = usageWith({ held: () => paused });
    const key = randomUUID();

    const refused = await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    expect(refused).toMatchObject({ outcome: "not_attempted", settled: true });
    expect(refused.message).toContain("takes no work now");
    expect(requests("runtime:limit_reset")).toEqual([]);
    expect(usage.resetsInFlight(workspace.runnerId)).toBe(0);

    paused = false;
    expect(await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).toMatchObject({ outcome: "reset" });
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("keeps the last read after a reset, saying a reset was spent since, and keeps no read that was under way meanwhile", async () => {
    const { usage, answer, requests, sent, clock } = usageWith();
    const read = await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    delete answer.usage;
    clock.now += 31_000;
    const stale = usage.read(owner, workspace.runnerId, "codex", { refresh: true });
    await new Promise((resolve) => setImmediate(resolve));

    clock.now += 1_000;
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    // The read asked for before the reset answers after it, with the reset still held: it is not kept.
    const [, request] = sent.filter(({ frame }) => frame.type === "runtime:usage_request");
    if (request?.frame.type !== "runtime:usage_request") throw new Error("no second read");
    usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: request.frame.request_id, runtime: "codex", usage: CODEX });

    const spentNote = "A limit reset was spent since this was read. Refresh to see what the account holds now.";
    const shown = { ...read, can_redeem: false, redeem_note: spentNote };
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
    const { usage, answer, requests, clock } = usageWith();
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    clock.now += 5_000;
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });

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
    const { usage, answer, requests, clock } = usageWith();
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    clock.now += 5_000;
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });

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
    const { usage, sent, answer, freed } = usageWith({ resetWaitMs: 20 });
    const key = credentialKeyOf(workspace.runnerId, "codex");
    const lateReset = async (change: () => Promise<unknown>): Promise<void> => {
      await limitWait();
      delete answer.reset;
      await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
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
    const { usage, answer, freed } = usageWith();
    await limitWait("rate_limited");
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    expect(await waitsForLimit()).toBe(true);

    await database.db.delete(credentialLimits);
    await limitWait();
    answer.reset = () => "already_redeemed";
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await waitsForLimit()).toBe(true);
    expect(freed).toEqual([]);
  });

  it("answers the same key with the same outcome, and spends nothing more", async () => {
    const { usage, requests } = usageWith();
    const key = randomUUID();

    const first = await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    const again = await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });

    expect([first.outcome, again.outcome]).toEqual(["reset", "reset"]);
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("does not know the outcome when the daemon does not answer, and asks again under the same key on a retry", async () => {
    const { usage, requests, answer } = usageWith({ resetWaitMs: 20 });
    const key = randomUUID();
    delete answer.reset;

    const unknown = await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    expect(unknown).toMatchObject({ outcome: "unknown", settled: false, message: expect.stringMatching(/cannot spend a second reset/) });

    // The page keeps the key while the outcome is unknown, and tries again with it.
    answer.reset = () => "already_redeemed";
    const retried: LimitResetResponse = await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });

    expect(retried).toMatchObject({ outcome: "already_redeemed", settled: true });
    expect(requests("runtime:limit_reset").map((frame) => frame.type === "runtime:limit_reset" && frame.idempotency_key)).toEqual([key, key]);
  });

  it("does not ask again once the computer may be on another account, whose reset a retry could spend (T-749)", async () => {
    const { usage, requests, answer } = usageWith({ resetWaitMs: 20 });
    const key = randomUUID();
    delete answer.reset;
    expect(await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).toMatchObject({ outcome: "unknown", settled: false });

    // Claude's switch is not Codex's: the attempt may still be asked again.
    usage.moved(workspace.runnerId, "claude");
    expect(await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).toMatchObject({ outcome: "unknown" });
    expect(requests("runtime:limit_reset")).toHaveLength(2);

    usage.moved(workspace.runnerId, "codex");
    answer.reset = () => "reset";
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).rejects.toThrow(/switched to another Codex account since this attempt/);
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).rejects.toBeInstanceOf(LimitResetRefusedError);
    expect(requests("runtime:limit_reset")).toHaveLength(2);

    // A new attempt, made looking at the new account, is that account's.
    expect(await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).toMatchObject({ outcome: "reset", settled: true });
  });

  it("keeps the new account's wait and usage when the old account's reset is heard of after the switch (T-749)", async () => {
    const { usage, sent, answer, freed } = usageWith({ resetWaitMs: 20 });
    delete answer.reset;
    await usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    const [request] = sent.filter(({ frame }) => frame.type === "runtime:limit_reset");
    if (request?.frame.type !== "runtime:limit_reset") throw new Error("no request");

    usage.moved(workspace.runnerId, "codex");
    await limitWait();
    usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: request.frame.request_id, runtime: "codex", outcome: "reset" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await waitsForLimit()).toBe(true);
    expect(freed).toEqual([]);
    expect(await usage.read(owner, workspace.runnerId, "codex", { refresh: false })).toMatchObject({ can_redeem: true });
  });

  it("spends nothing while the computer is being switched to another account, and says when one is being spent (T-749)", async () => {
    const { usage, requests, switching, answer } = usageWith({ resetWaitMs: 300 });
    switching.now = true;
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).rejects.toThrow(/is switching to another Codex account now/);
    expect(requests("runtime:limit_reset")).toEqual([]);

    switching.now = false;
    delete answer.reset;
    const key = randomUUID();
    const spending = usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    await expect.poll(() => usage.resetBeingSpent(workspace.runnerId, "codex")).toBe(true);
    expect(usage.resetBeingSpent(workspace.runnerId, "claude")).toBe(false);
    expect(await spending).toMatchObject({ outcome: "unknown" });
    expect(usage.resetBeingSpent(workspace.runnerId, "codex")).toBe(false);

    // An attempt whose outcome is not known is not asked again while a switch is under way either.
    switching.now = true;
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).rejects.toBeInstanceOf(LimitResetRefusedError);
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("learns the outcome from an answer that comes after it stopped waiting", async () => {
    const { usage, sent, answer, requests } = usageWith({ resetWaitMs: 20 });
    delete answer.reset;
    const key = randomUUID();
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    const [request] = sent.filter(({ frame }) => frame.type === "runtime:limit_reset");
    if (request?.frame.type !== "runtime:limit_reset") throw new Error("no request");

    usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: request.frame.request_id, runtime: "codex", outcome: "reset" });

    expect(await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).toMatchObject({ outcome: "reset", settled: true });
    expect(requests("runtime:limit_reset")).toHaveLength(1);
  });

  it("takes an earlier request's late answer only when it says the reset was spent", async () => {
    const { usage, sent, answer } = usageWith({ resetWaitMs: 5_000 });
    delete answer.reset;
    const key = randomUUID();
    const resetRequests = () => sent.flatMap(({ frame }) => (frame.type === "runtime:limit_reset" ? [frame.request_id] : []));
    const reply = (requestId: string, outcome: LimitResetOutcome) =>
      usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: requestId, runtime: "codex", outcome });

    const first = usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    await new Promise((resolve) => setImmediate(resolve));
    usage.disconnected(workspace.runnerId);
    expect((await first).outcome).toBe("unknown");

    const retry = usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    await new Promise((resolve) => setImmediate(resolve));
    const [earlier, current] = resetRequests();
    // The first request, answered late, says nothing was tried: out of date, as the retry is under way.
    reply(earlier!, "not_attempted");
    reply(current!, "reset");
    expect((await retry).outcome).toBe("reset");
    // And a stale answer after that changes nothing.
    reply(earlier!, "nothing_to_reset");
    expect((await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key })).outcome).toBe("reset");
  });

  it("does not know the outcome when the computer disconnects meanwhile", async () => {
    const { usage, answer } = usageWith({ resetWaitMs: 5_000 });
    delete answer.reset;

    const spending = usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    await new Promise((resolve) => setImmediate(resolve));
    usage.disconnected(workspace.runnerId);

    expect(await spending).toMatchObject({ outcome: "unknown", settled: false, message: expect.stringMatching(/disconnected/) });
  });

  it("takes no new attempt while one is under way, and at most a few in an hour", async () => {
    const { usage, answer, clock } = usageWith({ resetWaitMs: 5_000 });
    delete answer.reset;

    const first = usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    await new Promise((resolve) => setImmediate(resolve));
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).rejects.toThrow(LimitResetRefusedError);
    usage.disconnected(workspace.runnerId);
    await first;

    answer.reset = () => "reset";
    for (let attempt = 1; attempt < RESET_ATTEMPTS_PER_WINDOW; attempt += 1) {
      await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
    }
    await expect(usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).rejects.toThrow(/At most 5 attempts/);
    clock.now += 61 * 60_000;
    expect((await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() })).outcome).toBe("reset");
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
    const { usage } = usageWith();
    const key = randomUUID();
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: key });
    const [other] = await database.db
      .insert(runners)
      .values({ name: "desk", kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId })
      .returning({ id: runners.id });

    await expect(usage.redeem(owner, other!.id, "codex", { idempotency_key: key })).rejects.toThrow(/another computer or runtime/);
  });
});

describe("over HTTP", () => {
  it("lists only saved windows, never starts a runtime and retires a spent snapshot", async () => {
    const { usage, sent, clock, answer } = usageWith();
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
    await usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID() });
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

    const spent = await api.call<LimitResetResponse>(workspace.owner.token, "POST", `${base}/codex/limit-reset`, { body: { idempotency_key: randomUUID() } });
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
