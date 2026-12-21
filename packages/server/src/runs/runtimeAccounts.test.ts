import { RUNTIME_ACCOUNTS_FEATURE, type RuntimeAccountRequestFrame, type RuntimeAccountResultFrame, type ServerFrame } from "@pier/shared/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { ForbiddenError, InvalidRequestError, RunnerUnavailableError } from "../errors.ts";
import { createRuntimeAccounts } from "./runtimeAccounts.ts";

let database: Database;
let workspace: Workspace;
const person = (id: string, role: Actor["role"]): Actor => ({ id, kind: "human", handle: "someone", role });
const ACCOUNTS = [
  { id: "ada@example.com", email: "ada@example.com", active: true },
  { id: "bob@example.com · Keel", email: "bob@example.com", organization: "Keel", active: false },
];

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
});

/** Accounts whose daemon keeps what it is sent; the test answers for it. */
function accountsWith({ waitMs = 1_000, enabled = true } = {}) {
  const sent: RuntimeAccountRequestFrame[] = [];
  const switched: string[] = [];
  const moved: string[] = [];
  /** Set by a test while a limit reset is being spent on the computer. */
  const spending = { now: false };
  let finishSwitch: (() => void) | undefined;
  const accounts = createRuntimeAccounts({
    runtimeEnabled: () => enabled,
    db: database.db,
    send: (_runnerId, frame: ServerFrame) => {
      if (frame.type === "runtime:account_request") sent.push(frame);
      return true;
    },
    // Settles when the test says, as the orchestrator's queue would once the frames before it are handled.
    onSwitched: (runnerId, runtime) =>
      new Promise<void>((resolve) => {
        switched.push(`${runnerId}/${runtime}`);
        finishSwitch = resolve;
      }),
    onMoved: async (_runnerId, runtime) => {
      moved.push(runtime);
      // As dropping the old account's usage read does, before the owner is answered.
      await new Promise((resolve) => setImmediate(resolve));
      moved.push(`${runtime} dropped`);
    },
    resetBeingSpent: () => spending.now,
    waitMs,
  });
  accounts.ready(workspace.runnerId, [RUNTIME_ACCOUNTS_FEATURE]);
  const owner = person(workspace.ownerId, "owner");
  const reply = (frame: RuntimeAccountRequestFrame, outcome: RuntimeAccountResultFrame["outcome"], extra: Partial<RuntimeAccountResultFrame> = {}) =>
    accounts.answered(workspace.runnerId, { type: "runtime:account_result", request_id: frame.request_id, runtime: frame.runtime, outcome, accounts: ACCOUNTS, ...extra });
  const nextFrame = async (): Promise<RuntimeAccountRequestFrame> => {
    while (sent.length === 0) await new Promise((resolve) => setImmediate(resolve));
    return sent.shift() as RuntimeAccountRequestFrame;
  };
  return { accounts, owner, sent, switched, moved, spending, reply, nextFrame, finish: () => finishSwitch?.() };
}

describe("a computer's Claude accounts (T-649)", () => {
  it("never starts an account check or switch on a disabled runtime", async () => {
    const { accounts, owner, sent } = accountsWith({ enabled: false });
    await expect(accounts.list(owner, workspace.runnerId, "claude")).rejects.toThrow(/not taking work/);
    await expect(accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com" })).rejects.toThrow(/not taking work/);
    expect(sent).toEqual([]);
  });

  it("are listed and switched for the owner only, of the runtimes Pier switches only, on a daemon that understands it", async () => {
    const { accounts, owner } = accountsWith();
    await expect(accounts.list(person(workspace.ownerId, "member"), workspace.runnerId, "claude")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(accounts.list({ ...owner, kind: "agent" }, workspace.runnerId, "claude")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(accounts.switchTo(person(workspace.ownerId, "admin"), workspace.runnerId, "claude", { account: "bob@example.com" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(accounts.list(owner, workspace.runnerId, "antigravity")).rejects.toBeInstanceOf(InvalidRequestError);

    accounts.ready(workspace.runnerId, ["task_prs"]);
    await expect(accounts.list(owner, workspace.runnerId, "claude")).rejects.toThrow(/older than this server/);
    accounts.disconnected(workspace.runnerId);
    await expect(accounts.list(owner, workspace.runnerId, "claude")).rejects.toBeInstanceOf(RunnerUnavailableError);
  });

  it("lists what the daemon read, and says why when it read nothing", async () => {
    const { accounts, owner, reply, nextFrame } = accountsWith();
    const listing = accounts.list(owner, workspace.runnerId, "claude");
    const frame = await nextFrame();
    expect(frame).toMatchObject({ type: "runtime:account_request", runtime: "claude" });
    expect(frame.switch_to).toBeUndefined();
    reply(frame, "listed");
    expect(await listing).toEqual({ runner_id: workspace.runnerId, runtime: "claude", outcome: "listed", accounts: ACCOUNTS });

    const missing = accounts.list(owner, workspace.runnerId, "claude");
    reply(await nextFrame(), "unavailable", { accounts: undefined, reason: "magpie is not installed on this computer." });
    expect(await missing).toMatchObject({ outcome: "unavailable", accounts: [], message: "magpie is not installed on this computer." });
  });

  it("ends the old account's waits only after a switch the daemon checked, before it answers, and once", async () => {
    const { accounts, owner, reply, nextFrame, switched, finish } = accountsWith();
    const switching = accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com · Keel" });
    const frame = await nextFrame();
    expect(frame.switch_to).toBe("bob@example.com · Keel");
    await expect(accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com · Keel" })).rejects.toThrow(/already switching/);

    let answered = false;
    void switching.then(() => {
      answered = true;
    });
    reply(frame, "switched", { from: "ada@example.com" });
    // Queued at once, as the frame came, and told once the waits have ended.
    expect(switched).toEqual([`${workspace.runnerId}/claude`]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    finish();
    expect(await switching).toMatchObject({ outcome: "switched", message: expect.stringContaining("signed in to this account now") });

    // The daemon's answer again, after a reconnection: nothing more.
    reply(frame, "switched");
    expect(switched).toHaveLength(1);
  });

  it("changes nothing for the same account, a failure, an answer too late, or a list that says switched", async () => {
    const { accounts, owner, reply, nextFrame, switched } = accountsWith({ waitMs: 50 });
    for (const outcome of ["same", "failed", "unknown", "lapsed"] as const) {
      const asked = accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com · Keel" });
      reply(await nextFrame(), outcome, { reason: "Because." });
      expect((await asked).outcome).toBe(outcome);
    }
    const listing = accounts.list(owner, workspace.runnerId, "claude");
    reply(await nextFrame(), "switched");
    await listing;

    const slow = accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com · Keel" });
    const frame = await nextFrame();
    expect(await slow).toMatchObject({ outcome: "unknown", message: expect.stringContaining("did not answer in time") });
    reply(frame, "switched");
    expect(switched).toEqual([]);
  });

  it("waits for a switch across a reconnection, which the daemon answers again", async () => {
    const { accounts, owner, reply, nextFrame, switched, finish } = accountsWith();
    const switching = accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com · Keel" });
    const frame = await nextFrame();
    accounts.disconnected(workspace.runnerId);
    accounts.ready(workspace.runnerId, [RUNTIME_ACCOUNTS_FEATURE]);
    reply(frame, "switched");
    finish();
    expect((await switching).outcome).toBe("switched");
    expect(switched).toHaveLength(1);
  });

  it("says a switch in flight when the server stops has an unknown outcome, and sends nothing again (T-849)", async () => {
    const { accounts, owner, nextFrame, sent, switched } = accountsWith({ waitMs: 60_000 });
    const switching = accounts.switchTo(owner, workspace.runnerId, "claude", { account: "bob@example.com · Keel" });
    await nextFrame();
    const listing = accounts.list(owner, workspace.runnerId, "claude");
    await nextFrame();
    accounts.close();
    expect((await switching).outcome).toBe("unknown");
    expect((await listing).outcome).toBe("unavailable");
    expect(sent).toEqual([]);
    expect(switched).toEqual([]);
  });

  it("does the same for Codex, in Codex's name, and ends only Codex's waits (T-749)", async () => {
    const { accounts, owner, reply, nextFrame, switched, finish } = accountsWith();
    const listing = accounts.list(owner, workspace.runnerId, "codex");
    const listFrame = await nextFrame();
    expect(listFrame).toMatchObject({ type: "runtime:account_request", runtime: "codex" });
    reply(listFrame, "listed");
    expect(await listing).toMatchObject({ runtime: "codex", outcome: "listed", accounts: ACCOUNTS });

    const switching = accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" });
    reply(await nextFrame(), "switched", { from: "ada@example.com" });
    expect(switched).toEqual([`${workspace.runnerId}/codex`]);
    finish();
    expect(await switching).toMatchObject({ runtime: "codex", outcome: "switched", message: expect.stringMatching(/^Codex is signed in to this account now\. New Codex sessions/) });

    const again = accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" });
    reply(await nextFrame(), "same");
    expect((await again).message).toBe("Codex was already signed in to this account. Nothing changed.");
  });

  it("says to update a daemon that knows the frames but not the runtime (T-749)", async () => {
    const { accounts, owner, reply, nextFrame, switched } = accountsWith();
    const switching = accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" });
    reply(await nextFrame(), "unsupported", { accounts: undefined, reason: "Pier lists and switches the accounts of claude only." });
    expect(await switching).toMatchObject({ outcome: "unsupported", accounts: [], message: expect.stringMatching(/older than this server and cannot switch Codex accounts: update it/) });
    expect(switched).toEqual([]);
  });

  it("ignores an answer that names another runtime than was asked, and answers a list lost to a disconnection in its own runtime's name (T-749)", async () => {
    const { accounts, owner, reply, nextFrame, switched, moved, finish } = accountsWith();
    const switching = accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" });
    const frame = await nextFrame();
    accounts.answered(workspace.runnerId, { type: "runtime:account_result", request_id: frame.request_id, runtime: "claude", outcome: "switched", accounts: ACCOUNTS });
    accounts.answered("00000000-0000-4000-8000-000000000000", { type: "runtime:account_result", request_id: frame.request_id, runtime: "codex", outcome: "switched" });
    expect(switched).toEqual([]);
    expect(moved).toEqual([]);
    reply(frame, "switched");
    finish();
    expect((await switching).outcome).toBe("switched");
    expect(switched).toEqual([`${workspace.runnerId}/codex`]);

    const listing = accounts.list(owner, workspace.runnerId, "codex");
    await nextFrame();
    accounts.disconnected(workspace.runnerId);
    expect(await listing).toMatchObject({ runtime: "codex", outcome: "unavailable", message: expect.stringContaining("disconnected") });
  });

  it("keeps a switch and a limit reset of one runtime apart (T-749)", async () => {
    const { accounts, owner, reply, nextFrame, sent, moved, spending, finish } = accountsWith({ waitMs: 50 });
    spending.now = true;
    await expect(accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" })).rejects.toThrow(/A Codex limit reset is being spent/);
    expect(sent).toEqual([]);
    spending.now = false;

    expect(accounts.switching(workspace.runnerId, "codex")).toBe(false);
    // Told that the sign-in changed or may have, so that an attempt to spend a reset made before is not asked again.
    for (const [outcome, tells] of [["same", false], ["failed", false], ["lapsed", false], ["unknown", true], ["switched", true]] as const) {
      moved.length = 0;
      const asked = accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" });
      const frame = await nextFrame();
      expect(accounts.switching(workspace.runnerId, "codex")).toBe(true);
      expect(accounts.switching(workspace.runnerId, "claude")).toBe(false);
      reply(frame, outcome);
      expect(moved).toEqual(tells ? ["codex"] : []);
      finish();
      await asked;
      // The owner is answered only once the usage read of the account before is dropped.
      expect(moved).toEqual(tells ? ["codex", "codex dropped"] : []);
      expect(accounts.switching(workspace.runnerId, "codex")).toBe(false);
    }

    // A daemon that does not answer may have switched.
    moved.length = 0;
    expect((await accounts.switchTo(owner, workspace.runnerId, "codex", { account: "bob@example.com · Keel" })).outcome).toBe("unknown");
    expect(moved).toEqual(["codex", "codex dropped"]);
    moved.length = 0;
    expect((await accounts.list(owner, workspace.runnerId, "codex")).outcome).toBe("unavailable");
    expect(moved).toEqual([]);
  });
});
