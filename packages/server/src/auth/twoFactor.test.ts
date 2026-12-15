import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { LoginResponse, MeResponse, TwoFactorRecoveryCodesResponse, TwoFactorSetupResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { setPassword } from "./passwords.ts";
import { base32Decode, stepAt, totpCode } from "./totp.ts";
import { turnOffTwoFactorByHandle } from "./twoFactor.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./twoFactorKey.ts";
import type { WebSession } from "./webSessions.ts";

const HOST = "127.0.0.1:3000";
const OWN = `http://${HOST}`;
const PASSWORD = "correct horse battery";

let database: Database;
let dir: string;
let key: TwoFactorKey;
beforeAll(async () => {
  database = await createPgliteDatabase();
  dir = await mkdtemp(join(tmpdir(), "pier-two-factor-"));
  key = twoFactorKeyFile(join(dir, "two-factor.key"));
});
afterAll(async () => {
  await database.close();
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

/** A workspace whose owner has a password, and an app of its own, so no other test's failures count against it. */
async function setUp(): Promise<{ workspace: Workspace; app: ReturnType<typeof createApp> }> {
  const workspace = await inTx(seedWorkspace);
  await inTx((tx) => setPassword(tx, workspace.owner.handle, PASSWORD));
  return { workspace, app: createApp({ db: database.db, isDraining: () => false, twoFactorKey: key }) };
}

function call(app: ReturnType<typeof createApp>, path: string, body?: unknown, page?: WebSession, headers: Record<string, string> = {}) {
  return app.request(`${OWN}${path}`, {
    method: body === undefined && path === "/api/me" ? "GET" : "POST",
    headers: {
      host: HOST,
      ...(path === "/api/me" ? {} : { origin: OWN }),
      ...(page === undefined ? {} : { cookie: `pier_session=${page.cookie}`, "x-pier-session-key": page.key }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
}

/** Signs in and returns the session, or the refusal's status and code. */
async function login(app: ReturnType<typeof createApp>, body: unknown): Promise<WebSession | { status: number; code: string | undefined }> {
  const response = await call(app, "/auth/login", body);
  if (response.status !== 200) return { status: response.status, code: ((await response.json()) as { error?: { code: string } }).error?.code };
  const cookie = /pier_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? "";
  return { cookie, key: ((await response.json()) as LoginResponse).session_key };
}

/** The status a refused sign-in got, or 200. */
const statusOf = (signed: Awaited<ReturnType<typeof login>>): number => ("status" in signed ? signed.status : 200);

async function session(app: ReturnType<typeof createApp>, body: unknown): Promise<WebSession> {
  const signed = await login(app, body);
  if ("status" in signed) throw new Error(`sign-in refused: ${JSON.stringify(signed)}`);
  return signed;
}

const codeAt = (secret: string, at: number): string => totpCode(base32Decode(secret)!, stepAt(new Date(at)));

/** Turns two-factor sign-in on from a fresh sign-in; returns that sign-in, the secret and the recovery codes. */
async function turnOn(app: ReturnType<typeof createApp>, handle: string) {
  const page = await session(app, { handle, password: PASSWORD });
  const setup = (await (await call(app, "/api/me/two-factor/setup", {}, page)).json()) as TwoFactorSetupResponse;
  const enabled = await call(app, "/api/me/two-factor/enable", { secret: setup.secret, code: codeAt(setup.secret, Date.now()), password: PASSWORD }, page);
  expect(enabled.status).toBe(200);
  return { page, secret: setup.secret, codes: ((await enabled.json()) as TwoFactorRecoveryCodesResponse).recovery_codes };
}

describe("two-factor sign-in", () => {
  it("is off until turned on: a password alone signs in, and the page is told no recovery codes", async () => {
    const { workspace, app } = await setUp();
    const page = await session(app, { handle: workspace.owner.handle, password: PASSWORD });
    const me = (await (await call(app, "/api/me", undefined, page)).json()) as MeResponse;
    expect(me.two_factor_recovery_codes_left).toBeNull();
    const byToken = (await (await call(app, "/api/me", undefined, undefined, { authorization: `Bearer ${workspace.owner.token}` })).json()) as MeResponse;
    expect(byToken).not.toHaveProperty("two_factor_recovery_codes_left");
  });

  it("turns on with the secret, a code from it and the password; signs out the other browsers and keeps this one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { workspace, app } = await setUp();
    const other = await session(app, { token: workspace.owner.token });
    const { page, secret, codes } = await turnOn(app, workspace.owner.handle);

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect((await call(app, "/api/me", undefined, other)).status).toBe(401);
    const me = (await (await call(app, "/api/me", undefined, page)).json()) as MeResponse;
    expect(me.two_factor_recovery_codes_left).toBe(10);
    const [row] = await database.db.select({ totpSecret: actors.totpSecret }).from(actors).where(eq(actors.id, workspace.owner.id));
    expect(row?.totpSecret).not.toContain(secret);

    // Only from off: a second turn-on is refused, whatever it sends.
    const again = await call(app, "/api/me/two-factor/enable", { secret, code: codeAt(secret, Date.now()), password: PASSWORD }, page);
    expect(again.status).toBe(400);
  });

  it("does not turn on without the right password, the right code, or from a token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { workspace, app } = await setUp();
    const page = await session(app, { handle: workspace.owner.handle, password: PASSWORD });
    const { secret } = (await (await call(app, "/api/me/two-factor/setup", {}, page)).json()) as TwoFactorSetupResponse;
    const code = codeAt(secret, Date.now());

    expect((await call(app, "/api/me/two-factor/enable", { secret, code, password: "a wrong guess" }, page)).status).toBe(400);
    expect((await call(app, "/api/me/two-factor/enable", { secret, code: code === "000000" ? "111111" : "000000", password: PASSWORD }, page)).status).toBe(400);
    expect((await call(app, "/api/me/two-factor/enable", { secret, code, token: "pier_usr_not-the-token" }, page)).status).toBe(400);
    const byToken = await call(app, "/api/me/two-factor/enable", { secret, code, password: PASSWORD }, undefined, { authorization: `Bearer ${workspace.owner.token}` });
    expect(byToken.status).toBe(403);
    expect((await call(app, "/api/me/two-factor/setup", {}, undefined, { authorization: `Bearer ${workspace.owner.token}` })).status).toBe(403);
    expect(((await (await call(app, "/api/me", undefined, page)).json()) as MeResponse).two_factor_recovery_codes_left).toBeNull();

    // The person's own token confirms it too.
    expect((await call(app, "/api/me/two-factor/enable", { secret, code, token: workspace.owner.token }, page)).status).toBe(200);
  });

  it("then takes a code after the password or the token, each code once, and a recovery code once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { workspace, app } = await setUp();
    const handle = workspace.owner.handle;
    const { secret, codes } = await turnOn(app, handle);

    expect(await login(app, { handle, password: PASSWORD })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    expect(await login(app, { token: workspace.owner.token })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    // The code turning it on used this step up.
    expect(await login(app, { handle, password: PASSWORD, code: codeAt(secret, Date.now()) })).toEqual({ status: 401, code: "UNAUTHENTICATED" });

    vi.setSystemTime(Date.now() + 30_000);
    const code = codeAt(secret, Date.now());
    expect("cookie" in (await login(app, { handle, password: PASSWORD, code }))).toBe(true);
    expect(await login(app, { token: workspace.owner.token, code })).toEqual({ status: 401, code: "UNAUTHENTICATED" });
    vi.setSystemTime(Date.now() + 30_000);
    expect("cookie" in (await login(app, { token: workspace.owner.token, code: codeAt(secret, Date.now()) }))).toBe(true);
    // A right code with a wrong password signs nobody in.
    vi.setSystemTime(Date.now() + 30_000);
    expect(await login(app, { handle, password: "a wrong guess", code: codeAt(secret, Date.now()) })).toEqual({ status: 401, code: "UNAUTHENTICATED" });

    const page = await session(app, { handle, password: PASSWORD, code: codes[0]!.toLowerCase().replaceAll("-", " ") });
    expect(await login(app, { handle, password: PASSWORD, code: codes[0] })).toEqual({ status: 401, code: "UNAUTHENTICATED" });
    expect(((await (await call(app, "/api/me", undefined, page)).json()) as MeResponse).two_factor_recovery_codes_left).toBe(9);
  });

  it("counts wrong codes against the handle like wrong passwords, by password or by token, and then does not offer the token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { workspace, app } = await setUp();
    const handle = workspace.owner.handle;
    const { secret } = await turnOn(app, handle);
    vi.setSystemTime(Date.now() + 30_000);
    const right = codeAt(secret, Date.now());
    const wrong = right === "000000" ? "111111" : "000000";

    // Asking for the code is not a failure.
    for (let attempt = 0; attempt < 6; attempt += 1) expect(await login(app, { handle, password: PASSWORD })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    for (let attempt = 0; attempt < 3; attempt += 1) expect(statusOf(await login(app, { handle, password: PASSWORD, code: wrong }))).toBe(401);
    for (let attempt = 0; attempt < 2; attempt += 1) expect(statusOf(await login(app, { token: workspace.owner.token, code: wrong }))).toBe(401);

    const locked = await call(app, "/auth/login", { handle, password: PASSWORD, code: right });
    expect(locked.status).toBe(429);
    expect(((await locked.json()) as { error: { message: string } }).error.message).not.toContain("API token");
    expect(statusOf(await login(app, { token: workspace.owner.token, code: right }))).toBe(429);
    // A token without a code still only learns that a code is needed.
    expect(await login(app, { token: workspace.owner.token })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
  });

  it("gives new recovery codes, and turns off, only with a code", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { workspace, app } = await setUp();
    const handle = workspace.owner.handle;
    const { page, secret, codes } = await turnOn(app, handle);

    expect((await call(app, "/api/me/two-factor/recovery-codes", { code: "000000" }, page)).status).toBe(400);
    const renewed = await call(app, "/api/me/two-factor/recovery-codes", { code: codes[3] }, page);
    const fresh = ((await renewed.json()) as TwoFactorRecoveryCodesResponse).recovery_codes;
    expect(fresh).toHaveLength(10);
    expect(fresh).not.toContain(codes[4]);
    expect(await login(app, { handle, password: PASSWORD, code: codes[4] })).toEqual({ status: 401, code: "UNAUTHENTICATED" });

    expect((await call(app, "/api/me/two-factor/disable", { code: codes[5] }, page)).status).toBe(400);
    const byToken = await call(app, "/api/me/two-factor/disable", { code: fresh[0] }, undefined, { authorization: `Bearer ${workspace.owner.token}` });
    expect(byToken.status).toBe(403);
    vi.setSystemTime(Date.now() + 30_000);
    expect((await call(app, "/api/me/two-factor/disable", { code: codeAt(secret, Date.now()) }, page)).status).toBe(200);
    expect("cookie" in (await login(app, { handle, password: PASSWORD }))).toBe(true);
    expect(((await (await call(app, "/api/me", undefined, page)).json()) as MeResponse).two_factor_recovery_codes_left).toBeNull();
  });

  it("still signs in with a recovery code when the key file is lost, and the server command turns it off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { workspace, app } = await setUp();
    const handle = workspace.owner.handle;
    const { secret, codes } = await turnOn(app, handle);
    const lostKey = createApp({ db: database.db, isDraining: () => false, twoFactorKey: twoFactorKeyFile(join(dir, "lost", "two-factor.key")) });
    vi.setSystemTime(Date.now() + 30_000);

    // Missing key is not "off": the password alone still needs a code, the app's codes no longer check, recovery codes do.
    expect(await login(lostKey, { handle, password: PASSWORD })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    expect(await login(lostKey, { handle, password: PASSWORD, code: codeAt(secret, Date.now()) })).toEqual({ status: 401, code: "UNAUTHENTICATED" });
    expect("cookie" in (await login(lostKey, { handle, password: PASSWORD, code: codes[0] }))).toBe(true);

    expect(await inTx((tx) => turnOffTwoFactorByHandle(tx, `@${handle}`))).toBe(true);
    expect(await inTx((tx) => turnOffTwoFactorByHandle(tx, handle))).toBe(false);
    expect("cookie" in (await login(app, { handle, password: PASSWORD }))).toBe(true);
    // The password command leaves it as it was.
    await turnOn(app, handle);
    await inTx((tx) => setPassword(tx, handle, PASSWORD));
    expect(await login(app, { handle, password: PASSWORD })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    expect(await database.db.select().from(webSessions).where(eq(webSessions.actorId, workspace.owner.id))).toEqual([]);
  });

  it("cannot be turned on by a server without a data directory", async () => {
    const workspace = await inTx(seedWorkspace);
    await inTx((tx) => setPassword(tx, workspace.owner.handle, PASSWORD));
    const app = createApp({ db: database.db, isDraining: () => false });
    const page = await session(app, { handle: workspace.owner.handle, password: PASSWORD });
    const { secret } = (await (await call(app, "/api/me/two-factor/setup", {}, page)).json()) as TwoFactorSetupResponse;
    const enabled = await call(app, "/api/me/two-factor/enable", { secret, code: codeAt(secret, Date.now()), password: PASSWORD }, page);
    expect(enabled.status).toBe(400);
    expect("cookie" in (await login(app, { handle: workspace.owner.handle, password: PASSWORD }))).toBe(true);
  });
});
