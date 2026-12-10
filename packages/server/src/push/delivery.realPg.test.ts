import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID, type ECDH } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SESSION_COOKIE, SESSION_KEY_HEADER, type TaskPush } from "@pier/shared/protocol";
import { sessionHash, startWebSession } from "../auth/webSessions.ts";
import { createActor, createConversation, createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { conversationMembers, pushDeliveries, pushSubscriptions, webSessions } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { deliverNextPush } from "./delivery.ts";
import { MAX_INSTALLATIONS_PER_ACTOR, MAX_INSTALLATIONS_PER_SESSION } from "./subscriptions.ts";

const endpointFor = (id: string) => `https://web.push.apple.com/${id}`;

let server: RealPgDatabase;
beforeAll(async () => { server = await createRealPgDatabase(); });
afterAll(async () => { await server?.drop(); });

// A browser receives a single aes128gcm record (RFC 8291). Only its private key opens it.
function openRecord(body: Buffer, curve: ECDH, auth: Buffer): TaskPush {
  const sender = body.subarray(21, 21 + body[20]!);
  const secret = curve.computeSecret(sender);
  const ikm = hkdfSync("sha256", secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), curve.getPublicKey(), sender]), 32);
  const salt = body.subarray(0, 16);
  const derive = (label: string, length: number) => Buffer.from(hkdfSync("sha256", Buffer.from(ikm), salt, Buffer.from(`Content-Encoding: ${label}\0`), length));
  const decipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(21 + sender.length, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return JSON.parse(plain.subarray(0, -1).toString("utf8")) as TaskPush;
}

it("delivers the current request once per eligible installation and rechecks transfer, access and sign-out", async () => {
  const { db } = server.connect();
  const ws = await db.transaction(seedWorkspace);
  const app = createApp({ db, isDraining: () => false });
  const api = apiClient(app);
  const host = { host: "localhost", origin: "http://localhost" };
  const device = async (preview: boolean) => {
    const login = await db.transaction(tx => startWebSession(tx, ws.owner.id));
    const headers = { ...host, cookie: `${SESSION_COOKIE}=${login.cookie}`, [SESSION_KEY_HEADER]: login.key };
    const installation = randomUUID();
    const endpoint = endpointFor(installation);
    const curve = createECDH("prime256v1");
    const p256dh = curve.generateKeys().toString("base64url");
    const auth = randomBytes(16);
    const path = `/api/push/installations/${installation}`;
    const body = { preview, subscription: { endpoint, keys: { auth: auth.toString("base64url"), p256dh } } };
    expect((await api.call(ws.owner.token, "PUT", path, { body, headers })).status).toBe(403);
    expect((await api.call(undefined, "PUT", path, { body, headers: { ...headers, origin: "https://elsewhere.invalid" } })).status).toBe(403);
    expect((await api.call(undefined, "PUT", path, {
      headers, body: { ...body, subscription: { ...body.subscription, endpoint: "https://other.example/unsupported" } },
    })).status).toBe(400);
    const { publicKey } = (await api.call<{ publicKey: string }>(undefined, "GET", path, { headers })).body;
    expect((await api.call(undefined, "PUT", path, { body, headers })).status).toBe(200);
    expect((await api.call(undefined, "PUT", path, { body, headers })).status).toBe(200);
    return { endpoint, curve, auth, headers, publicKey, installation };
  };
  const [phone, tablet] = await Promise.all([device(false), device(true)]);
  expect(phone.publicKey).toBe(tablet.publicKey);
  // Asked of someone else, the request leaves the owner: an agent, since an approval is only ever the owner's.
  const alternate = await db.transaction(tx => createActor(tx, "agent"));
  const room = await db.transaction(tx => createConversation(tx, { kind: "private" }, [ws.owner.id, ws.agent.id, alternate.id]));
  const task = (await api.createTask(ws.owner, { title: "Review", assignee: ws.agent.handle, home: `#${room.name}` })).body.task;
  const change = async (body: object) => expect((await api.updateTask(ws.agent, task.ref, body)).status).toBe(200);
  await change({ status: "in_progress" });
  const received: TaskPush[] = [];
  let status = 201;
  const transport: typeof fetch = async (url, init) => {
    const recipient = [phone, tablet].find(d => d.endpoint === url)!;
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toContain(`k=${phone.publicKey}`);
    received.push(openRecord(Buffer.from(init!.body as Uint8Array), recipient.curve, recipient.auth));
    return new Response(null, { status });
  };
  const drain = async () => { while (await deliverNextPush(db, transport)) { /* drain */ } };
  const ask = { status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: "🚀".repeat(90) };
  await change(ask);
  expect(await db.select().from(pushDeliveries)).toHaveLength(2);
  await change({ waiting_note: "Updated question" });
  expect(await db.select().from(pushDeliveries)).toHaveLength(2);
  await change({ waiting_on: "answer", waiting_for: alternate.handle });
  expect(await db.select().from(pushDeliveries)).toHaveLength(0);
  await drain();
  expect(received).toHaveLength(0);
  await change({ status: "in_progress" });
  await change(ask);
  // Reading the conversation leaves the one outstanding approval on both badges.
  expect((await api.read(ws.owner, task.ref)).status).toBe(200);
  await Promise.all([drain(), drain()]);
  expect(received).toHaveLength(2);
  expect(received.find(p => p.installation === phone.installation)?.title).toBe("Pier 有待处理事项");
  expect(received.find(p => p.installation === phone.installation)).not.toHaveProperty("body");
  expect(received.find(p => p.installation === tablet.installation)?.body).toBe("🚀".repeat(80));
  expect(received.every(p => p.actorId === ws.owner.id && p.ref === task.ref && p.badge === 1)).toBe(true);

  await change({ waiting_on: "answer", waiting_note: "Which release?" });
  expect((await app.request("/auth/logout", { method: "POST", headers: phone.headers })).status).toBe(200);
  await drain();
  expect(received).toHaveLength(3);
  expect(received[2]).toMatchObject({ title: `@${ws.agent.handle} requests an answer · ${task.ref}`, installation: tablet.installation });
  await change({ waiting_note: "Is it ready?" });
  await db.delete(conversationMembers).where(and(eq(conversationMembers.actorId, ws.owner.id), eq(conversationMembers.conversationId, room.id)));
  await drain();
  expect(received).toHaveLength(3);

  await db.insert(conversationMembers).values({ actorId: ws.owner.id, conversationId: room.id });
  await change({ waiting_note: "Try again after a temporary outage" });
  status = 503;
  await drain();
  expect(received).toHaveLength(4);
  expect(await db.select().from(pushDeliveries)).toHaveLength(1);
  await change({ waiting_for: alternate.handle });
  await change({ waiting_for: ws.owner.handle, waiting_note: "Replacement request" });
  status = 201;
  await db.update(pushDeliveries).set({ dueAt: new Date(0) });
  await drain();
  expect(received).toHaveLength(5);
  expect(received.at(-1)?.body).toBe("Replacement request");

  await change({ waiting_note: "Last attempt" });
  status = 410;
  await drain();
  expect(received).toHaveLength(6);
  expect(await db.select().from(pushSubscriptions)).toHaveLength(0);
});

it("shares the account limit across sign-ins and keeps existing installations renewable at capacity", async () => {
  const { db } = server.connect();
  const person = await db.transaction(tx => createActor(tx, "human"));
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const keys = { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") };
  const signIn = async () => {
    const login = await db.transaction(tx => startWebSession(tx, person.id));
    const [session] = await db.select({ id: webSessions.id }).from(webSessions).where(eq(webSessions.tokenHash, sessionHash(login)));
    const headers = { host: "localhost", origin: "http://localhost", cookie: `${SESSION_COOKIE}=${login.cookie}`, [SESSION_KEY_HEADER]: login.key };
    const register = (installation: string, url = endpointFor(installation)) => api.call(undefined, "PUT", `/api/push/installations/${installation}`, {
      headers, body: { preview: true, subscription: { endpoint: url, keys } },
    });
    return { id: session!.id, register };
  };

  // Start one below the account limit, using full sign-ins plus one partially filled sign-in.
  const sessions = [];
  const existing = [];
  for (let remaining = MAX_INSTALLATIONS_PER_ACTOR - 1; remaining > 0; remaining -= MAX_INSTALLATIONS_PER_SESSION) {
    const session = await signIn();
    sessions.push(session);
    const devices = Array.from({ length: Math.min(remaining, MAX_INSTALLATIONS_PER_SESSION) }, () => {
      const installation = randomUUID();
      return { sessionId: session.id, installation, endpoint: endpointFor(installation), ...keys, subject: "https://pier.example", preview: false };
    });
    await db.insert(pushSubscriptions).values(devices);
    existing.push(...devices);
  }
  const fullSession = sessions[0]!;
  const established = existing[0]!;
  expect((await fullSession.register(randomUUID())).status).toBe(400);

  const second = await signIn();
  const statuses = await Promise.all([sessions.at(-1)!.register(randomUUID()), second.register(randomUUID())]);
  expect(statuses.map(response => response.status).toSorted()).toEqual([200, 400]);
  expect((await fullSession.register(established.installation)).status).toBe(200);
  expect((await fullSession.register(established.installation, endpointFor(randomUUID()))).status).toBe(200);

  await db.update(pushSubscriptions).set({ expiresAt: new Date(0) }).where(eq(pushSubscriptions.installation, established.installation));
  expect((await fullSession.register(randomUUID())).status).toBe(200);
  expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.installation, established.installation))).toHaveLength(0);
});
