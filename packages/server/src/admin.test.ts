import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { daemonFrameSchema } from "@pier/shared/core";
import { addToChannel, createAgent, createChannel, createRunner, moveAgent, recordRunnerMachine, recordRuntimeModels, serverCommand } from "./admin.ts";
import {
  DEFAULT_TASK_SLOTS,
  MAX_TASK_SLOTS,
  RUNTIME_CATALOG_LIMITS,
  type ApprovePairingResponse,
  type ChannelMembersResponse,
  type ManagedAgentsResponse,
  type PairingClaimResponse,
  type PairingStartResponse,
  type RunnerMachineFrame,
  type RunnerResponse,
  type RunnersResponse,
} from "@pier/shared/protocol";

import { claimPairing, MAX_OPEN_PAIRINGS, PAIRING_MINUTES, startPairing } from "./auth/runnerPairing.ts";
import { authenticateRunner, issueActorToken } from "./auth/tokens.ts";
import { bootstrapWorkspace, type BootstrapResult } from "./bootstrap.ts";
import type { Database, DbTx } from "./db/client.ts";
import { actors, conversations, runners, runs } from "./db/schema.ts";
import { createActor, createPgliteDatabase } from "./db/testing.ts";
import { InvalidRequestError } from "./errors.ts";
import { createApp } from "./http/app.ts";
import { apiClient } from "./http/testing.ts";

let database: Database;
let installed: BootstrapResult;
let api: ReturnType<typeof apiClient>;
beforeAll(async () => {
  database = await createPgliteDatabase();
  installed = await database.db.transaction((tx) =>
    bootstrapWorkspace(tx, { ownerHandle: "marlow", agentHandle: "scout", agentRuntime: "claude" }),
  );
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  [{ id: scoutActorId }] = (await database.db.select({ id: actors.id }).from(actors).where(eq(actors.handle, "scout"))) as [{ id: string }];
});
afterAll(async () => {
  await database.close();
});

let scoutActorId: string;
const scoutId = () => scoutActorId;
const inTx = <T>(work: (tx: DbTx) => Promise<T>) => database.db.transaction(work);
const agentRow = async (handle: string) => {
  const [row] = await database.db
    .select({ runtime: actors.runtime, model: actors.model, runner: runners.name })
    .from(actors)
    .leftJoin(runners, eq(runners.id, actors.defaultRunnerId))
    .where(eq(actors.handle, handle));
  return row;
};

/** The repositories listed on the computer `local`. */
const repositories = async () =>
  (await api.call<RunnersResponse>(owner(), "GET", "/api/runners")).body.runners.find((r) => r.name === "local")?.repositories;

// One database: the tests run in order and build on each other.
describe("adding agents and channels after bootstrap", () => {
  it("adds an agent on the only runner, in #general, where the owner can mention it", async () => {
    const agent = await inTx((tx) => createAgent(tx, serverCommand, { handle: "@ember", runtime: "codex", model: "gpt-6.2-sol" }));

    expect(agent).toEqual({ handle: "ember", runtime: "codex", model: "gpt-6.2-sol", runner: "local", channels: ["general"] });
    expect(await agentRow("ember")).toEqual({ runtime: "codex", model: "gpt-6.2-sol", runner: "local" });
    const sent = await api.send(installed.owner, "#general", "@ember hello");
    expect(sent.body.message.mentions).toHaveLength(1);
  });

  it("refuses an unknown runtime, a taken handle or a missing channel, and adds no one", async () => {
    await expect(inTx((tx) => createAgent(tx, serverCommand, { handle: "flint", runtime: "gemini" }))).rejects.toThrow(/claude, codex, antigravity/);
    await expect(inTx((tx) => createAgent(tx, serverCommand, { handle: "scout", runtime: "claude" }))).rejects.toThrow("@scout already exists.");
    // `@all` mentions everyone in a channel (T-402), so nobody can be called that.
    await expect(inTx((tx) => createAgent(tx, serverCommand, { handle: "@all", runtime: "claude" }))).rejects.toThrow(
      '"all" cannot be a handle: @all mentions everyone in a channel. Choose another.',
    );
    await expect(inTx((tx) => createAgent(tx, serverCommand, { handle: "flint", runtime: "claude", channels: ["nowhere"] }))).rejects.toThrow(
      "No channel named #nowhere.",
    );

    expect(await agentRow("flint")).toBeUndefined();
  });

  it("makes a private channel that the owner administers and only its members see", async () => {
    const channel = await inTx((tx) => createChannel(tx, serverCommand, { name: "#design", private: true, members: ["@ember", "marlow"] }));

    expect(channel).toEqual({ name: "design", private: true, members: ["marlow", "ember"] });
    const listed = (await api.channels(installed.owner)).body.channels.find((c) => c.name === "design");
    expect(listed).toMatchObject({ kind: "private", member: true });
    expect((await api.send(installed.owner, "#design", "@ember a private word")).body.message.mentions).toHaveLength(1);
    await expect(inTx((tx) => createChannel(tx, serverCommand, { name: "design", private: false, members: [] }))).rejects.toThrow(
      "#design already exists.",
    );
  });

  it("puts an agent in a channel once, and names who was there already", async () => {
    const first = await inTx((tx) => addToChannel(tx, serverCommand, { channel: "design", handles: ["@scout", "ember"] }));
    expect(first).toEqual({ channel: "design", added: ["scout"], alreadyIn: ["ember"] });

    await expect(inTx((tx) => addToChannel(tx, serverCommand, { channel: "design", handles: ["nobody"] }))).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
  });

  it("asks which runner once there is more than one, and puts an agent in the channels named", async () => {
    const [owner] = await database.db.select({ id: actors.id }).from(actors).where(eq(actors.handle, "marlow"));
    await database.db.insert(runners).values({ name: "studio", kind: "local_daemon", tokenHash: "not-a-real-hash", ownerActorId: owner!.id });

    await expect(inTx((tx) => createAgent(tx, serverCommand, { handle: "flint", runtime: "antigravity" }))).rejects.toThrow(/--runner: local, studio/);
    const agent = await inTx((tx) => createAgent(tx, serverCommand, { handle: "flint", runtime: "antigravity", runner: "studio", channels: ["design"] }));

    expect(agent).toMatchObject({ runner: "studio", channels: ["design"], model: undefined });
    expect(await agentRow("flint")).toEqual({ runtime: "antigravity", model: null, runner: "studio" });
  });

  it("adds a runner whose printed token its daemon connects with, owned by the owner", async () => {
    const runner = await inTx((tx) => createRunner(tx, serverCommand, { name: "mini" }));

    expect(runner.token).toMatch(/^pier_rnr_/);
    const runnerId = await authenticateRunner(database.db, `Bearer ${runner.token}`);
    const [row] = await database.db
      .select({ name: runners.name, owner: actors.handle })
      .from(runners)
      .innerJoin(actors, eq(actors.id, runners.ownerActorId))
      .where(eq(runners.id, runnerId!));
    expect(row).toEqual({ name: "mini", owner: "marlow" });
    await expect(inTx((tx) => createRunner(tx, serverCommand, { name: "mini" }))).rejects.toThrow('There is a runner named "mini" already.');
    await expect(inTx((tx) => createRunner(tx, serverCommand, { name: "Mac Mini" }))).rejects.toThrow(/not a valid runner name/);
  });

  it("moves an agent to another runner only once it is not at work, ending the Runs it has at rest", async () => {
    const [scout] = await database.db.select({ id: actors.id, runnerId: actors.defaultRunnerId }).from(actors).where(eq(actors.handle, "scout"));
    const [general] = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.name, "general"));
    const [run] = await database.db
      .insert(runs)
      .values({ agentId: scout!.id, targetConversationId: general!.id, runnerId: scout!.runnerId!, status: "running" })
      .returning({ id: runs.id });
    const statusOf = async () => (await database.db.select({ status: runs.status }).from(runs).where(eq(runs.id, run!.id)))[0]!.status;

    await expect(inTx((tx) => moveAgent(tx, serverCommand, { handle: "@scout", runner: "mini" }))).rejects.toThrow(`@scout is at work (Run ${run!.id})`);
    expect(await agentRow("scout")).toMatchObject({ runner: "local" });
    expect(await statusOf()).toBe("running");

    await database.db.update(runs).set({ status: "idle" }).where(eq(runs.id, run!.id));
    const moved = await inTx((tx) => moveAgent(tx, serverCommand, { handle: "@scout", runner: "mini" }));
    expect(moved).toMatchObject({ handle: "scout", from: "local", to: "mini" });
    expect(moved.ended).toEqual([expect.objectContaining({ id: run!.id, runnerId: scout!.runnerId })]);
    expect(await statusOf()).toBe("stopped");
    expect(await agentRow("scout")).toMatchObject({ runner: "mini" });

    await expect(inTx((tx) => moveAgent(tx, serverCommand, { handle: "scout", runner: "mini" }))).rejects.toThrow("@scout is on runner mini already.");
    await expect(inTx((tx) => moveAgent(tx, serverCommand, { handle: "scout", runner: "attic" }))).rejects.toThrow('There is no runner named "attic"');
    await expect(inTx((tx) => moveAgent(tx, serverCommand, { handle: "marlow", runner: "local" }))).rejects.toThrow("No agent is called @marlow.");
  });
});

const start = (machine: string) => api.call<PairingStartResponse>(undefined, "POST", "/pair/start", { body: { machine } });
const claim = (pairing: PairingStartResponse, secret = pairing.secret) =>
  api.call<PairingClaimResponse>(undefined, "POST", "/pair/claim", { body: { pairing_id: pairing.pairing_id, secret } });
const approve = (token: string, code: string, name: string) =>
  api.call<ApprovePairingResponse>(token, "POST", `/api/pairings/${encodeURIComponent(code)}/approve`, { body: { name } });
const owner = () => installed.owner.token;
const members = (response: { body: ChannelMembersResponse }) => response.body.members.map((m) => `${m.handle}:${m.role}`);

describe("adding a computer by pairing it from the web page", () => {

  it("gives the token, once, to the daemon that asked, after an owner enters its code", async () => {
    const pairing = (await start("Marlows-MacBook-Air.local")).body;
    expect(pairing.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect((await claim(pairing)).body).toEqual({ status: "waiting" });

    // Typed in lower case, without the dash.
    const typed = pairing.code.toLowerCase().replace("-", "");
    expect((await api.call(installed.owner.token, "GET", `/api/pairings/${typed}`)).body).toEqual({ machine: "Marlows-MacBook-Air.local" });
    const notOwner = await inTx((tx) => issueActorToken(tx, scoutId()));
    expect((await approve(notOwner, typed, "air")).status).toBe(403);
    expect((await approve(installed.owner.token, "ZZZZ-ZZZZ", "air")).error?.code).toBe("PAIRING_NOT_FOUND");
    expect((await approve(installed.owner.token, typed, "air")).body).toEqual({ machine: "Marlows-MacBook-Air.local", runner: "air" });
    expect((await approve(installed.owner.token, typed, "air2")).error?.code).toBe("PAIRING_NOT_FOUND");

    expect((await claim(pairing, "not-the-secret")).error?.code).toBe("PAIRING_NOT_FOUND");
    const claimed = (await claim(pairing)).body;
    if (claimed.status !== "approved") throw new Error("Expected the pairing to be approved");
    expect(claimed.runner_name).toBe("air");
    const runnerId = await authenticateRunner(database.db, `Bearer ${claimed.runner_token}`);
    const [runner] = await database.db
      .select({ name: runners.name, owner: actors.handle })
      .from(runners)
      .innerJoin(actors, eq(actors.id, runners.ownerActorId))
      .where(eq(runners.id, runnerId!));
    expect(runner).toEqual({ name: "air", owner: "marlow" });
    expect((await claim(pairing)).error?.code).toBe("PAIRING_NOT_FOUND");
  });

  it("forgets a code after ten minutes", async () => {
    const tenMinutesAgo = new Date(Date.now() - (PAIRING_MINUTES * 60_000 + 1_000));
    const old = await startPairing(database.db, "old-laptop", tenMinutesAgo);
    expect(await claimPairing(database.db, { pairingId: old!.pairing_id, secret: old!.secret })).toBeUndefined();
    expect((await approve(installed.owner.token, old!.code, "old")).error?.code).toBe("PAIRING_NOT_FOUND");
  });

  it("lets only so many computers wait at once", async () => {
    const answers = [];
    for (let i = 0; i <= MAX_OPEN_PAIRINGS; i += 1) answers.push(await start(`machine-${i}`));
    expect(answers.filter((answer) => answer.status === 201).length).toBeLessThanOrEqual(MAX_OPEN_PAIRINGS);
    expect(answers.at(-1)?.error?.code).toBe("TOO_MANY_ATTEMPTS");
  });
});

const reefNow = (response: { body: ManagedAgentsResponse }) => response.body.agents.find((a) => a.handle === "reef");

describe("managing computers, agents and channels from the web page", () => {

  it("lists the computers, which are online, and who works on each", async () => {
    const [local] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "local"));
    const online = apiClient(createApp({ db: database.db, isDraining: () => false, isRunnerOnline: (id) => id === local!.id }));

    const listed = (await online.call<RunnersResponse>(owner(), "GET", "/api/runners")).body.runners;
    expect(listed.map((r) => [r.name, r.online, r.agents, r.task_slots])).toEqual([
      ["local", true, ["ember"], DEFAULT_TASK_SLOTS],
      ["studio", false, ["flint"], DEFAULT_TASK_SLOTS],
      ["mini", false, ["scout"], DEFAULT_TASK_SLOTS],
      ["air", false, [], DEFAULT_TASK_SLOTS],
    ]);
    expect(listed.find((r) => r.name === "air")?.connected_at).toBeNull();
    expect(listed.find((r) => r.name === "local")?.runtimes).toBeNull();

    // What its daemon later says its runtimes offer is listed with it.
    const offered = {
      codex: { status: "ok", models: [{ id: "gpt-6.2-sol", effort_levels: ["low", "medium", "high"], default_effort: "medium", default: true }] },
      claude: { status: "unavailable", reason: "It is not logged in on this computer." },
    } as const;
    await recordRuntimeModels(database.db, local!.id, offered);
    const again = (await online.call<RunnersResponse>(owner(), "GET", "/api/runners")).body.runners;
    expect(again.find((r) => r.name === "local")?.runtimes).toEqual(offered);
    const notOwner = await inTx((tx) => issueActorToken(tx, scoutId()));
    expect((await online.call(notOwner, "GET", "/api/runners")).status).toBe(403);
  });

  it("keeps each computer's latest memory and disk, a failed reading leaving the last good one with its time", async () => {
    const [local] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "local"));
    const offline = apiClient(createApp({ db: database.db, isDraining: () => false, isRunnerOnline: () => false }));
    const machineOf = async (name: string) =>
      (await offline.call<RunnersResponse>(owner(), "GET", "/api/runners")).body.runners.find((r) => r.name === name)?.machine;
    // A daemon too old to report them.
    expect(await machineOf("local")).toEqual({ memory: null, disk: null });

    const memory = { total: 16 * 1024 ** 3, available: 7 * 1024 ** 3 };
    const disk = { path: "~/.pier", total: 500e9, used: 200e9, free: 300e9 };
    // A device can arrive even if both resource readings failed. An omitted device keeps the last one.
    await recordRunnerMachine(database.db, local!.id, { type: "runner:machine", device: "mac_mini", memory: null, disk: null });
    expect(await machineOf("local")).toEqual({ device: "mac_mini", memory: null, disk: null });
    // The next report has an unfamiliar device. The disk alone succeeds a minute later.
    const next = daemonFrameSchema.parse({ type: "runner:machine", device: "future", memory, disk });
    if (next.type !== "runner:machine") throw new Error("Expected a machine report.");
    await recordRunnerMachine(database.db, local!.id, next, new Date("2026-12-10T10:00:00.000Z"));
    await recordRunnerMachine(database.db, local!.id, { type: "runner:machine", memory: null, disk: { ...disk, used: 201e9, free: 299e9 } }, new Date("2026-12-10T10:01:00.000Z"));
    await recordRunnerMachine(database.db, local!.id, { type: "runner:machine", memory: null, disk: null }, new Date("2026-12-10T10:02:00.000Z"));

    // Read back from the database, as after the server restarts while the computer is offline.
    expect(await machineOf("local")).toEqual({
      device: "mac_mini",
      memory: { ...memory, read_at: "2026-12-10T10:00:00.000Z" },
      disk: { ...disk, used: 201e9, free: 299e9, read_at: "2026-12-10T10:01:00.000Z" },
    });
    await recordRunnerMachine(database.db, local!.id, { type: "runner:machine", device: null, memory: null, disk: null });
    expect(await machineOf("local")).toMatchObject({ device: null, memory, disk: { used: 201e9 } });
    expect(await machineOf("studio")).toEqual({ memory: null, disk: null });
  });

  it("lists the repositories a Task can start in on each computer as its daemon last said, and none when it no longer says", async () => {
    const [local] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "local"));
    const says = (named: Partial<RunnerMachineFrame>) => recordRunnerMachine(database.db, local!.id, { type: "runner:machine", memory: null, disk: null, ...named });
    expect(await repositories()).toBeNull();
    await says({ repositories: ["pier", "webapp"] });
    expect(await repositories()).toEqual(["pier", "webapp"]);
    // Taken off the list.
    await says({ repositories: [] });
    expect(await repositories()).toEqual([]);
    // A daemon from before there was such a list was installed again.
    await says({});
    expect(await repositories()).toBeNull();
  });

  it("opens a computer to other computers' agents for the owner alone, and changes nothing else with it", async () => {
    const [local] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "local"));
    const patch = (token: string, body: Record<string, unknown>) => api.call<RunnerResponse>(token, "PATCH", `/api/runners/${local!.id}`, { body });
    const now = async () => (await api.call<RunnersResponse>(owner(), "GET", "/api/runners")).body.runners.map(({ name, open }) => [name, open]);
    expect((await now()).filter(([, open]) => open !== false)).toEqual([]);

    const { status, body } = await patch(owner(), { open: true });
    expect([status, body.runner.open]).toEqual([200, true]);
    expect((await now()).filter(([, open]) => open === true)).toEqual([["local", true]]);
    expect((await patch(owner(), { task_slots: 3 })).body.runner).toMatchObject({ open: true, task_slots: 3 });
    expect((await patch(owner(), { open: false })).body.runner).toMatchObject({ open: false, task_slots: 3 });

    const admin = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin", defaultRunnerId: local!.id }));
    expect((await patch(admin.token, { open: true })).status).toBe(403);
    expect((await patch(owner(), { open: "yes" })).status).toBe(400);
  });

  it("adds an agent, changes its model, and moves it to another computer", async () => {
    const created = await api.call(owner(), "POST", "/api/agents", { body: { handle: "@reef", runtime: "codex", runner: "air", channels: ["#design"] } });
    expect(created.status).toBe(201);

    const changed = await api.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", {
      body: { model: "gpt-6.2-sol", effort: "high", runner: "local" },
    });
    const [{ id: localId }] = (await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "local"))) as [{ id: string }];
    expect(changed.body.agents.find((a) => a.handle === "reef")).toEqual({
      handle: "reef",
      runtime: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      runner_name: "local",
      runner_id: localId,
      role: "member",
      channels: ["design"],
      archived_at: null,
    });
    // Another tab can switch runtime even after the page has checked it. Refuse the whole save under the row lock.
    const stale = await api.call(owner(), "PATCH", "/api/agents/reef", {
      body: { model: "claude-opus-5-5", if_runtime: "claude", runner: "air", role: "admin" },
    });
    expect(stale.error?.message).toContain("runtime changed");
    const after = await api.call<ManagedAgentsResponse>(owner(), "GET", "/api/agents");
    expect(after.body.agents.find((a) => a.handle === "reef")).toEqual(changed.body.agents.find((a) => a.handle === "reef"));

    // Each is changed on its own: clearing the model leaves the effort as it was.
    const cleared = await api.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { model: null, if_runtime: "codex" } });
    expect(cleared.body.agents.find((a) => a.handle === "reef")).toMatchObject({ model: null, effort: "high" });
    const both = await api.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { effort: null } });
    expect(both.body.agents.find((a) => a.handle === "reef")).toMatchObject({ model: null, effort: null });

    // Any model a computer may offer can be saved: as long as the longest id it lists.
    const longest = "m".repeat(RUNTIME_CATALOG_LIMITS.id);
    const long = await api.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { model: longest } });
    expect(long.body.agents.find((a) => a.handle === "reef")?.model).toBe(longest);
    await api.call(owner(), "PATCH", "/api/agents/reef", { body: { model: null } });

    const refused = await api.call(owner(), "POST", "/api/agents", { body: { handle: "reef", runtime: "codex" } });
    expect(refused.error?.code).toBe("INVALID_REQUEST");
    expect((await api.call(owner(), "PATCH", "/api/agents/marlow", { body: { model: "x" } })).error?.message).toBe("No agent is called @marlow.");
  });

  it("ends the Run an agent has at rest when the page moves it, and has its daemon stop it", async () => {
    const [reef] = await database.db.select({ id: actors.id, runnerId: actors.defaultRunnerId }).from(actors).where(eq(actors.handle, "reef"));
    const [general] = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.name, "general"));
    const [run] = await database.db
      .insert(runs)
      .values({ agentId: reef!.id, targetConversationId: general!.id, runnerId: reef!.runnerId!, status: "idle" })
      .returning({ id: runs.id });
    const ended: { id: string; runnerId: string }[] = [];
    const page = apiClient(createApp({ db: database.db, isDraining: () => false, onRunEnded: (r) => ended.push({ id: r.id, runnerId: r.runnerId }) }));

    const moved = await page.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { runner: "air" } });
    expect(moved.body.agents.find((a) => a.handle === "reef")?.runner_name).toBe("air");
    expect(ended).toEqual([{ id: run!.id, runnerId: reef!.runnerId }]);
    const [row] = await database.db.select({ status: runs.status }).from(runs).where(eq(runs.id, run!.id));
    expect(row?.status).toBe("stopped");
  });

  it("switches an agent to another runtime once it is not at work, ending its Runs at rest and leaving its past Runs to the old one (T-217)", async () => {
    await api.call(owner(), "PATCH", "/api/agents/reef", { body: { model: "gpt-6.2-sol", effort: "high" } });
    const [reef] = await database.db.select({ id: actors.id, runnerId: actors.defaultRunnerId }).from(actors).where(eq(actors.handle, "reef"));
    const [general] = await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.name, "general"));
    const [run] = await database.db
      .insert(runs)
      .values({ agentId: reef!.id, targetConversationId: general!.id, runnerId: reef!.runnerId!, status: "running", runtime: "codex" })
      .returning({ id: runs.id });
    const ended: string[] = [];
    const page = apiClient(createApp({ db: database.db, isDraining: () => false, onRunEnded: (r) => ended.push(r.id) }));
    const runRow = async () => (await database.db.select({ status: runs.status, runtime: runs.runtime }).from(runs).where(eq(runs.id, run!.id)))[0];

    const atWork = await page.call(owner(), "PATCH", "/api/agents/reef", { body: { runtime: "kimi" } });
    expect(atWork.error?.message).toBe(`@reef is at work (Run ${run!.id}). Wait for it to finish, or stop it with pier runs stop, then switch its runtime.`);
    expect(await agentRow("reef")).toMatchObject({ runtime: "codex", model: "gpt-6.2-sol" });

    await database.db.update(runs).set({ status: "idle" }).where(eq(runs.id, run!.id));
    // The old runtime's model and effort do not carry over: the ones given with the switch, or none.
    const switched = await page.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { runtime: "kimi", model: "kimi-k3" } });
    expect(reefNow(switched)).toMatchObject({ runtime: "kimi", model: "kimi-k3", effort: null });
    expect(ended).toEqual([run!.id]);
    expect(await runRow()).toEqual({ status: "stopped", runtime: "codex" });

    // The runtime it has already: only what else is given changes, and no Run ends.
    const [again] = await database.db
      .insert(runs)
      .values({ agentId: reef!.id, targetConversationId: general!.id, runnerId: reef!.runnerId!, status: "idle", runtime: "kimi" })
      .returning({ id: runs.id });
    const same = await page.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { runtime: "kimi", effort: "high" } });
    expect(reefNow(same)).toMatchObject({ runtime: "kimi", model: "kimi-k3", effort: "high" });
    expect(ended).toEqual([run!.id]);
    await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, again!.id));

    const toDsh = await page.call<ManagedAgentsResponse>(owner(), "PATCH", "/api/agents/reef", { body: { runtime: "dsh" } });
    expect(reefNow(toDsh)).toMatchObject({ runtime: "dsh", model: null, effort: null });
    expect((await page.call(owner(), "PATCH", "/api/agents/reef", { body: { runtime: "gemini" } })).error?.code).toBe("INVALID_REQUEST");
    const notOwner = await inTx((tx) => issueActorToken(tx, scoutId()));
    expect((await page.call(notOwner, "PATCH", "/api/agents/reef", { body: { runtime: "claude" } })).status).toBe(403);
    await page.call(owner(), "PATCH", "/api/agents/reef", { body: { runtime: "codex" } });
  });

  it("makes a channel, and puts people and agents in it and takes them out", async () => {
    const made = await api.call(owner(), "POST", "/api/channels", { body: { name: "ops", private: false, members: ["@reef"] } });
    expect(made.status).toBe(201);
    expect(members(await api.call(owner(), "GET", "/api/channels/ops/members"))).toEqual(["marlow:admin", "reef:member"]);

    expect(members(await api.call(owner(), "POST", "/api/channels/ops/members", { body: { handles: ["scout"] } }))).toEqual([
      "marlow:admin",
      "reef:member",
      "scout:member",
    ]);
    expect(members(await api.call(owner(), "DELETE", "/api/channels/ops/members/reef"))).toEqual(["marlow:admin", "scout:member"]);
    expect((await api.call(owner(), "DELETE", "/api/channels/ops/members/reef")).error?.message).toBe("@reef is not in #ops.");
    expect((await api.call(owner(), "GET", "/api/channels/nowhere/members")).error?.code).toBe("INVALID_REQUEST");
  });

  it("merges or clears just the owner's idle timer on one computer", async () => {
    const [local] = await database.db.select().from(runners).where(eq(runners.name, "local"));
    const path = `/api/runners/${local!.id}`;
    const page = apiClient(createApp({ db: database.db, isDraining: () => false }));
    const patch = (body: unknown) => page.call<RunnerResponse>(owner(), "PATCH", path, { body });
    await database.db.update(runners).set({ config: { note: "keep-me" } }).where(eq(runners.id, local!.id));
    for (const idle_stop_minutes of [-1, 1.5, 10081, "15", false]) {
      expect((await patch({ idle_stop_minutes })).error?.code).toBe("INVALID_REQUEST");
    }
    const agent = await inTx((tx) => issueActorToken(tx, scoutId()));
    expect((await page.call(agent, "PATCH", path, { body: { idle_stop_minutes: 0 } })).status).toBe(403);
    expect((await patch({ idle_stop_minutes: 10080, task_slots: 7 })).body.runner).toMatchObject({ idle_stop_minutes: 10080, task_slots: 7 });
    expect((await patch({ idle_stop_minutes: 0 })).body.runner.idle_stop_minutes).toBe(0);
    expect((await patch({ task_slots: 3 })).body.runner.idle_stop_minutes).toBe(0);
    expect((await patch({ idle_stop_minutes: null })).body.runner.idle_stop_minutes).toBeNull();
    const [stored] = await database.db.select().from(runners).where(eq(runners.id, local!.id));
    expect(stored?.config).toEqual({ note: "keep-me", task_slots: 3 });
  });

  it("changes a computer's task_slots, preserving other config keys and refusing bad values or non-owners (T-76)", async () => {
    const [local] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "local"));
    await database.db.update(runners).set({ config: { note: "keep-me" } }).where(eq(runners.id, local!.id));
    let runnerChanges = 0;
    const page = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        onRunnerChanged: () => {
          runnerChanges += 1;
        },
      }),
    );

    const zero = await page.call<RunnerResponse>(owner(), "PATCH", `/api/runners/${local!.id}`, { body: { task_slots: 0 } });
    expect(zero.status).toBe(200);
    expect(zero.body.runner).toMatchObject({ id: local!.id, name: "local", task_slots: 0 });
    expect(runnerChanges).toBe(1);

    const raised = await page.call<RunnerResponse>(owner(), "PATCH", `/api/runners/${local!.id}`, { body: { task_slots: 8 } });
    expect(raised.body.runner.task_slots).toBe(8);
    expect(runnerChanges).toBe(2);

    const [stored] = await database.db.select({ config: runners.config }).from(runners).where(eq(runners.id, local!.id));
    expect(stored?.config).toEqual({ note: "keep-me", task_slots: 8 });

    expect((await page.call(owner(), "PATCH", `/api/runners/${local!.id}`, { body: { task_slots: -1 } })).error?.code).toBe("INVALID_REQUEST");
    expect((await page.call(owner(), "PATCH", `/api/runners/${local!.id}`, { body: { task_slots: 2.5 } })).error?.code).toBe("INVALID_REQUEST");
    expect((await page.call(owner(), "PATCH", `/api/runners/${local!.id}`, { body: { task_slots: MAX_TASK_SLOTS + 1 } })).error?.code).toBe("INVALID_REQUEST");
    expect((await page.call(owner(), "PATCH", "/api/runners/not-a-uuid", { body: { task_slots: 2 } })).status).toBe(404);
    expect((await page.call(owner(), "PATCH", "/api/runners/00000000-0000-4000-8000-000000000000", { body: { task_slots: 2 } })).status).toBe(404);

    const notOwner = await inTx((tx) => issueActorToken(tx, scoutId()));
    expect((await page.call(notOwner, "PATCH", `/api/runners/${local!.id}`, { body: { task_slots: 2 } })).status).toBe(403);
  });

  it("renames a computer by id: the new name shows at once, the old one is free, and only an owner may (T-162)", async () => {
    const north = await inTx((tx) => createRunner(tx, serverCommand, { name: "north" }));
    await inTx((tx) => createRunner(tx, serverCommand, { name: "south" }));
    await inTx((tx) => createAgent(tx, serverCommand, { handle: "drift", runtime: "claude", runner: "north", channels: [] }));
    let runnerChanges = 0;
    const page = apiClient(createApp({ db: database.db, isDraining: () => false, onRunnerChanged: () => (runnerChanges += 1) }));
    const rename = (token: string, body: unknown, id: string = north.id) => page.call<RunnerResponse>(token, "PATCH", `/api/runners/${id}`, { body });

    const renamed = await rename(owner(), { name: "east" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.runner).toMatchObject({ id: north.id, name: "east", agents: ["drift"] });
    expect(runnerChanges).toBe(1);
    const agents = await page.call<ManagedAgentsResponse>(owner(), "GET", "/api/agents");
    expect(agents.body.agents.find((agent) => agent.handle === "drift")?.runner_name).toBe("east");
    expect((await agentRow("drift"))?.runner).toBe("east");

    // Its old name is free at once; a name another computer has is not.
    const other = await inTx((tx) => createRunner(tx, serverCommand, { name: "north" }));
    expect((await rename(owner(), { name: "north" })).error?.message).toBe('There is a runner named "north" already.');
    expect((await rename(owner(), { name: "east" })).error?.message).toBe("The computer is called east already.");
    expect((await rename(owner(), { name: "Big Mac" })).error?.code).toBe("INVALID_REQUEST");
    expect((await rename(owner(), {})).error?.code).toBe("INVALID_REQUEST");
    expect((await rename(owner(), { name: "x".repeat(33) })).error?.code).toBe("INVALID_REQUEST");
    expect((await rename(owner(), { name: "nowhere" }, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect(runnerChanges).toBe(1);

    // A name and Task slots together; the same name with new slots changes only the slots.
    const both = await rename(owner(), { name: "@west", task_slots: 3 });
    expect(both.body.runner).toMatchObject({ name: "west", task_slots: 3 });
    expect((await rename(owner(), { name: "west", task_slots: 4 })).body.runner).toMatchObject({ name: "west", task_slots: 4 });

    // Only an owner: neither a member agent nor an admin agent.
    const member = await inTx((tx) => issueActorToken(tx, scoutId()));
    expect((await rename(member, { name: "attic" })).status).toBe(403);
    await database.db.update(actors).set({ role: "admin" }).where(eq(actors.handle, "drift"));
    const [drift] = await database.db.select({ id: actors.id }).from(actors).where(eq(actors.handle, "drift"));
    const admin = await inTx((tx) => issueActorToken(tx, drift!.id));
    expect((await rename(admin, { name: "attic" })).status).toBe(403);
    await database.db.update(actors).set({ role: "member" }).where(eq(actors.handle, "drift"));
    const [stored] = await database.db.select({ name: runners.name }).from(runners).where(eq(runners.id, north.id));
    expect(stored?.name).toBe("west");
    expect(other.name).toBe("north");
  });

  it("moves an agent as approved to the runner by id, though it was renamed and another took its old name (T-162)", async () => {
    const [from] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "west"));
    const [to] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "south"));
    const [third] = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, "north"));
    // Asked as "move @drift to south"; before the approval south is renamed, and another runner takes the name south.
    await database.db.update(runners).set({ name: "harbor" }).where(eq(runners.id, to!.id));
    await database.db.update(runners).set({ name: "south" }).where(eq(runners.id, third!.id));

    const moved = await inTx((tx) =>
      moveAgent(tx, serverCommand, { handle: "drift", runner: "south", approved: { from: from!.id, to: to!.id, runs: [] } }),
    );
    expect(moved).toMatchObject({ handle: "drift", from: "west", to: "harbor" });
    const [placed] = await database.db.select({ runnerId: actors.defaultRunnerId }).from(actors).where(eq(actors.handle, "drift"));
    expect(placed?.runnerId).toBe(to!.id);

    await expect(
      inTx((tx) => moveAgent(tx, serverCommand, { handle: "drift", runner: "south", approved: { from: from!.id, to: to!.id, runs: [] } })),
    ).rejects.toThrow("@drift is on runner harbor already.");
  });
});
