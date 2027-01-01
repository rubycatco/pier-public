import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { LoginResponse, TwoFactorSetupResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { resetPassword } from "./email.ts";
import { signEmailLink } from "./emailLinks.ts";
import { knownBrowsers } from "./knownBrowsers.ts";
import { setPassword } from "./passwords.ts";
import { base32Decode, stepAt, totpCode } from "./totp.ts";
import { turnOffTwoFactorByHandle } from "./twoFactor.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./twoFactorKey.ts";
import { startWebSession, type WebSession } from "./webSessions.ts";

const HOST = "127.0.0.1:3000";
const OWN = `http://${HOST}`;
const PASSWORD = "correct horse battery";
const WRONG = "a wrong guess";

let database: Database;
let dir: string;
let key: TwoFactorKey;
beforeAll(async () => {
  database = await createPgliteDatabase();
  dir = await mkdtemp(join(tmpdir(), "pier-known-browsers-"));
  key = twoFactorKeyFile(join(dir, "two-factor.key"));
});
afterAll(async () => {
  await database.close();
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type App = ReturnType<typeof createApp>;
/** An app of its own each time, so no other test's failures count against it. */
const newApp = (twoFactorKey = key): App => createApp({ db: database.db, isDraining: () => false, twoFactorKey, emailSender: { send: () => Promise.resolve() } });

async function withPassword(): Promise<Workspace> {
  const workspace = await inTx(seedWorkspace);
  await inTx((tx) => setPassword(tx, workspace.owner.handle, PASSWORD));
  return workspace;
}

interface Browser {
  readonly mark?: string | undefined;
  readonly page?: WebSession | undefined;
}
const cookieIn = (response: Response, name: string): string | undefined =>
  response.headers.getSetCookie().map((set) => new RegExp(`^${name}=([^;]+)`).exec(set)?.[1]).find((value) => value !== undefined);
const markIn = (response: Response) => cookieIn(response, "pier_browser");
const idIn = (mark: string | undefined) => mark?.split(".")[0];

function call(app: App, path: string, { mark, page }: Browser, body?: unknown, headers: Record<string, string> = {}) {
  const cookies = [...(page === undefined ? [] : [`pier_session=${page.cookie}`]), ...(mark === undefined ? [] : [`pier_browser=${mark}`])];
  return app.request(`${OWN}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      host: HOST,
      ...(cookies.length === 0 ? {} : { cookie: cookies.join("; ") }),
      ...(page === undefined ? {} : { "x-pier-session-key": page.key }),
      ...(body === undefined ? {} : { origin: OWN, "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const login = (app: App, body: unknown, browser: Browser = {}) => call(app, "/auth/login", browser, body);

/** A browser the person signed in with: its mark and its sign-in. */
async function signedIn(app: App, body: unknown): Promise<{ mark: string; page: WebSession }> {
  const response = await login(app, body);
  expect(response.status).toBe(200);
  return { mark: markIn(response)!, page: { cookie: cookieIn(response, "pier_session")!, key: ((await response.json()) as LoginResponse).session_key } };
}

/** Five wrong passwords for the handle, from browsers that never signed in. */
async function lock(app: App, handle: string): Promise<void> {
  for (let k = 0; k < 5; k += 1) expect((await login(app, { handle, password: WRONG })).status).toBe(401);
}

/** The id the server takes the mark for, when it stands for the person with this handle. */
async function idOf(mark: string | undefined, handle: string, by = key): Promise<string | null> {
  const browsers = knownBrowsers(database.db, by);
  const app = new Hono().get("/", async (c) => c.json({ id: (await browsers.idOf(c, handle)) ?? null }));
  const answer = await app.request("/", { headers: mark === undefined ? {} : { cookie: `pier_browser=${mark}` } });
  return ((await answer.json()) as { id: string | null }).id;
}

/** Turns two-factor sign-in on from this browser's page; returns its secret. */
async function turnOnTwoFactor(app: App, browser: Browser): Promise<string> {
  const { secret } = (await (await call(app, "/api/me/two-factor/setup", browser, {})).json()) as TwoFactorSetupResponse;
  const code = totpCode(base32Decode(secret)!, stepAt(new Date()));
  expect((await call(app, "/api/me/two-factor/enable", browser, { secret, code, password: PASSWORD })).status).toBe(200);
  return secret;
}

describe("a browser the person signed in with before", () => {
  it("still signs in, after signing out too, while others' failures lock the handle; a new browser does not, then or after", async () => {
    const { owner } = await withPassword();
    const app = newApp();
    const { mark, page } = await signedIn(app, { handle: owner.handle, password: PASSWORD });
    const out = await call(app, "/auth/logout", { mark, page }, {});
    expect(out.headers.getSetCookie().some((set) => set.startsWith("pier_browser="))).toBe(false);
    await lock(app, owner.handle);

    const right = { handle: owner.handle, password: PASSWORD };
    expect((await login(app, right)).status).toBe(429);
    expect((await login(app, right, { mark })).status).toBe(200);
    expect((await login(app, right)).status).toBe(429);
    // The mark is no way in: it takes the password as any browser does.
    expect((await login(app, { handle: owner.handle, password: WRONG }, { mark })).status).toBe(401);
  });

  it("confirms changes in Settings, too, while the handle is locked", async () => {
    const { owner } = await withPassword();
    const app = newApp();
    const { mark, page } = await signedIn(app, { handle: owner.handle, password: PASSWORD });
    await lock(app, owner.handle);

    const change = { email: "ada@example.com", password: PASSWORD };
    expect((await call(app, "/api/me/email", { page }, change)).status).toBe(429);
    expect((await call(app, "/api/me/email", { mark, page }, change)).status).toBe(200);
    expect((await call(app, "/api/me/two-factor/disable", { page }, { code: "000000" })).status).toBe(429);
    await turnOnTwoFactor(app, { mark, page });
  });
});

describe("the mark", () => {
  it("is out of reach of scripts, sent to this site only, lasts 180 days, and is Secure where the page is", async () => {
    const { owner } = await inTx(seedWorkspace);
    const app = newApp();
    const setBy = async (headers: Record<string, string>) => {
      const response = await call(app, "/auth/login", {}, { token: owner.token }, headers);
      const sets = response.headers.getSetCookie();
      expect(sets.map((set) => set.split("=")[0])).toEqual(["pier_session", "pier_browser"]);
      return sets[1]!;
    };
    const plain = await setBy({});
    for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=15552000"]) expect(plain).toContain(attribute);
    expect(plain).not.toContain("Secure");
    expect(await setBy({ "x-forwarded-proto": "https" })).toContain("Secure");
  });

  it("counts only as the server made it, for the person it was made for, until it ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [{ owner }, other] = [await inTx(seedWorkspace), await inTx(seedWorkspace)];
    const { mark } = await signedIn(newApp(), { token: owner.token });
    const [id, ends, mac] = mark.split(".") as [string, string, string];
    expect(await idOf(mark, owner.handle)).toBe(id);

    const refused = {
      missing: undefined,
      "not a mark": "x",
      "another id": `${"A".repeat(22)}.${ends}.${mac}`,
      "a later end": `${id}.${Number(ends) + 1}.${mac}`,
      "another code": `${id}.${ends}.${"A".repeat(43)}`,
    };
    for (const [what, changed] of Object.entries(refused)) expect(await idOf(changed, owner.handle), what).toBeNull();
    expect(await idOf(mark, other.owner.handle), "another person").toBeNull();
    expect(await idOf(mark, "nobody-here"), "nobody").toBeNull();
    expect(await idOf(mark, owner.handle, twoFactorKeyFile(join(dir, "another.key"))), "no key").toBeNull();

    vi.setSystemTime(Date.now() + 180 * 24 * 60 * 60_000);
    expect(await idOf(mark, owner.handle), "ended").toBeNull();
  });

  it("is void for good once a password is set, the same one too, by the person or by an emailed link", async () => {
    const { owner } = await withPassword();
    const app = newApp();
    const version = async () => (await database.db.select({ version: actors.emailLinkVersion }).from(actors).where(eq(actors.id, owner.id)))[0]!.version;
    const first = await signedIn(app, { token: owner.token });
    await inTx((tx) => setPassword(tx, owner.handle, PASSWORD));
    expect(await idOf(first.mark, owner.handle)).toBeNull();

    const second = await signedIn(app, { token: owner.token });
    expect(await idOf(second.mark, owner.handle)).toBe(idIn(second.mark));
    const verify = await signEmailLink(key, { purpose: "verify", actorId: owner.id, version: await version(), email: `${owner.handle}@example.com` });
    expect((await call(app, "/auth/email/verify", {}, { token: verify })).status).toBe(200);
    const third = await signedIn(app, { token: owner.token });
    const reset = await signEmailLink(key, { purpose: "reset", actorId: owner.id, version: await version() });
    expect((await resetPassword(database.db, key, reset, PASSWORD)).ok).toBe(true);
    for (const { mark } of [first, second, third]) expect(await idOf(mark, owner.handle)).toBeNull();
  });

  it("is void for good once two-factor sign-in is turned on, also when it is off again; the page signed in gets another", async () => {
    const { owner } = await withPassword();
    const app = newApp();
    const [other, own] = [await signedIn(app, { token: owner.token }), await signedIn(app, { token: owner.token })];
    await turnOnTwoFactor(app, own);
    for (const { mark } of [other, own]) expect(await idOf(mark, owner.handle)).toBeNull();

    const renewed = markIn(await call(app, "/api/me", own));
    expect(idIn(renewed)).toBe(idIn(own.mark));
    expect(await idOf(renewed, owner.handle)).toBe(idIn(own.mark));

    await inTx((tx) => turnOffTwoFactorByHandle(tx, owner.handle));
    for (const mark of [other.mark, own.mark, renewed]) expect(await idOf(mark, owner.handle)).toBeNull();
  });

  it("is given by /api/me to a page signed in without one, the same id each time, and never to a token or an ended sign-in", async () => {
    const { owner } = await inTx(seedWorkspace);
    const app = newApp();
    const page = await inTx((tx) => startWebSession(tx, owner.id));

    const [once, again] = [markIn(await call(app, "/api/me", { page })), markIn(await call(app, "/api/me", { page }))];
    expect(await idOf(once, owner.handle)).toBe(idIn(once));
    expect(idIn(again)).toBe(idIn(once));
    expect((await call(app, "/api/me", { page, mark: once })).headers.getSetCookie()).toEqual([]);

    const byToken = await call(app, "/api/me", {}, undefined, { authorization: `Bearer ${owner.token}` });
    expect([byToken.status, byToken.headers.getSetCookie()]).toEqual([200, []]);
    await call(app, "/auth/logout", { page }, {});
    const ended = await call(app, "/api/me", { page });
    expect([ended.status, ended.headers.getSetCookie()]).toEqual([401, []]);
  });

  it("is not given while the code is still to come, and the password alone clears no count", async () => {
    const { owner } = await withPassword();
    const app = newApp();
    await turnOnTwoFactor(app, await signedIn(app, { handle: owner.handle, password: PASSWORD }));

    const attempt = (password: string) => login(app, { handle: owner.handle, password });
    for (let k = 0; k < 4; k += 1) expect((await attempt(WRONG)).status).toBe(401);
    const half = await attempt(PASSWORD);
    expect(((await half.json()) as { error: { code: string } }).error.code).toBe("SECOND_FACTOR_REQUIRED");
    expect(half.headers.getSetCookie()).toEqual([]);
    expect((await attempt(WRONG)).status).toBe(401);
    expect((await attempt(PASSWORD)).status).toBe(429);
  });

  it("is left out when the server's key cannot be read or made, and the sign-in goes on", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { owner } = await inTx(seedWorkspace);
    const broken: TwoFactorKey = { read: () => Promise.reject(new Error("unreadable")), readOrCreate: () => Promise.reject(new Error("unwritable")) };

    const signed = await login(newApp(broken), { token: owner.token }, { mark: `${"A".repeat(22)}.99999999999.${"A".repeat(43)}` });

    expect([signed.status, markIn(signed)]).toEqual([200, undefined]);
    expect(said).toHaveBeenCalled();
  });
});
