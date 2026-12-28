/**
 * Codex signed in to another account by a one-time code (T-2265), from the owner's request to the agent's next session,
 * with a `codex` that only signs in (`fakeCodex.ts`) run by the library as the real one is. The daemon and the Run are
 * processes of their own, so that the daemon can be killed when the new sign-in is stored and nobody was told.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_CODE, FAKE_LINK, fakeCodex, type FakeCodex } from "../../packages/daemon/src/runtime/fakeCodex.ts";
import { credentialLimits } from "../../packages/server/src/db/schema.ts";
import { messagesOf, setAgentRuntime } from "../../packages/server/src/db/testing.ts";
import type { RuntimeLoginResponse } from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

const HELD = fileURLToPath(new URL("./heldRuntime.ts", import.meta.url));

let stack: Stack;
let codex: FakeCodex;
let signals: string;
beforeEach(async () => {
  signals = await mkdtemp(join(tmpdir(), "pier-held-"));
  codex = await fakeCodex("ada@example.com");
  stack = await startStack({ agent: { module: HELD, env: { HELD_RUNTIME_DIR: signals, ...codex.env } } });
  await setAgentRuntime(stack.database.db, stack.workspace.agentId, "codex");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await stack.close();
  await codex.remove();
  await rm(signals, { recursive: true, force: true });
});

const path = (): string => `/api/runners/${stack.workspace.runnerId}/runtime-logins/codex`;
async function call(method: "GET" | "POST" | "DELETE", below = "", token = stack.workspace.owner.token) {
  const response = await fetch(`${stack.server.url}${path()}${below}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, caching: response.headers.get("cache-control"), login: ((await response.json()) as Partial<RuntimeLoginResponse>).login };
}
/** Starts a sign-in, once the daemon has connected. */
const begin = () =>
  eventually(async () => {
    const started = await call("POST");
    return started.status === 503 ? undefined : started;
  }, "a sign-in to begin", 20_000);
const untilLogin = (status: string) =>
  eventually(async () => {
    const { login } = await call("GET");
    return login?.status === status ? login : undefined;
  }, `the sign-in to be ${status}`, 20_000);

const named = async (what: string): Promise<string[]> => (await readdir(signals)).filter((name) => name.startsWith(`${what}-`)).toSorted();
const until = (what: "turn" | "session", count: number) => eventually(async () => ((await named(what)).length >= count ? true : undefined), `${what} ${count} to begin`, 20_000);
const end = (n: number, how: "finish" | "limit") => writeFile(join(signals, `${how}-${n}`), "");
const limits = () => stack.database.db.select().from(credentialLimits);
const untilAnswer = (n: number) =>
  eventually(async () => {
    const found = await messagesOf(stack.database.db, stack.workspace.channelId);
    return found.some((message) => message.content === `done ${n}`) ? true : undefined;
  }, `the answer to turn ${n}`, 20_000);
/** What the daemon keeps on disk of its own, as one text. */
async function onDisk(): Promise<string> {
  const texts = ["outbox.json", join("runner", "login-codex.json")].map((name) => readFile(join(stack.pierHome, name), "utf8").catch(() => ""));
  return (await Promise.all(texts)).join("\n");
}

/** Codex stores the new sign-in in the middle of turn 1, and the daemon is killed before anyone is told. */
async function killedOnceStored(): Promise<string | undefined> {
  await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} a job`);
  await until("turn", 1);
  const { login } = await begin();
  await codex.confirm({ email: "bob@example.com", report: "nothing" });
  await eventually(async () => (existsSync(join(codex.home, "stored")) ? true : undefined), "Codex to store the new sign-in");
  await stack.killDaemon();
  return login?.id;
}

describe("signing Codex in to another account by a code (T-2265)", () => {
  it("shows the owner the code, ends the wait of the account before, and goes on in a new session on the new one", async () => {
    const said = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
    await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} a job`);
    await until("turn", 1);
    await end(1, "limit");
    await eventually(async () => ((await limits()).length === 1 ? true : undefined), "the limit to be recorded");

    expect((await call("GET")).login).toBeNull();
    expect((await call("POST", "", stack.workspace.agent.token)).status).toBe(403);
    const started = await begin();
    expect(started).toMatchObject({ status: 200, caching: "no-store", login: { status: "waiting", verification_url: FAKE_LINK, user_code: FAKE_CODE } });
    const kept = await onDisk();
    expect(kept).toContain(started.login?.id);
    expect(await limits()).toHaveLength(1);

    await codex.confirm({ email: "bob@example.com", report: "success" });
    expect(await untilLogin("signed_in")).toMatchObject({ id: started.login?.id, email: "bob@example.com" });
    expect(await limits()).toEqual([]);
    expect(await codex.account()).toBe("bob@example.com");

    // What the agent had been asked waits no longer, and is answered on the new account.
    await until("turn", 2);
    expect((await named("session")).length).toBe(2);
    await end(2, "finish");
    await untilAnswer(2);
    const log = said.flatMap((each) => each.mock.calls).flat().map(String).join("\n");
    for (const text of [kept, await onDisk(), log]) {
      expect(text).not.toContain(FAKE_CODE);
      expect(text).not.toContain(FAKE_LINK);
    }
  });

  it("leaves the account as it is when it is cancelled", async () => {
    const { login } = await begin();
    expect(login?.status).toBe("waiting");
    expect((await call("DELETE", `/${login?.id}`)).login).toMatchObject({ id: login?.id, status: "cancelled" });
    expect(await codex.account()).toBe("ada@example.com");
    // Neither its own process nor the one that lists the models again after it.
    await eventually(async () => ((await codex.running()).length === 0 ? true : undefined), "every process of Codex's to go");
  });

  it("opens a new session for the next turn of a Run taken over from a daemon that was killed once the new sign-in was stored", async () => {
    const id = await killedOnceStored();
    await stack.startDaemon();
    expect(await untilLogin("unknown")).toMatchObject({ id });
    await end(1, "finish");
    await untilAnswer(1);
    expect(await named("session")).toHaveLength(1);

    await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} go on`);
    await until("turn", 2);
    // In the Run's own process still.
    const pids = (await named("session")).map((name) => /-(\d+)\.txt$/.exec(name)?.[1]);
    expect(pids).toHaveLength(2);
    expect(pids[1]).toBe(pids[0]);
    await end(2, "finish");
    await untilAnswer(2);
    expect(existsSync(join(stack.pierHome, "runner", "login-codex.json"))).toBe(false);
  });

  it("counts a limit reached while no daemon was there, by a turn of before the sign-in, against no account", async () => {
    const id = await killedOnceStored();
    await end(1, "limit");
    await stack.startDaemon();
    expect(await untilLogin("unknown")).toMatchObject({ id });
    // Tried again at once, as nothing waits: the new account has not reached anything.
    await until("turn", 2);
    expect(await limits()).toEqual([]);
    await end(2, "finish");
    await untilAnswer(2);
  });
});
