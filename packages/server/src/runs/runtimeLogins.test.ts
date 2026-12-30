import { randomUUID } from "node:crypto";

import { RUNTIME_LOGIN_FEATURE, type RuntimeLoginFrame, type RuntimeLoginRequestFrame, type RuntimeUsageDto, type ServerFrame } from "@pier/shared/protocol";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { credentialLimits } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { ForbiddenError, InvalidRequestError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { clearLimit, credentialKeyOf } from "./credentialLimits.ts";
import { createRuntimeLogins } from "./runtimeLogins.ts";
import { createRuntimeUsage } from "./runtimeUsage.ts";

let database: Database;
let workspace: Workspace;
const person = (id: string, role: Actor["role"]): Actor => ({ id, kind: "human", handle: "someone", role });
const LINK = "https://auth.openai.com/codex/device";
const CODE = "WXYZ-12345";
const MINUTE = 60_000;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The account Codex is on there waits for a limit, as one that hit it leaves (`credential_limits`). */
const limitHit = async (): Promise<void> => {
  const credentialKey = credentialKeyOf(workspace.runnerId, "codex");
  await database.db.delete(credentialLimits).where(eq(credentialLimits.credentialKey, credentialKey));
  await database.db.insert(credentialLimits).values({
    credentialKey, runnerId: workspace.runnerId, runtime: "codex", failure: "quota", reason: "usage limit reached",
    resetReported: true, limitedUntil: new Date(Date.now() + 60 * MINUTE), strikes: 1, since: new Date(),
  });
};
const waits = async (): Promise<boolean> =>
  (await database.db.select().from(credentialLimits).where(eq(credentialLimits.credentialKey, credentialKeyOf(workspace.runnerId, "codex")))).length > 0;

/** A server's sign-ins, whose daemon keeps what it is sent; the test answers for it. */
function serverWith({ codeWaitMs = 5_000, cancelWaitMs = 5_000, enabled = true } = {}) {
  const sent: RuntimeLoginRequestFrame[] = [];
  const moved: string[] = [];
  /** What else is under way on the computer, as the test sets it. */
  const busy = { spending: false, gone: false };
  const clock = { now: Date.now() };
  /** The orchestrator's queue; a test puts something at its end to hold what comes after. */
  const queue = { end: Promise.resolve() };
  const logins = createRuntimeLogins({
    db: database.db,
    runtimeEnabled: () => enabled,
    send: (_runnerId, frame: ServerFrame) => {
      if (busy.gone) return false;
      if (frame.type === "runtime:login_request") sent.push(frame);
      return true;
    },
    // As the orchestrator's `accountSwitched` does, in its queue.
    onSwitched: (runnerId, runtime) => (queue.end = queue.end.then(async () => void (await database.db.transaction((tx) => clearLimit(tx, credentialKeyOf(runnerId, runtime)))))),
    onMoved: async (_runnerId, runtime) => void moved.push(runtime),
    resetBeingSpent: () => busy.spending,
    now: () => clock.now,
    timing: { codeWaitMs, cancelWaitMs, endWaitMs: 2 * MINUTE },
  });
  logins.ready(workspace.runnerId, [RUNTIME_LOGIN_FEATURE]);
  const owner = person(workspace.ownerId, "owner");
  const says = (login_id: string, status: RuntimeLoginFrame["status"], extra: Partial<RuntimeLoginFrame> = {}): void =>
    logins.reported(workspace.runnerId, { type: "runtime:login", login_id, runtime: "codex", status, ...extra });
  const gives = (login_id: string, extra: Partial<RuntimeLoginFrame> = {}): void =>
    says(login_id, "waiting", { verification_url: LINK, user_code: CODE, expires_in_ms: 15 * MINUTE, ...extra });
  const asked = (count: number): Promise<RuntimeLoginRequestFrame> => vi.waitFor(() => (expect(sent.length).toBe(count), sent[count - 1]!));
  const read = async () => (await logins.read(owner, workspace.runnerId, "codex")).login;
  return {
    logins,
    owner,
    sent,
    moved,
    busy,
    clock,
    queue,
    says,
    gives,
    asked,
    read,
    start: () => logins.start(owner, workspace.runnerId, "codex"),
    cancel: (id: string) => logins.cancel(owner, workspace.runnerId, "codex", id),
    /** Starts one whose code the owner sees, and names it. */
    async waiting(): Promise<string> {
      const count = sent.length;
      const started = logins.start(owner, workspace.runnerId, "codex");
      const { login_id } = await asked(count + 1);
      gives(login_id);
      expect((await started).login).toMatchObject({ id: login_id, status: "waiting" });
      return login_id;
    },
    ended: (status: string) => vi.waitFor(async () => expect(await read()).toMatchObject({ status })),
  };
}

describe("signing a computer's Codex in by a code (T-2265)", () => {
  it("is the owner's only, to start, to see and to cancel", async () => {
    const { logins, owner, waiting, sent } = serverWith();
    const id = await waiting();
    const others: Actor[] = [person(workspace.ownerId, "member"), person(workspace.ownerId, "admin"), { ...owner, kind: "agent" }];
    for (const actor of others) {
      await expect(logins.start(actor, workspace.runnerId, "codex")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(logins.read(actor, workspace.runnerId, "codex")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(logins.cancel(actor, workspace.runnerId, "codex", id)).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect(sent).toHaveLength(1);
  });

  it("needs a computer that is there, with a daemon that understands it, and a runtime Pier signs in that takes work", async () => {
    const { logins, owner, start, sent, read, busy } = serverWith();
    await expect(logins.start(owner, workspace.runnerId, "claude")).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(logins.start(owner, "no-such", "codex")).rejects.toBeInstanceOf(RunnerNotFoundError);
    logins.ready(workspace.runnerId, ["runtime_accounts"]);
    await expect(start()).rejects.toThrow(/older than this server.*update it/);
    logins.disconnected(workspace.runnerId);
    await expect(start()).rejects.toBeInstanceOf(RunnerUnavailableError);
    logins.ready(workspace.runnerId, [RUNTIME_LOGIN_FEATURE]);
    busy.gone = true;
    await expect(start()).rejects.toThrow(/not connected/);
    expect([sent, await read()]).toEqual([[], null]);
    await expect(serverWith({ enabled: false }).start()).rejects.toThrow(/not taking work/);
  });

  it("answers with the link, the code and when it expires, and to a second page with the same", async () => {
    const { start, asked, gives, clock, sent, read } = serverWith();
    const pages = [start(), start()];
    const { login_id, ...frame } = await asked(1);
    expect(frame).toEqual({ type: "runtime:login_request", runtime: "codex", action: "start" });
    expect(await read()).toBeNull();
    gives(login_id, { note: "Allow it in your settings first." });
    const expected = {
      runner_id: workspace.runnerId,
      runtime: "codex",
      login: { id: login_id, status: "waiting", verification_url: LINK, user_code: CODE, expires_at: new Date(clock.now + 15 * MINUTE).toISOString(), note: "Allow it in your settings first." },
    };
    expect(await Promise.all(pages)).toEqual([expected, expected]);
    expect(await start()).toEqual(expected);
    expect(sent).toHaveLength(1);
    expect(await read()).toEqual(expected.login);
  });

  it("says why there is no code, and changes nothing then", async () => {
    await limitHit();
    const { start, asked, says, moved } = serverWith();
    const started = start();
    says((await asked(1)).login_id, "failed", { reason: "It is not installed on this computer." });
    expect((await started).login).toMatchObject({ status: "failed", message: "It is not installed on this computer." });

    const quiet = serverWith({ codeWaitMs: 30 });
    expect((await quiet.start()).login).toMatchObject({ status: "failed", message: expect.stringContaining("did not give a code in time") });
    // One that comes after nobody waits for it is called off, not shown.
    const id = quiet.sent[0]!.login_id;
    quiet.gives(id);
    expect(quiet.sent.map(({ action }) => action)).toEqual(["start", "cancel", "cancel"]);
    expect(await quiet.read()).toMatchObject({ status: "failed" });
    expect([moved, quiet.moved, await waits()]).toEqual([[], [], true]);
  });

  it("shows no link that is not the vendor's, and calls the sign-in off", async () => {
    for (const verification_url of ["https://auth.openai.com.example.net/codex/device", "http://auth.openai.com/codex/device", LINK.replace("//", "//ada@"), "javascript:alert(1)"]) {
      const { start, asked, gives, sent } = serverWith();
      const started = start();
      gives((await asked(1)).login_id, { verification_url });
      const { login } = await started;
      expect(login).toMatchObject({ status: "failed", message: expect.stringContaining("not Codex's sign-in page") });
      expect(JSON.stringify(login)).not.toContain(CODE);
      expect(sent.at(-1)).toMatchObject({ action: "cancel" });
    }
  });

  it("writes neither the link nor the code to the log", async () => {
    const said = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const { waiting, says, ended } = serverWith();
    says(await waiting(), "signed_in");
    await ended("signed_in");
    const log = JSON.stringify(said.flatMap((each) => each.mock.calls));
    expect(log).not.toContain(CODE);
    expect(log).not.toContain(LINK);
  });
});

describe("the wait for a limit that the account before left (T-2265)", () => {
  beforeEach(limitHit);

  it("ends with the first report that the sign-in went through, before the owner is told", async () => {
    const { waiting, says, ended, moved, logins, read, queue } = serverWith();
    const id = await waiting();
    const before = Promise.withResolvers<void>();
    queue.end = before.promise;
    says(id, "signed_in", { email: "bob@example.com", plan: "plus" });
    // Not said while the page could still read the old account's wait.
    expect([(await read())?.status, logins.underWay(workspace.runnerId, "codex")]).toEqual(["waiting", true]);
    expect(await waits()).toBe(true);
    before.resolve();
    await ended("signed_in");
    expect(await read()).toEqual({ id, status: "signed_in", email: "bob@example.com", plan: "plus" });
    expect([await waits(), moved, logins.underWay(workspace.runnerId, "codex")]).toEqual([false, ["codex"], false]);
  });

  it("is the new account's by the time the report comes again after a lost connection, and stays", async () => {
    const { waiting, says, ended, logins, moved, queue } = serverWith();
    const id = await waiting();
    says(id, "signed_in");
    await ended("signed_in");
    await limitHit();
    logins.disconnected(workspace.runnerId);
    logins.ready(workspace.runnerId, [RUNTIME_LOGIN_FEATURE]);
    says(id, "signed_in");
    await queue.end;
    expect([await waits(), moved]).toEqual([true, ["codex"]]);
  });

  it("stays when a server that restarted hears only that one went through, and the owner is told what to do", async () => {
    const { says, read, moved, logins } = serverWith();
    says("before-the-restart", "signed_in", { email: "bob@example.com" });
    await vi.waitFor(() => expect(moved).toEqual(["codex"]));
    expect(await waits()).toBe(true);
    const login = await read();
    expect(login).toMatchObject({ status: "signed_in", message: expect.stringContaining("sign in once more") });
    // It may not be the account the computer is on now.
    expect(login).not.toHaveProperty("email");
    expect(logins.underWay(workspace.runnerId, "codex")).toBe(false);
  });

  it("ends when the server restarted while the code waited, and heard of it again", async () => {
    const { gives, says, ended, read } = serverWith();
    gives("L1");
    expect(await read()).toMatchObject({ id: "L1", status: "waiting", user_code: CODE });
    says("L1", "signed_in");
    await ended("signed_in");
    expect(await waits()).toBe(false);
  });

  it("is not touched by an older sign-in's report, nor is the sign-in that waits now", async () => {
    const { waiting, says, ended, read, moved } = serverWith();
    const id = await waiting();
    says("an-older-one", "signed_in");
    says("an-older-one", "failed", { reason: "expired" });
    await vi.waitFor(() => expect(moved).toHaveLength(1));
    expect(await read()).toMatchObject({ id, status: "waiting", user_code: CODE });
    expect(await waits()).toBe(true);
    says(id, "signed_in");
    await ended("signed_in");
    expect(await waits()).toBe(false);
  });

  it("knows a report again of any sign-in it heard the end of, not of the last alone, while another waits", async () => {
    const { waiting, says, ended, read, moved, logins, queue } = serverWith();
    const first = await waiting();
    says(first, "signed_in", { email: "bob@example.com" });
    await ended("signed_in");
    await limitHit();
    const second = await waiting();
    // What the daemon sends after a lost connection: every end since the one before, then that this one waits.
    logins.disconnected(workspace.runnerId);
    says(first, "signed_in", { email: "bob@example.com" });
    logins.ready(workspace.runnerId, [RUNTIME_LOGIN_FEATURE]);
    await queue.end;
    expect(await read()).toMatchObject({ id: second, status: "waiting", user_code: CODE });
    expect([await waits(), moved]).toEqual([true, ["codex"]]);
  });

  it("stays when a server that restarted hears of several, and the last of them is the one the owner is told of", async () => {
    const { says, read } = serverWith();
    says("L1", "cancelled");
    says("L2", "signed_in", { email: "bob@example.com" });
    const login = await read();
    expect(login).toMatchObject({ id: "L2", status: "signed_in", message: expect.stringContaining("sign in once more") });
    expect(login).not.toHaveProperty("email");
    // Both again, as the connection was lost before the server had answered: still the last.
    says("L1", "cancelled");
    says("L2", "signed_in");
    expect(await read()).toEqual(login);
    expect(await waits()).toBe(true);
  });

  it("ends with a reset spent on the new account, also when the ends of two sign-ins come again before its result", async () => {
    // As server.ts puts the two together, which a sign-in's end tells that attempts made before were on another account.
    const sent: ServerFrame[] = [];
    const send = (_runnerId: string, frame: ServerFrame): boolean => sent.push(frame) > 0;
    const usage = createRuntimeUsage({ db: database.db, send, isRunnerOnline: () => true });
    const logins = createRuntimeLogins({
      db: database.db,
      send,
      onSwitched: async (runnerId, runtime) => void (await database.db.transaction((tx) => clearLimit(tx, credentialKeyOf(runnerId, runtime)))),
      onMoved: (runnerId, runtime) => usage.forget(runnerId, runtime),
    });
    const owner = person(workspace.ownerId, "owner");
    logins.ready(workspace.runnerId, [RUNTIME_LOGIN_FEATURE]);
    const report = (login_id: string, frame: Partial<RuntimeLoginFrame>): void =>
      logins.reported(workspace.runnerId, { type: "runtime:login", login_id, runtime: "codex", status: "waiting", verification_url: LINK, user_code: CODE, ...frame });
    const signIn = async (status: "cancelled" | "signed_in"): Promise<RuntimeLoginFrame> => {
      const count = sent.length;
      const started = logins.start(owner, workspace.runnerId, "codex");
      await vi.waitFor(() => expect(sent.length).toBe(count + 1));
      const id = (sent[count] as RuntimeLoginRequestFrame).login_id;
      report(id, {});
      await started;
      const end: RuntimeLoginFrame = { type: "runtime:login", login_id: id, runtime: "codex", status };
      logins.reported(workspace.runnerId, end);
      await vi.waitFor(async () => expect((await logins.read(owner, workspace.runnerId, "codex")).login).toMatchObject({ id, status }));
      return end;
    };
    const ends = [await signIn("cancelled"), await signIn("signed_in")];
    expect(await waits()).toBe(false);

    await limitHit();
    const reading = usage.read(owner, workspace.runnerId, "codex", { refresh: false });
    const asked = await vi.waitFor(() => sent.find((frame) => frame.type === "runtime:usage_request") ?? expect.fail("no usage asked for"));
    const held: RuntimeUsageDto = { status: "available", rate_limited: false, windows: [], limit_resets: { available: 1 } };
    usage.answered(workspace.runnerId, { type: "runtime:usage", request_id: asked.request_id, runtime: "codex", usage: held });
    const { account_ref } = await reading;
    const spent = usage.redeem(owner, workspace.runnerId, "codex", { idempotency_key: randomUUID(), account_ref });
    const reset = await vi.waitFor(() => sent.find((frame) => frame.type === "runtime:limit_reset") ?? expect.fail("no reset asked for"));
    for (const end of ends) logins.reported(workspace.runnerId, end);
    usage.resetAnswered(workspace.runnerId, { type: "runtime:limit_reset_result", request_id: reset.request_id, runtime: "codex", outcome: "reset" });
    expect((await spent).outcome).toBe("reset");
    expect(await waits()).toBe(false);
  });

  it.each(["failed", "cancelled", "unknown"] as const)("stays after one that ended as %s, while the usage read before is dropped, as the account may have changed", async (status) => {
    const { waiting, says, ended, moved, read } = serverWith();
    const id = await waiting();
    says(id, status, { reason: "Because." });
    await ended(status);
    expect(await read()).toEqual({ id, status, message: "Because." });
    expect([await waits(), moved]).toEqual([true, ["codex"]]);
  });
});

describe("cancelling a sign-in, and its code expiring (T-2265)", () => {
  it("waits for what the computer says of it, also when it had gone through by then", async () => {
    await limitHit();
    for (const status of ["cancelled", "signed_in"] as const) {
      const { waiting, cancel, asked, says } = serverWith();
      const id = await waiting();
      const cancelled = cancel(id);
      expect(await asked(2)).toEqual({ type: "runtime:login_request", login_id: id, runtime: "codex", action: "cancel" });
      says(id, status);
      expect((await cancelled).login).toMatchObject({ id, status });
      expect(await waits()).toBe(status === "cancelled");
    }
  });

  it("answers that it still waits where the computer says nothing, and refuses where it is not connected", async () => {
    const { waiting, cancel, busy, read } = serverWith({ cancelWaitMs: 30 });
    const id = await waiting();
    expect((await cancel(id)).login).toMatchObject({ id, status: "waiting" });
    busy.gone = true;
    await expect(cancel(id)).rejects.toThrow(/not cancelled/);
    expect((await read())?.status).toBe("waiting");
  });

  it("leaves the sign-in that waits now alone when an old page cancels the one before", async () => {
    const { waiting, says, ended, cancel, sent } = serverWith();
    const first = await waiting();
    says(first, "cancelled");
    await ended("cancelled");
    const second = await waiting();
    expect((await cancel(first)).login).toMatchObject({ id: second, status: "waiting", user_code: CODE });
    expect(sent.map(({ action }) => action)).toEqual(["start", "start"]);
  });

  it("withdraws the code once it has expired, and two minutes later nobody knows how it ended, unless the computer still says", async () => {
    await limitHit();
    const { waiting, clock, read, logins, moved, says, ended } = serverWith();
    const id = await waiting();
    clock.now += 15 * MINUTE;
    expect(await read()).toEqual({ id, status: "waiting", message: expect.stringContaining("expired") });
    expect(logins.underWay(workspace.runnerId, "codex")).toBe(true);
    clock.now += 2 * MINUTE + 1;
    expect(await read()).toMatchObject({ id, status: "unknown", message: expect.stringContaining("did not say") });
    expect([logins.underWay(workspace.runnerId, "codex"), moved, await waits()]).toEqual([false, ["codex"], true]);

    says(id, "signed_in");
    await ended("signed_in");
    expect(await waits()).toBe(false);
  });
});

describe("what keeps apart from a sign-in (T-2265)", () => {
  it("is asked for again when the computer was still at the one before, and so did not begin it", async () => {
    // The computer took so long to give a code that the first was given up; the owner starts another at once.
    const { start, asked, says, gives, read, moved } = serverWith({ codeWaitMs: 200 });
    const first = start();
    const { login_id: before } = await asked(1);
    expect((await first).login).toMatchObject({ status: "failed" });
    const second = start();
    const { login_id: id } = await asked(3);
    // Too late: nobody is shown that code, and the one asked for now is not taken for it.
    gives(before);
    expect(await read()).toBeNull();
    says(before, "cancelled");
    expect(await asked(5)).toMatchObject({ login_id: id, action: "start" });
    gives(id);
    expect((await second).login).toMatchObject({ id, status: "waiting", user_code: CODE });
    expect(moved).toEqual([]);
  });

  it("does not begin while a limit reset is being spent", async () => {
    const { start, busy, sent, logins } = serverWith();
    busy.spending = true;
    await expect(start()).rejects.toThrow(/limit reset is being spent/);
    expect([sent, logins.underWay(workspace.runnerId, "codex")]).toEqual([[], false]);
  });

  it("goes on when the server stops, which tells whoever waits to ask the next one", async () => {
    const { start, asked, logins, sent } = serverWith();
    const started = start();
    const refused = expect(started).rejects.toThrow(/restarting/);
    await asked(1);
    logins.close();
    await refused;
    expect(sent.map(({ action }) => action)).toEqual(["start"]);
  });
});
