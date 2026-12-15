import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { LoginResponse, MeResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { actors, pushSubscriptions, webSessions } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import { InvalidRequestError } from "../errors.ts";
import { hashPassword, setPassword, verifyPassword } from "./passwords.ts";
import { startCheckedSession } from "./twoFactor.ts";
import { noTwoFactorKey } from "./twoFactorKey.ts";
import { isOwnOrigin, isTrustedHost, sessionHash, startWebSession, type WebSession } from "./webSessions.ts";

let database: Database;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  database = await createPgliteDatabase();
  app = createApp({ db: database.db, isDraining: () => false });
});
afterAll(async () => {
  await database.close();
});

const HOST = "127.0.0.1:3000";
const OWN = `http://${HOST}`;
const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const PASSWORD = "correct horse battery";

async function seedWithPassword(): Promise<Workspace> {
  const workspace = await inTx(seedWorkspace);
  await inTx((tx) => setPassword(tx, workspace.owner.handle, PASSWORD));
  return workspace;
}

/** What the page sends for a sign-in: the cookie, and its own half in a header. */
const signedIn = (session: WebSession): Record<string, string> => ({ cookie: `pier_session=${session.cookie}`, "x-pier-session-key": session.key });

const meWith = (headers: Record<string, string>) => app.request(`${OWN}/api/me`, { headers: { host: HOST, ...headers } });

function request(method: string, path: string, options: { body?: unknown; session?: WebSession; origin?: string | null } = {}) {
  const origin = options.origin === undefined ? OWN : options.origin;
  return app.request(`${OWN}${path}`, {
    method,
    headers: {
      host: HOST,
      ...(origin === null ? {} : { origin }),
      ...(options.session === undefined ? {} : signedIn(options.session)),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: options.body === undefined ? null : JSON.stringify(options.body),
  });
}

/** The session cookie a login set, as a `Cookie` header, and the attributes it was set with. */
function cookieOf(response: Response): { header: string; attributes: string } {
  const set = response.headers.get("set-cookie") ?? "";
  const [pair = "", ...attributes] = set.split(";").map((part) => part.trim());
  return { header: pair, attributes: attributes.join("; ") };
}

describe("signing the web page in", () => {
  it("refuses a handle's password after 5 failures, until the window passes, checks 4 at once at most, and still takes a token", async () => {
    const { owner } = await seedWithPassword();
    // An app of its own, so no other test's failures count here.
    const fresh = createApp({ db: database.db, isDraining: () => false });
    const login = (body: unknown) =>
      fresh.request(`${OWN}/auth/login`, {
        method: "POST",
        headers: { host: HOST, origin: OWN, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) expect((await login({ handle: owner.handle, password: "a wrong guess" })).status).toBe(401);

      // Refused before the password is checked, the right one included.
      const locked = await login({ handle: owner.handle, password: PASSWORD });
      expect(locked.status).toBe(429);
      expect(locked.headers.get("retry-after")).toBe("900");
      expect(((await locked.json()) as { error: { code: string } }).error.code).toBe("TOO_MANY_ATTEMPTS");
      expect((await login({ token: owner.token })).status).toBe(200);

      vi.setSystemTime(Date.now() + 15 * 60_000);
      expect((await login({ handle: owner.handle, password: PASSWORD })).status).toBe(200);

      const atOnce = await Promise.all(Array.from({ length: 8 }, (_, k) => login({ handle: `nobody${k}`, password: "a wrong guess" })));
      expect(atOnce.map((response) => response.status).toSorted()).toEqual([401, 401, 401, 401, 429, 429, 429, 429]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("with a password sets an HttpOnly, SameSite=Strict cookie that then stands for the person, until they sign out", async () => {
    const { owner } = await seedWithPassword();

    const login = await request("POST", "/auth/login", { body: { handle: `@${owner.handle.toUpperCase()}`, password: PASSWORD } });

    expect(login.status).toBe(200);
    const answer = (await login.json()) as LoginResponse;
    expect(answer.actor.handle).toBe(owner.handle);
    expect(answer.session_key).toMatch(/^pier_sky_/);
    const { header, attributes } = cookieOf(login);
    expect(header).toMatch(/^pier_session=pier_ses_/);
    expect(attributes).toContain("HttpOnly");
    expect(attributes).toContain("SameSite=Strict");
    expect(attributes).not.toContain("Secure");
    const session = { cookie: header.slice("pier_session=".length), key: answer.session_key };

    const me = await request("GET", "/api/me", { session, origin: null });
    expect([me.status, ((await me.json()) as MeResponse).actor.id]).toEqual([200, owner.id]);
    const out = await request("POST", "/auth/logout", { session });
    expect(cookieOf(out).header).toBe("pier_session=");
    expect((await request("GET", "/api/me", { session })).status).toBe(401);
  });

  it("refuses the same way a wrong password, a handle with none, an agent, and an unknown handle", async () => {
    const { owner, agent } = await seedWithPassword();
    const other = await inTx(seedWorkspace);

    for (const body of [
      { handle: owner.handle, password: "wrong horse battery" },
      { handle: other.owner.handle, password: PASSWORD },
      { handle: agent.handle, password: PASSWORD },
      { handle: "nobody-here", password: PASSWORD },
      { token: agent.token },
      { token: "pier_usr_made-up" },
    ]) {
      const refused = await request("POST", "/auth/login", { body });
      expect([refused.status, refused.headers.get("set-cookie")], JSON.stringify(body)).toEqual([401, null]);
    }
    expect((await request("POST", "/auth/login", { body: { handle: owner.handle } })).status).toBe(400);
  });

  it("with a person's API token, too: the page then holds the cookie, not the token", async () => {
    const { owner } = await inTx(seedWorkspace);

    const login = await request("POST", "/auth/login", { body: { token: owner.token } });

    expect(login.status).toBe(200);
    const session = { cookie: cookieOf(login).header.slice("pier_session=".length), key: ((await login.json()) as LoginResponse).session_key };
    expect((await request("GET", "/api/me", { session })).status).toBe(200);
  });

  it("takes neither half of a sign-in alone: another port of this host gets the cookie, never the page's key", async () => {
    const { owner } = await inTx(seedWorkspace);
    const session = await inTx((tx) => startWebSession(tx, owner.id));
    const other = await inTx((tx) => startWebSession(tx, owner.id));

    expect((await meWith(signedIn(session))).status).toBe(200);
    for (const headers of [
      { cookie: `pier_session=${session.cookie}` },
      { "x-pier-session-key": session.key },
      signedIn({ cookie: session.cookie, key: other.key }),
      signedIn({ cookie: session.cookie, key: "" }),
    ]) {
      expect((await meWith(headers)).status, JSON.stringify(headers)).toBe(401);
    }
  });

  it("takes changes by cookie only from this server's own page; a token needs no Origin", async () => {
    const { owner, channelName } = await inTx(seedWorkspace);
    const session = await inTx((tx) => startWebSession(tx, owner.id));
    const send = (origin: string | null) =>
      request("POST", `/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`, { session, origin, body: { content: "hi" } });

    for (const origin of [null, "http://evil.example", "http://127.0.0.1:4000"]) {
      expect((await send(origin)).status, String(origin)).toBe(403);
    }
    expect((await send(OWN)).status).toBe(201);
    expect((await request("POST", "/auth/login", { origin: "http://evil.example", body: { token: owner.token } })).status).toBe(403);
    // A name rebound to this machine: its Origin and Host agree, and are both the other site's.
    const rebound = await app.request("http://attacker.example:3000/auth/login", {
      method: "POST",
      headers: { host: "attacker.example:3000", origin: "http://attacker.example:3000", "content-type": "application/json" },
      body: JSON.stringify({ token: owner.token }),
    });
    expect(rebound.status).toBe(403);
    expect(isOwnOrigin("http://pier.example.com", "pier.example.com")).toBe(false);
    expect(isTrustedHost("pier.example.com:443", "other.example, pier.example.com")).toBe(true);
    expect(isOwnOrigin("http://[::1]:3000", "[::1]:3000")).toBe(true);
    const byToken = await app.request(`/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "from the CLI" }),
    });
    expect(byToken.status).toBe(201);
  });

  it("lets only this server's page, or the person at the address bar, read by cookie", async () => {
    const { owner, channelName } = await inTx(seedWorkspace);
    const session = await inTx((tx) => startWebSession(tx, owner.id));
    // Reading what is unread marks it read: another port of this machine is the same site, so its page has the cookie.
    const read = (headers: Record<string, string>) =>
      app.request(`${OWN}/api/conversations/${encodeURIComponent(`#${channelName}`)}/messages?unread=true`, { headers: { host: HOST, ...signedIn(session), ...headers } });

    for (const headers of [{ "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, { origin: "http://127.0.0.1:4000" }]) {
      expect((await read(headers)).status, JSON.stringify(headers)).toBe(403);
    }
    for (const headers of [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}, { origin: OWN, "sec-fetch-site": "same-origin" }]) {
      expect((await read(headers)).status, JSON.stringify(headers)).toBe(200);
    }
  });

  it("refuses a sign-in body too large to be one before reading it as JSON", async () => {
    const { owner } = await seedWithPassword();

    expect((await request("POST", "/auth/login", { body: { handle: owner.handle, password: "a".repeat(100_000) } })).status).toBe(413);
    // Sent in chunks, with no length given up front.
    const chunked = new ReadableStream({
      start(controller) {
        for (let k = 0; k < 20; k += 1) controller.enqueue(new TextEncoder().encode("x".repeat(1_024)));
        controller.close();
      },
    });
    const streamed = await app.request(`${OWN}/auth/login`, {
      method: "POST",
      headers: { host: HOST, origin: OWN, "content-type": "application/json" },
      body: chunked,
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(413);
    expect((await request("POST", "/auth/login", { body: { handle: owner.handle, password: PASSWORD } })).status).toBe(200);
  });

  it("issues no session for a password that changed while it was being checked", async () => {
    const { owner } = await seedWithPassword();
    const [checked] = await database.db.select({ hash: actors.passwordHash }).from(actors).where(eq(actors.id, owner.id));
    await inTx((tx) => setPassword(tx, owner.handle, "a new password, set meanwhile"));

    const firstFactor = { passwordHash: checked?.hash ?? "" };
    expect(await startCheckedSession(database.db, { actorId: owner.id, firstFactor, code: undefined, key: noTwoFactorKey })).toEqual({ kind: "changed" });
    expect(await database.db.select().from(webSessions).where(eq(webSessions.actorId, owner.id))).toEqual([]);
  });

  it("ends when the session expires, and when the password changes", async () => {
    const { owner } = await seedWithPassword();
    const expired = await inTx((tx) => startWebSession(tx, owner.id, new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000)));
    const current = await inTx((tx) => startWebSession(tx, owner.id));

    expect((await request("GET", "/api/me", { session: expired })).status).toBe(401);
    expect((await request("GET", "/api/me", { session: current })).status).toBe(200);
    await inTx((tx) => setPassword(tx, owner.handle, "another long one"));
    expect((await request("GET", "/api/me", { session: current })).status).toBe(401);
    expect(await database.db.select().from(webSessions)).not.toContainEqual(expect.objectContaining({ actorId: owner.id }));
  });
});

const DAY = 24 * 60 * 60 * 1_000;
const sessionIdOf = async (session: WebSession) =>
  (await database.db.select({ id: webSessions.id }).from(webSessions).where(eq(webSessions.tokenHash, sessionHash(session))))[0]?.id;
/** A live subscription of `installation` under the sign-in, as the push settings route saves one. */
async function subscribed(session: WebSession, installation = randomUUID(), expiresAt: Date | null = null) {
  const sessionId = await sessionIdOf(session);
  await database.db.insert(pushSubscriptions).values({
    sessionId: sessionId!, installation, endpoint: `https://web.push.apple.com/${randomUUID()}`, p256dh: "k", auth: "a", subject: OWN, preview: true, expiresAt,
  });
  return installation;
}
const holderOf = async (installation: string) =>
  (await database.db.select({ sessionId: pushSubscriptions.sessionId }).from(pushSubscriptions).where(eq(pushSubscriptions.installation, installation))).map((row) => row.sessionId);
async function again(body: object, previous?: WebSession) {
  const response = await request("POST", "/auth/login", { body, ...(previous === undefined ? {} : { session: previous }) });
  const answer = (await response.json()) as LoginResponse;
  return { status: response.status, answer, session: { cookie: cookieOf(response).header.slice("pier_session=".length), key: answer.session_key } };
}

describe("signing in again on a device", () => {
  it("before the sign-in ends keeps this installation's notifications, only this one, and the old sign-in until it ends", async () => {
    const { owner } = await seedWithPassword();
    const previous = await inTx((tx) => startWebSession(tx, owner.id, new Date(Date.now() - 25 * DAY)));
    const [phone, otherTab] = [await subscribed(previous), await subscribed(previous)];
    const me = (await (await request("GET", "/api/me", { session: previous, origin: null })).json()) as MeResponse;
    expect(Date.parse(me.session_expires_at!) - Date.now()).toBeLessThan(5 * DAY + 60_000);

    const renewed = await again({ handle: owner.handle, password: PASSWORD, push_installation: phone }, previous);

    expect([renewed.status, renewed.answer.push_kept]).toEqual([200, true]);
    expect(await holderOf(phone)).toEqual([await sessionIdOf(renewed.session)]);
    expect(await holderOf(otherTab)).toEqual([await sessionIdOf(previous)]);
    expect((await request("GET", "/api/me", { session: previous })).status).toBe(200);
    const after = (await (await request("GET", "/api/me", { session: renewed.session, origin: null })).json()) as MeResponse;
    expect(Date.parse(after.session_expires_at!) - Date.now()).toBeGreaterThan(29 * DAY);
  });

  it("keeps them with an API token too, and says nothing about them when the page did not ask", async () => {
    const { owner } = await inTx(seedWorkspace);
    const previous = await inTx((tx) => startWebSession(tx, owner.id));
    const phone = await subscribed(previous);

    expect((await again({ token: owner.token })).answer.push_kept).toBeUndefined();
    const renewed = await again({ token: owner.token, push_installation: phone }, previous);
    expect(renewed.answer.push_kept).toBe(true);
    expect(await holderOf(phone)).toEqual([await sessionIdOf(renewed.session)]);
  });

  it("does not keep them for an ended sign-in, another person's, a lapsed subscription, or a wrong password", async () => {
    const { owner } = await seedWithPassword();
    const other = await inTx(seedWorkspace);
    const theirs = await inTx((tx) => startWebSession(tx, other.owner.id));
    const lapsedOn = await inTx((tx) => startWebSession(tx, owner.id));
    const live = await inTx((tx) => startWebSession(tx, owner.id));
    // Started last: starting a sign-in drops every ended one.
    const ended = await inTx((tx) => startWebSession(tx, owner.id, new Date(Date.now() - 31 * DAY)));
    const [theirPhone, lapsed, phone, endedPhone] = [
      await subscribed(theirs), await subscribed(lapsedOn, randomUUID(), new Date(Date.now() - 1_000)), await subscribed(live), await subscribed(ended),
    ];

    const wrong = await request("POST", "/auth/login", { body: { handle: owner.handle, password: "wrong horse battery", push_installation: phone }, session: live });
    expect(wrong.status).toBe(401);
    expect(await holderOf(phone)).toEqual([await sessionIdOf(live)]);
    expect((await request("GET", "/api/me", { session: live })).status).toBe(200);

    const login = { handle: owner.handle, password: PASSWORD };
    expect((await again({ ...login, push_installation: endedPhone }, ended)).answer.push_kept).toBe(false);
    expect(await holderOf(endedPhone)).toEqual([]);
    expect((await again({ ...login, push_installation: theirPhone }, theirs)).answer.push_kept).toBe(false);
    expect(await holderOf(theirPhone)).toEqual([await sessionIdOf(theirs)]);
    expect((await again({ ...login, push_installation: lapsed }, lapsedOn)).answer.push_kept).toBe(false);
    // Without the page's sign-in along there is nothing to renew.
    expect((await again({ ...login, push_installation: phone })).answer.push_kept).toBeUndefined();
    expect(await holderOf(phone)).toEqual([await sessionIdOf(live)]);
    expect((await request("POST", "/auth/login", { body: { ...login, push_installation: "not-a-uuid" } })).status).toBe(400);
  });

  it("tells a token's request nothing about a sign-in's end", async () => {
    const { owner } = await inTx(seedWorkspace);
    const me = await app.request(`${OWN}/api/me`, { headers: { host: HOST, authorization: `Bearer ${owner.token}` } });
    expect((await me.json()) as MeResponse).not.toHaveProperty("session_expires_at");
  });
});

describe("passwords", () => {
  it("are stored salted, check only against themselves, and must be long enough and a person's", async () => {
    const { agent, owner } = await inTx(seedWorkspace);
    const [one, two] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);

    expect(one).not.toBe(two);
    expect(one).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, one)).toBe(true);
    expect(await verifyPassword(`${PASSWORD} `, one)).toBe(false);
    expect(await verifyPassword(PASSWORD, "plain text")).toBe(false);
    await expect(inTx((tx) => setPassword(tx, owner.handle, "short"))).rejects.toThrow(InvalidRequestError);
    await expect(inTx((tx) => setPassword(tx, agent.handle, PASSWORD))).rejects.toThrow(/Agents sign in with tokens/);
  });
});
