import { createHmac } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SESSION_KEY_HEADER, type GithubSecretResponse, type GithubSetupResponse, type LoginResponse } from "@pier/shared/protocol";

import type { Database, DbPool } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { githubWebhookSecretFromEnv, MAX_WEBHOOK_BODY_BYTES, signatureMatches } from "../github/webhook.ts";
import { databaseWebhookSecretStore, githubWebhookKeys, type WebhookSecretStore } from "../github/webhookKeys.ts";
import { createApp } from "./app.ts";

/** Readable and low in entropy, so that the public snapshot's gitleaks scan does not take it for a key. */
const SECRET = "webhook-test-secret-not-a-real-one";
const sign = (body: string | Uint8Array, secret = SECRET): string => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

/** A delivery reads no database, and neither does refusing a request without a token or a session. */
const db = new Proxy({}, { get: () => { throw new Error("The database was read."); } }) as unknown as DbPool;
/** The environment's secret wins, so the stored one is never read. */
const unread: WebhookSecretStore = { load: () => { throw new Error("The stored secret was read."); }, replace: () => { throw new Error("Written."); }, remove: () => { throw new Error("Removed."); } };
const none: WebhookSecretStore = { load: async () => undefined, replace: () => { throw new Error("Written."); }, remove: async () => {} };
let rings = 0;
const ring = (): void => { rings += 1; };
const keys = githubWebhookKeys({ envSecret: SECRET, store: unread });
const withSecret = createApp({ db, isDraining: () => false, githubWebhook: { keys, ring } });
const without = createApp({ db, isDraining: () => false, githubWebhook: { keys: githubWebhookKeys({ envSecret: undefined, store: none }), ring } });

const deliver = (app: ReturnType<typeof createApp>, body: string, headers: Record<string, string>) =>
  app.request("/api/github/webhook", { method: "POST", body, headers: { "content-type": "application/json", ...headers } });

describe("POST /api/github/webhook", () => {
  const payload = JSON.stringify({ action: "completed", check_suite: { head_sha: "abc" }, repository: { full_name: "acme/web" } });

  it("rings for a signed delivery about a pull request, before any sign-in, and answers at once", async () => {
    const before = rings;
    for (const event of ["pull_request", "pull_request_review", "issue_comment", "check_suite"]) {
      const answer = await deliver(withSecret, payload, { "x-github-event": event, "x-hub-signature-256": sign(payload), "x-github-delivery": "d-1" });
      expect(answer.status, event).toBe(202);
      expect(await answer.text()).toBe("");
    }
    expect(rings - before).toBe(4);
  });

  it("answers GitHub's ping and other events without ringing", async () => {
    const before = rings;
    for (const event of ["ping", "push", "installation", ""]) {
      const answer = await deliver(withSecret, payload, { "x-github-event": event, "x-hub-signature-256": sign(payload) });
      expect(answer.status, event).toBe(202);
    }
    expect(rings).toBe(before);
  });

  it("refuses a delivery whose signature is missing, malformed, made with another secret, or of other bytes", async () => {
    const before = rings;
    const wrong = [
      {},
      { "x-hub-signature-256": "" },
      { "x-hub-signature-256": "sha1=" + "0".repeat(40) },
      { "x-hub-signature-256": sign(payload).slice(0, -2) },
      { "x-hub-signature-256": sign(payload, "another secret that is long") },
      { "x-hub-signature-256": sign(payload + " ") },
    ];
    for (const headers of wrong) {
      const answer = await deliver(withSecret, payload, { "x-github-event": "pull_request", ...headers });
      expect(answer.status).toBe(401);
      expect(await answer.json()).toEqual({ error: { code: "UNAUTHENTICATED", message: "The signature does not match." } });
    }
    expect(rings).toBe(before);
  });

  it("refuses a body over the limit before checking it", async () => {
    const big = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    const answer = await deliver(withSecret, big, { "x-github-event": "pull_request", "x-hub-signature-256": sign(big), "content-length": String(big.length) });
    expect(answer.status).toBe(413);
  });

  it("is not served without a secret: the path asks for a token as any other, before reading the body", async () => {
    const before = rings;
    const answer = await deliver(without, payload, { "x-github-event": "pull_request", "x-hub-signature-256": sign(payload) });
    expect(answer.status).toBe(401);
    expect(await answer.json()).toMatchObject({ error: { code: "UNAUTHENTICATED", message: expect.stringContaining("Authorization") } });
    const big = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    const large = await deliver(without, big, { "x-github-event": "pull_request", "content-length": String(big.length) });
    expect(large.status).toBe(401);
    expect(rings).toBe(before);
  });

  it("remembers when a delivery last passed and last failed the check, and nothing of what it carried", async () => {
    const quiet = githubWebhookKeys({ envSecret: SECRET, store: none });
    const app = createApp({ db, isDraining: () => false, githubWebhook: { keys: quiet, ring } });
    expect(await quiet.state()).toMatchObject({ source: "env", lastVerifiedAt: undefined, lastRejectedAt: undefined });
    await deliver(app, payload, { "x-github-event": "ping", "x-hub-signature-256": sign(payload) });
    const verified = await quiet.state();
    expect(verified.lastVerifiedAt).toBeInstanceOf(Date);
    expect(verified.lastRejectedAt).toBeUndefined();
    await deliver(app, payload, { "x-github-event": "ping", "x-hub-signature-256": sign(payload, "another secret that is long") });
    const both = await quiet.state();
    expect(both.lastVerifiedAt).toEqual(verified.lastVerifiedAt);
    expect(both.lastRejectedAt).toBeInstanceOf(Date);
    expect(Object.keys(both).toSorted()).toEqual(["lastRejectedAt", "lastVerifiedAt", "since", "source", "storedAt"]);
  });
});

describe("the webhook secret", () => {
  it("is read from PIER_GITHUB_WEBHOOK_SECRET, and a short one stops the server", () => {
    expect(githubWebhookSecretFromEnv({})).toBeUndefined();
    expect(githubWebhookSecretFromEnv({ PIER_GITHUB_WEBHOOK_SECRET: "  " })).toBeUndefined();
    expect(githubWebhookSecretFromEnv({ PIER_GITHUB_WEBHOOK_SECRET: ` ${SECRET}\n` })).toBe(SECRET);
    expect(() => githubWebhookSecretFromEnv({ PIER_GITHUB_WEBHOOK_SECRET: "short" })).toThrow(/at least 16/);
  });

  it("matches GitHub's documented example", () => {
    // docs.github.com, "Validating webhook deliveries": secret "It's a Secret to Everybody", payload "Hello, World!".
    const expected = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    expect(signatureMatches("It's a Secret to Everybody", new TextEncoder().encode("Hello, World!"), expected)).toBe(true);
    expect(signatureMatches("It's a Secret to Everybody", new TextEncoder().encode("Hello, World?"), expected)).toBe(false);
    expect(signatureMatches("It's a Secret to Everybody", new TextEncoder().encode("Hello, World!"), undefined)).toBe(false);
  });
});

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

describe("the owner's view of GitHub's webhook", () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let workspace: Workspace;
  let page: Record<string, string>;
  beforeAll(async () => {
    database = await createPgliteDatabase();
    const stored = githubWebhookKeys({ envSecret: undefined, store: databaseWebhookSecretStore(database.db) });
    app = createApp({ db: database.db, isDraining: () => false, githubWebhook: { keys: stored, ring } });
    workspace = await database.db.transaction((tx) => seedWorkspace(tx));
    const login = await app.request("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      body: JSON.stringify({ token: workspace.owner.token }),
    });
    const { session_key: sessionKey } = (await login.json()) as LoginResponse;
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    page = { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", cookie, [SESSION_KEY_HEADER]: sessionKey };
  });
  afterAll(async () => {
    await database?.close();
  });
  const setup = async (headers: Record<string, string>): Promise<GithubSetupResponse> => {
    const answer = await app.request("/api/github", { headers });
    expect(answer.status).toBe(200);
    return (await answer.json()) as GithubSetupResponse;
  };

  it("lets the owner in the page make a secret, shown once, that then checks deliveries, and remove it", async () => {
    expect(await setup(bearer(workspace.owner.token))).toMatchObject({ webhook_path: "/api/github/webhook", secret: "none", stored_at: null, last_verified_at: null });
    const made = await app.request("/api/github/secret", { method: "POST", headers: page });
    expect(made.status).toBe(201);
    expect(made.headers.get("cache-control")).toBe("no-store");
    const { secret, created_at: createdAt } = (await made.json()) as GithubSecretResponse;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await setup(page)).toMatchObject({ secret: "pier", stored_at: createdAt, last_verified_at: null, last_rejected_at: null });
    // Never shown again.
    expect(JSON.stringify(await setup(page))).not.toContain(secret);

    const body = JSON.stringify({ zen: "Keep it logically awesome." });
    expect((await deliver(app, body, { "x-github-event": "ping", "x-hub-signature-256": sign(body, secret) })).status).toBe(202);
    expect((await deliver(app, body, { "x-github-event": "ping", "x-hub-signature-256": sign(body) })).status).toBe(401);
    const seen = await setup(page);
    expect(seen.last_verified_at).not.toBeNull();
    expect(seen.last_rejected_at).not.toBeNull();

    // A new secret starts afresh, and the old one no longer opens the door.
    const renewed = (await (await app.request("/api/github/secret", { method: "POST", headers: page })).json()) as GithubSecretResponse;
    expect(renewed.secret).not.toBe(secret);
    expect(await setup(page)).toMatchObject({ last_verified_at: null, last_rejected_at: null });
    expect((await deliver(app, body, { "x-github-event": "ping", "x-hub-signature-256": sign(body, secret) })).status).toBe(401);

    const removed = await app.request("/api/github/secret", { method: "DELETE", headers: page });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ secret: "none", stored_at: null, last_verified_at: null, last_rejected_at: null });
    const asked = await deliver(app, body, { "x-github-event": "ping", "x-hub-signature-256": sign(body, renewed.secret) });
    expect(asked.status).toBe(401);
    expect(await asked.json()).toMatchObject({ error: { message: expect.stringContaining("Authorization") } });
  });

  it("is read by the owner alone, and changed only from the owner's page on its own origin", async () => {
    expect((await app.request("/api/github", { headers: bearer(workspace.agent.token) })).status).toBe(403);
    for (const method of ["POST", "DELETE"]) {
      expect((await app.request("/api/github/secret", { method, headers: bearer(workspace.owner.token) })).status, method).toBe(403);
      expect((await app.request("/api/github/secret", { method, headers: bearer(workspace.agent.token) })).status, method).toBe(403);
      expect((await app.request("/api/github/secret", { method, headers: { ...page, origin: "https://elsewhere.example.com" } })).status, method).toBe(403);
    }
    expect((await setup(page)).secret).toBe("none");
  });

  it("refuses to make one while the environment has its own", async () => {
    const withEnv = createApp({
      db: database.db,
      isDraining: () => false,
      githubWebhook: { keys: githubWebhookKeys({ envSecret: SECRET, store: databaseWebhookSecretStore(database.db) }), ring },
    });
    const refused = await withEnv.request("/api/github/secret", { method: "POST", headers: page });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: expect.stringContaining("PIER_GITHUB_WEBHOOK_SECRET") } });
    const answer = await withEnv.request("/api/github", { headers: page });
    expect(await answer.json()).toMatchObject({ secret: "env", stored_at: null });
  });
});
