import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { LoginResponse, TwoFactorSetupResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { createActor, createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import type { Email, EmailSender } from "../email/sender.ts";
import { createApp } from "../http/app.ts";
import { linkOrigin, normalizeEmail } from "./email.ts";
import { setPassword } from "./passwords.ts";
import { base32Decode, stepAt, totpCode } from "./totp.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./twoFactorKey.ts";
import type { WebSession } from "./webSessions.ts";

const HOST = "127.0.0.1:3000";
const OWN = `http://${HOST}`;
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a brand new passphrase";

let database: Database;
let dir: string;
let key: TwoFactorKey;
beforeAll(async () => {
  database = await createPgliteDatabase();
  dir = await mkdtemp(join(tmpdir(), "pier-email-"));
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

type App = ReturnType<typeof createApp>;

/** A sender that keeps what it was given. */
function mailbox(): EmailSender & { readonly sent: Email[] } {
  const sent: Email[] = [];
  return { sent, send: async (email) => void sent.push(email) };
}

async function setUp(sender: EmailSender | undefined) {
  const workspace = await inTx(seedWorkspace);
  await inTx((tx) => setPassword(tx, workspace.owner.handle, PASSWORD));
  const app = createApp({ db: database.db, isDraining: () => false, twoFactorKey: key, emailSender: sender });
  return { owner: workspace.owner, app };
}

function call(app: App, method: "GET" | "POST", path: string, body?: unknown, page?: WebSession, headers: Record<string, string> = {}) {
  return app.request(`${OWN}${path}`, {
    method,
    headers: {
      host: HOST,
      ...(method === "GET" ? {} : { origin: OWN }),
      ...(page === undefined ? {} : { cookie: `pier_session=${page.cookie}`, "x-pier-session-key": page.key }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
}

async function login(app: App, body: unknown): Promise<WebSession | { status: number; code: string | undefined }> {
  const response = await call(app, "POST", "/auth/login", body);
  if (response.status !== 200) return { status: response.status, code: ((await response.json()) as { error?: { code: string } }).error?.code };
  const cookie = /pier_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? "";
  return { cookie, key: ((await response.json()) as LoginResponse).session_key };
}

async function session(app: App, body: unknown): Promise<WebSession> {
  const signed = await login(app, body);
  if ("status" in signed) throw new Error(`sign-in refused: ${JSON.stringify(signed)}`);
  return signed;
}

/** The token in the link of an email. */
function tokenIn(email: Email | undefined): string {
  const token = /#(?:verify-email|reset-password)=(\S+)/.exec(email?.text ?? "")?.[1];
  if (token === undefined) throw new Error(`no link in ${JSON.stringify(email)}`);
  return token;
}

/** An address no other test uses: they share one database. */
const unique = (name: string): string => `${name}-${randomUUID().slice(0, 8)}@example.com`;

/** Lets the work a forgotten-password request leaves for after its answer finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

async function emailOfRow(id: string): Promise<string | null> {
  const [row] = await database.db.select({ email: actors.email }).from(actors).where(eq(actors.id, id));
  return row!.email;
}

/** Adds and verifies an address for the owner; returns their sign-in. */
async function withAddress(app: App, sent: Email[], handle: string, email: string): Promise<WebSession> {
  const page = await session(app, { handle, password: PASSWORD });
  expect((await call(app, "POST", "/api/me/email", { email, password: PASSWORD }, page)).status).toBe(200);
  expect((await call(app, "POST", "/auth/email/verify", { token: tokenIn(sent.at(-1)) })).status).toBe(200);
  return page;
}

describe("email, off", () => {
  it("offers nothing without a sender: the options say so and the routes are not there", async () => {
    const { owner, app } = await setUp(undefined);
    expect(await (await call(app, "GET", "/auth/options")).json()).toEqual({ email: false });
    expect((await call(app, "POST", "/auth/password/forgot", { login: owner.handle })).status).toBe(404);
    expect((await call(app, "POST", "/auth/password/reset", { token: "x", password: NEW_PASSWORD })).status).toBe(404);
    const page = await session(app, { handle: owner.handle, password: PASSWORD });
    expect((await call(app, "GET", "/api/me/email", undefined, page)).status).toBe(404);
    expect((await call(app, "POST", "/api/me/email", { email: "a@example.com", password: PASSWORD }, page)).status).toBe(404);
  });
});

describe("email address", () => {
  it("becomes the person's only once the link sent to it is opened, and the link works once", async () => {
    const sender = mailbox();
    const { owner, app } = await setUp(sender);
    expect(await (await call(app, "GET", "/auth/options")).json()).toEqual({ email: true });
    const page = await session(app, { handle: owner.handle, password: PASSWORD });

    const asked = await call(app, "POST", "/api/me/email", { email: " Owner@Example.COM ", password: PASSWORD }, page);
    expect(await asked.json()).toEqual({ sent_to: "owner@example.com" });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.to).toBe("owner@example.com");
    expect(sender.sent[0]!.text).toContain(`${OWN}/#verify-email=`);
    expect(await (await call(app, "GET", "/api/me/email", undefined, page)).json()).toEqual({ email: null });

    const token = tokenIn(sender.sent[0]);
    expect(await (await call(app, "POST", "/auth/email/verify", { token })).json()).toEqual({ email: "owner@example.com" });
    expect(await (await call(app, "GET", "/api/me/email", undefined, page)).json()).toEqual({ email: "owner@example.com" });
    expect((await call(app, "POST", "/auth/email/verify", { token })).status).toBe(400);
  });

  it("takes the password again, or the token for a person without one, and only from the page's sign-in", async () => {
    const sender = mailbox();
    const tAddress = unique("t");
    const aAddress = unique("a");
    const { owner, app } = await setUp(sender);
    const page = await session(app, { handle: owner.handle, password: PASSWORD });
    expect((await call(app, "POST", "/api/me/email", { email: aAddress, password: "a wrong guess" }, page)).status).toBe(400);
    expect((await call(app, "POST", "/api/me/email", { email: aAddress, token: "pier_usr_not-the-token" }, page)).status).toBe(400);
    expect((await call(app, "POST", "/api/me/email", { email: "not an address", password: PASSWORD }, page)).status).toBe(400);
    const byToken = await call(app, "POST", "/api/me/email", { email: aAddress, password: PASSWORD }, undefined, { authorization: `Bearer ${owner.token}` });
    expect(byToken.status).toBe(403);
    expect(sender.sent).toHaveLength(0);

    // A person who signs in with their token alone confirms with it.
    const tokenOnly = await inTx((tx) => createActor(tx, "human"));
    const theirs = await session(app, { token: tokenOnly.token });
    expect((await call(app, "POST", "/api/me/email", { email: tAddress, password: PASSWORD }, theirs)).status).toBe(400);
    expect((await call(app, "POST", "/api/me/email", { email: tAddress, token: tokenOnly.token }, theirs)).status).toBe(200);
    expect(sender.sent.at(-1)!.to).toBe(tAddress);
  });

  it("keeps the old address until the new one is verified, then tells the old one", async () => {
    const sender = mailbox();
    const newAddress = unique("new");
    const oldAddress = unique("old");
    const { owner, app } = await setUp(sender);
    const page = await withAddress(app, sender.sent, owner.handle, oldAddress);
    expect((await call(app, "POST", "/api/me/email", { email: newAddress, password: PASSWORD }, page)).status).toBe(200);
    expect(await emailOfRow(owner.id)).toBe(oldAddress);
    expect((await call(app, "POST", "/auth/email/verify", { token: tokenIn(sender.sent.at(-1)) })).status).toBe(200);
    expect(await emailOfRow(owner.id)).toBe(newAddress);
    await settle();
    expect(sender.sent.at(-1)).toMatchObject({ to: oldAddress, subject: "Your Pier email address was changed" });
  });

  it("is removed only with the password, and a link sent before removing does not work after it, even for the same address again", async () => {
    const sender = mailbox();
    const bAddress = unique("b");
    const aAddress = unique("a");
    const { owner, app } = await setUp(sender);
    const page = await withAddress(app, sender.sent, owner.handle, aAddress);
    // A second link to another address, still unopened.
    expect((await call(app, "POST", "/api/me/email", { email: bAddress, password: PASSWORD }, page)).status).toBe(200);
    const pending = tokenIn(sender.sent.at(-1));

    expect((await call(app, "POST", "/api/me/email/remove", { password: "a wrong guess" }, page)).status).toBe(400);
    expect(await (await call(app, "POST", "/api/me/email/remove", { password: PASSWORD }, page)).json()).toEqual({ email: null });
    expect(await emailOfRow(owner.id)).toBeNull();
    expect((await call(app, "POST", "/auth/email/verify", { token: pending })).status).toBe(400);

    // Bound again to the first address: the old link to it still does not work.
    const before = tokenIn(sender.sent[0]);
    expect((await call(app, "POST", "/api/me/email", { email: aAddress, password: PASSWORD }, page)).status).toBe(200);
    expect((await call(app, "POST", "/auth/email/verify", { token: before })).status).toBe(400);
    expect((await call(app, "POST", "/auth/email/verify", { token: tokenIn(sender.sent.at(-1)) })).status).toBe(200);
  });

  it("is not verified once the password was set meanwhile, even by the server command", async () => {
    const sender = mailbox();
    const aAddress = unique("a");
    const { owner, app } = await setUp(sender);
    const page = await session(app, { handle: owner.handle, password: PASSWORD });
    expect((await call(app, "POST", "/api/me/email", { email: aAddress, password: PASSWORD }, page)).status).toBe(200);
    await inTx((tx) => setPassword(tx, owner.handle, PASSWORD));
    expect((await call(app, "POST", "/auth/email/verify", { token: tokenIn(sender.sent.at(-1)) })).status).toBe(400);
  });

  it("belongs to one account: a second one cannot verify it", async () => {
    const sender = mailbox();
    const sharedAddress = unique("shared");
    const { owner, app } = await setUp(sender);
    await withAddress(app, sender.sent, owner.handle, sharedAddress);
    const other = await inTx((tx) => createActor(tx, "human"));
    const theirs = await session(app, { token: other.token });
    expect((await call(app, "POST", "/api/me/email", { email: sharedAddress, token: other.token }, theirs)).status).toBe(200);
    const verified = await call(app, "POST", "/auth/email/verify", { token: tokenIn(sender.sent.at(-1)) });
    expect(verified.status).toBe(400);
    expect(await emailOfRow(other.id)).toBeNull();
  });
});

/** Everything about an answer that could tell one request from another. */
async function shape(response: Response) {
  return { status: response.status, body: await response.text(), headers: [...response.headers.entries()] };
}

describe("forgotten password", () => {
  it("answers the same whether the person is unknown, has no address, has one, or asked too often", async () => {
    const sender = mailbox();
    const address = unique("owner");
    const { owner, app } = await setUp(sender);
    const noAddress = await inTx((tx) => createActor(tx, "human"));
    await withAddress(app, sender.sent, owner.handle, address);
    sender.sent.length = 0;

    const unknown = await shape(await call(app, "POST", "/auth/password/forgot", { login: "nobody-here" }));
    const none = await shape(await call(app, "POST", "/auth/password/forgot", { login: noAddress.handle }));
    const known = await shape(await call(app, "POST", "/auth/password/forgot", { login: owner.handle }));
    expect(none).toEqual(unknown);
    expect(known).toEqual(unknown);
    expect(known.headers.some(([name]) => name === "retry-after")).toBe(false);
    await settle();
    expect(sender.sent.map((email) => email.to)).toEqual([address]);
    expect(sender.sent[0]!.text).toContain(`${OWN}/#reset-password=`);

    // By the address too; the limit is the person's, whichever names them.
    await call(app, "POST", "/auth/password/forgot", { login: address.toUpperCase() });
    await call(app, "POST", "/auth/password/forgot", { login: `@${owner.handle}` });
    await settle();
    expect(sender.sent).toHaveLength(3);
    const limited = await shape(await call(app, "POST", "/auth/password/forgot", { login: owner.handle }));
    expect(limited).toEqual(unknown);
    await settle();
    expect(sender.sent).toHaveLength(3);
  });

  it("sets a new password once by the link, signs out every browser, and signs nobody in", async () => {
    const sender = mailbox();
    const address = unique("owner");
    const { owner, app } = await setUp(sender);
    const page = await withAddress(app, sender.sent, owner.handle, address);
    await call(app, "POST", "/auth/password/forgot", { login: owner.handle });
    await settle();
    const token = tokenIn(sender.sent.at(-1));

    expect((await call(app, "POST", "/auth/password/reset", { token, password: "short" })).status).toBe(400);
    const reset = await call(app, "POST", "/auth/password/reset", { token, password: NEW_PASSWORD });
    expect(await reset.json()).toEqual({ ok: true });
    expect(reset.headers.get("set-cookie")).toBeNull();
    expect((await call(app, "GET", "/api/me", undefined, page)).status).toBe(401);
    expect(await login(app, { handle: owner.handle, password: PASSWORD })).toMatchObject({ status: 401 });
    await session(app, { handle: owner.handle, password: NEW_PASSWORD });

    expect((await call(app, "POST", "/auth/password/reset", { token, password: "yet another passphrase" })).status).toBe(400);
  });

  it("refuses an expired link, and one sent before the address was removed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sender = mailbox();
    const address = unique("owner");
    const { owner, app } = await setUp(sender);
    const page = await withAddress(app, sender.sent, owner.handle, address);
    await call(app, "POST", "/auth/password/forgot", { login: owner.handle });
    await settle();
    const token = tokenIn(sender.sent.at(-1));
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect((await call(app, "POST", "/auth/password/reset", { token, password: NEW_PASSWORD })).status).toBe(400);
    vi.useRealTimers();

    await call(app, "POST", "/auth/password/forgot", { login: owner.handle });
    await settle();
    const fresh = tokenIn(sender.sent.at(-1));
    const again = await session(app, { handle: owner.handle, password: PASSWORD });
    expect(page).toBeDefined();
    expect((await call(app, "POST", "/api/me/email/remove", { password: PASSWORD }, again)).status).toBe(200);
    expect((await call(app, "POST", "/auth/password/reset", { token: fresh, password: NEW_PASSWORD })).status).toBe(400);
  });

  it("is no way around two-factor sign-in: after a reset, signing in still takes a code", async () => {
    const sender = mailbox();
    const address = unique("owner");
    const { owner, app } = await setUp(sender);
    const page = await withAddress(app, sender.sent, owner.handle, address);
    const setup = (await (await call(app, "POST", "/api/me/two-factor/setup", {}, page)).json()) as TwoFactorSetupResponse;
    const code = () => totpCode(base32Decode(setup.secret)!, stepAt(new Date()));
    expect((await call(app, "POST", "/api/me/two-factor/enable", { secret: setup.secret, code: code(), password: PASSWORD }, page)).status).toBe(200);

    await call(app, "POST", "/auth/password/forgot", { login: owner.handle });
    await settle();
    expect((await call(app, "POST", "/auth/password/reset", { token: tokenIn(sender.sent.at(-1)), password: NEW_PASSWORD })).status).toBe(200);
    expect(await login(app, { handle: owner.handle, password: NEW_PASSWORD })).toEqual({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    const [row] = await database.db.select({ totpSecret: actors.totpSecret }).from(actors).where(eq(actors.id, owner.id));
    expect(row!.totpSecret).not.toBeNull();
  });
});

describe("helpers", () => {
  it("normalizes addresses and refuses what is not one", () => {
    expect(normalizeEmail("  A@Example.com ")).toBe("a@example.com");
    expect(normalizeEmail("nope")).toBeUndefined();
    expect(normalizeEmail("a b@example.com")).toBeUndefined();
  });

  it("links to https for a public name and http for loopback", () => {
    expect(linkOrigin("pier.example.com")).toBe("https://pier.example.com");
    expect(linkOrigin("127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(linkOrigin("localhost:5173")).toBe("http://localhost:5173");
  });
});
